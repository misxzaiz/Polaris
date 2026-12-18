package phone.polaris.app;

import android.Manifest;
import android.app.Activity;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.hardware.Sensor;
import android.hardware.SensorEvent;
import android.hardware.SensorEventListener;
import android.hardware.SensorManager;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.MediaRecorder;
import android.media.projection.MediaProjection;
import android.media.projection.MediaProjectionManager;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.SystemClock;
import android.provider.MediaStore;
import android.util.DisplayMetrics;
import android.util.Log;
import android.view.Display;
import android.view.WindowManager;
import android.graphics.Rect;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * 跨应用宣传录屏前台服务（Android 8 ~ 15 / targetSdk 35 合规）：
 * - 先 startForeground(MEDIA_PROJECTION [| MICROPHONE]) 再 getMediaProjection，严格满足 Android 14+ 权限时序；
 * - 注册 MediaProjection.Callback，防止系统强停时丢失已录片段；
 * - 支持 3-2-1 倒计时起录、暂停/继续（自动扣除暂停时长对齐时间轴）、摇一摇零穿帮停录、通知栏快捷控制；
 * - 同步记录 AI 操作时间轴 timeline.json（与 mp4 同名），支持自动无损裁尾与一键写入系统相册 Movies/Polaris。
 */
public class PolarisScreenRecordService extends Service implements SensorEventListener {
    private static final String TAG = "PolarisRecorder";
    private static final String CHANNEL_ID = "polaris_screen_record";
    private static final int NOTIF_ID = 9002;

    static final String ACTION_START = "phone.polaris.app.REC_START";
    static final String ACTION_PAUSE = "phone.polaris.app.REC_PAUSE";
    static final String ACTION_RESUME = "phone.polaris.app.REC_RESUME";
    static final String ACTION_STOP = "phone.polaris.app.REC_STOP";

    static final String EXTRA_RESULT_CODE = "resultCode";
    static final String EXTRA_RESULT_DATA = "resultData";
    static final String EXTRA_OPTIONS = "options";

    private static volatile PolarisScreenRecordService instance;
    private static volatile Events activeEvents;
    private static final ExecutorService WORKER = Executors.newSingleThreadExecutor();

    // 实时会话状态（供无障碍服务、前端状态查询跨线程读取）
    private static volatile String status = "idle"; // idle | countdown | recording | paused
    private static volatile String activeId = "";
    private static volatile String activeTitle = "";
    private static volatile long startedWallAt = 0L;
    private static volatile long startedMonoAt = 0L;
    private static volatile long pausedMonoAt = 0L;
    private static volatile long totalPausedMs = 0L;
    private static volatile int countdownLeft = 0;
    private static volatile int activeWidth = 0;
    private static volatile int activeHeight = 0;
    private static volatile int activeFps = 30;
    private static volatile String activeAudioMode = "none";
    private static volatile int activeStepCount = 0;
    private static volatile String lastError = "";
    private static final List<JSONObject> liveTimeline = new ArrayList<>();

    private final Handler main = new Handler(Looper.getMainLooper());
    private MediaProjection projection;
    private VirtualDisplay virtualDisplay;
    private MediaRecorder recorder;
    private File outputFile;
    private int autoTrimTailMs = 0;
    private boolean shakeEnabled = false;
    private boolean touchFxEnabled = true;
    private String capsulePosition = "top";
    private boolean stepBadgeEnabled = true;
    private boolean stopping = false;

    private SensorManager sensorManager;
    private long lastShakePeakAt = 0L;
    private int shakePeakCount = 0;

    static void attachEvents(Events ev) {
        activeEvents = ev;
    }

    static boolean isRecordingOrPaused() {
        return "recording".equals(status) || "paused".equals(status) || "countdown".equals(status);
    }

    static int currentStepCount() {
        return activeStepCount;
    }

    static long currentElapsedMs() {
        if ("idle".equals(status) || "countdown".equals(status) || startedMonoAt <= 0) return 0L;
        long now = "paused".equals(status) && pausedMonoAt > 0 ? pausedMonoAt : SystemClock.elapsedRealtime();
        return Math.max(0L, now - startedMonoAt - totalPausedMs);
    }

    static JSONObject snapshotJson() {
        JSONObject j = new JSONObject();
        try {
            j.put("status", status);
            if (!activeId.isEmpty()) j.put("recordingId", activeId);
            if (startedWallAt > 0) j.put("startedAt", startedWallAt);
            j.put("elapsedMs", currentElapsedMs());
            if (countdownLeft > 0) j.put("countdownLeft", countdownLeft);
            if (activeWidth > 0) j.put("width", activeWidth);
            if (activeHeight > 0) j.put("height", activeHeight);
            j.put("fps", activeFps);
            j.put("audioMode", activeAudioMode);
            j.put("stepCount", activeStepCount);
            j.put("showcaseActive", PolarisShowcaseOverlay.isActive());
            if (!lastError.isEmpty()) j.put("lastError", lastError);
        } catch (Exception ignored) {
        }
        return j;
    }

    private static void emitStatus(String event, JSONObject extra) {
        Events ev = activeEvents;
        if (ev == null) return;
        try {
            JSONObject d = snapshotJson();
            d.put("event", event);
            if (extra != null) d.put("item", extra);
            ev.emit(Events.SCREEN_RECORD, d);
        } catch (Exception ignored) {
        }
    }

    /** 记录一条精准对齐视频帧时间轴的动作/思考/切应用事件 */
    static int recordTimelineEvent(Context ctx, String kind, String label, String detail, String app,
                                   Integer x, Integer y, Integer x2, Integer y2) {
        boolean isAction = "tap".equals(kind) || "swipe".equals(kind) || "input".equals(kind) || "global".equals(kind);
        int step = activeStepCount;
        if (isAction && ("recording".equals(status) || PolarisShowcaseOverlay.isActive())) {
            step = ++activeStepCount;
        }
        if ("recording".equals(status)) {
            try {
                JSONObject ev = new JSONObject();
                ev.put("tMs", currentElapsedMs());
                ev.put("kind", kind == null ? "note" : kind);
                ev.put("label", label == null ? "" : label.trim());
                if (detail != null && !detail.trim().isEmpty()) ev.put("detail", detail.trim());
                if (app != null && !app.trim().isEmpty()) ev.put("app", app.trim());
                if (x != null) ev.put("x", x);
                if (y != null) ev.put("y", y);
                if (x2 != null) ev.put("x2", x2);
                if (y2 != null) ev.put("y2", y2);
                synchronized (liveTimeline) {
                    if (liveTimeline.size() < 600) liveTimeline.add(ev);
                }
            } catch (Exception ignored) {
            }
        }
        if (ctx != null && label != null && !label.trim().isEmpty()
                && !"thinking_end".equals(kind) && !"pause".equals(kind) && !"resume".equals(kind)) {
            PolarisShowcaseOverlay.updateCaption(ctx, label.trim());
        }
        return step;
    }

    static void startRecording(Context ctx, int resultCode, Intent resultData, JSONObject options) {
        Intent i = new Intent(ctx, PolarisScreenRecordService.class);
        i.setAction(ACTION_START);
        i.putExtra(EXTRA_RESULT_CODE, resultCode);
        i.putExtra(EXTRA_RESULT_DATA, resultData);
        i.putExtra(EXTRA_OPTIONS, options != null ? options.toString() : "{}");
        if (Build.VERSION.SDK_INT >= 26) ctx.startForegroundService(i);
        else ctx.startService(i);
    }

    static void sendCommand(Context ctx, String action) {
        if (instance == null && !isRecordingOrPaused()) return;
        Intent i = new Intent(ctx, PolarisScreenRecordService.class);
        i.setAction(action);
        try {
            ctx.startService(i);
        } catch (Exception ignored) {
        }
    }

    // ------------------------------------------------------------ Service 生命周期

    @Override
    public void onCreate() {
        super.onCreate();
        instance = this;
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String act = intent != null ? intent.getAction() : null;
        if (ACTION_STOP.equals(act)) {
            stopAndFinalize();
            return START_NOT_STICKY;
        }
        if (ACTION_PAUSE.equals(act)) {
            pauseRecording();
            return START_STICKY;
        }
        if (ACTION_RESUME.equals(act)) {
            resumeRecording();
            return START_STICKY;
        }
        if (ACTION_START.equals(act)) {
            if (isRecordingOrPaused()) {
                emitStatus("already-running", null);
                return START_STICKY;
            }
            int resultCode = intent.getIntExtra(EXTRA_RESULT_CODE, Activity.RESULT_CANCELED);
            @SuppressWarnings("deprecation")
            Intent resultData = Build.VERSION.SDK_INT >= 33
                    ? intent.getParcelableExtra(EXTRA_RESULT_DATA, Intent.class)
                    : intent.getParcelableExtra(EXTRA_RESULT_DATA);
            JSONObject opts;
            try {
                opts = new JSONObject(intent.getStringExtra(EXTRA_OPTIONS) != null ? intent.getStringExtra(EXTRA_OPTIONS) : "{}");
            } catch (Exception e) {
                opts = new JSONObject();
            }
            beginSession(resultCode, resultData, opts);
            return START_STICKY;
        }
        return START_NOT_STICKY;
    }

    @Override
    public void onDestroy() {
        unregisterShake();
        if (instance == this) instance = null;
        super.onDestroy();
    }

    // ------------------------------------------------------------ 录制控制

    private void beginSession(int resultCode, Intent resultData, JSONObject opts) {
        if (resultCode != Activity.RESULT_OK || resultData == null) {
            failStart("未获得系统录屏授权");
            return;
        }
        stopping = false;
        lastError = "";

        int targetShort = opts.optInt("resolution", 1080) <= 720 ? 720 : 1080;
        int fps = opts.optInt("fps", 30) >= 55 ? 60 : 30;
        int bitrateMbps = Math.max(3, Math.min(24, opts.optInt("bitrateMbps", 12)));
        String audioMode = "mic".equals(opts.optString("audioMode", "none")) ? "mic" : "none";
        int countdown = opts.optInt("countdownSec", 3) <= 0 ? 0 : 3;
        shakeEnabled = opts.optBoolean("shakeToStop", true);
        autoTrimTailMs = Math.max(0, Math.min(3000, opts.optInt("autoTrimTailMs", 800)));
        touchFxEnabled = opts.optBoolean("showcaseTouchFx", true);
        capsulePosition = opts.optString("showcaseCapsule", "top");
        stepBadgeEnabled = opts.optBoolean("showStepBadge", true);
        String title = opts.optString("title", "").trim();

        boolean useMic = "mic".equals(audioMode)
                && checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED;
        if ("mic".equals(audioMode) && !useMic) {
            audioMode = "none";
        }

        // Android 14+ 强约束：必须在 getMediaProjection 之前先进入前台服务，且 type 位掩码与已授权限严格一致
        try {
            Notification notif = buildNotification("准备录屏中…", "支持切换外部应用连续录制", false);
            if (Build.VERSION.SDK_INT >= 34) {
                int fgsType = ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION;
                if (useMic) fgsType |= ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE;
                startForeground(NOTIF_ID, notif, fgsType);
            } else if (Build.VERSION.SDK_INT >= 29) {
                startForeground(NOTIF_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION);
            } else {
                startForeground(NOTIF_ID, notif);
            }
        } catch (Exception e) {
            failStart("启动录屏前台服务失败：" + e.getMessage());
            return;
        }

        MediaProjectionManager mpm = (MediaProjectionManager) getSystemService(Context.MEDIA_PROJECTION_SERVICE);
        if (mpm == null) {
            failStart("系统不支持 MediaProjection 录屏");
            return;
        }
        try {
            projection = mpm.getMediaProjection(resultCode, resultData);
        } catch (Exception e) {
            failStart("获取录屏会话失败：" + e.getMessage());
            return;
        }
        if (projection == null) {
            failStart("录屏授权令牌已失效，请重试");
            return;
        }

        // Android 14+ 要求必须在 createVirtualDisplay 之前注册 Callback
        projection.registerCallback(new MediaProjection.Callback() {
            @Override
            public void onStop() {
                main.post(() -> {
                    if (!stopping && isRecordingOrPaused()) {
                        stopAndFinalize();
                    }
                });
            }
        }, main);

        int[] phys = resolvePhysicalScreen();
        int[] aligned = alignSize(phys[0], phys[1], targetShort);
        int captureDpi = phys[2];
        activeWidth = aligned[0];
        activeHeight = aligned[1];
        activeFps = fps;
        activeAudioMode = audioMode;
        activeStepCount = 0;
        activeId = "rec_" + new SimpleDateFormat("yyyyMMdd_HHmmss", Locale.ROOT).format(new Date())
                + "_" + (System.currentTimeMillis() % 1000);
        activeTitle = title.isEmpty()
                ? "演播录屏 " + new SimpleDateFormat("MM-dd HH:mm", Locale.ROOT).format(new Date())
                : title;
        synchronized (liveTimeline) {
            liveTimeline.clear();
        }

        if (countdown > 0) {
            status = "countdown";
            countdownLeft = countdown;
            emitStatus("countdown", null);
            runCountdown(countdown, bitrateMbps, useMic, captureDpi);
        } else {
            actuallyStartRecorder(bitrateMbps, useMic, captureDpi);
        }
    }

    private void runCountdown(int remaining, int bitrateMbps, boolean useMic, int dpi) {
        if (stopping || !"countdown".equals(status)) return;
        countdownLeft = remaining;
        PolarisShowcaseOverlay.showCountdown(this, remaining);
        emitStatus("countdown", null);
        if (remaining <= 0) {
            PolarisShowcaseOverlay.showCountdown(this, 0);
            main.postDelayed(() -> actuallyStartRecorder(bitrateMbps, useMic, dpi), 120);
            return;
        }
        main.postDelayed(() -> runCountdown(remaining - 1, bitrateMbps, useMic, dpi), 900);
    }

    private void actuallyStartRecorder(int bitrateMbps, boolean useMic, int dpi) {
        if (stopping || projection == null) return;
        try {
            File dir = recordingsDir(this);
            if (!dir.isDirectory()) //noinspection ResultOfMethodCallIgnored
                dir.mkdirs();
            outputFile = new File(dir, activeId + ".mp4");

            recorder = Build.VERSION.SDK_INT >= 31 ? new MediaRecorder(this) : createLegacyRecorder();
            if (useMic) {
                recorder.setAudioSource(MediaRecorder.AudioSource.MIC);
            }
            recorder.setVideoSource(MediaRecorder.VideoSource.SURFACE);
            recorder.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4);
            recorder.setOutputFile(outputFile.getAbsolutePath());
            recorder.setVideoEncoder(MediaRecorder.VideoEncoder.H264);
            recorder.setVideoSize(activeWidth, activeHeight);
            recorder.setVideoFrameRate(activeFps);
            recorder.setVideoEncodingBitRate(bitrateMbps * 1_000_000);
            if (useMic) {
                recorder.setAudioEncoder(MediaRecorder.AudioEncoder.AAC);
                recorder.setAudioSamplingRate(44100);
                recorder.setAudioEncodingBitRate(128_000);
            }
            recorder.prepare();

            virtualDisplay = projection.createVirtualDisplay(
                    "PolarisScreenRecord",
                    activeWidth,
                    activeHeight,
                    Math.max(160, dpi),
                    DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
                    recorder.getSurface(),
                    null,
                    main);

            recorder.start();

            startedWallAt = System.currentTimeMillis();
            startedMonoAt = SystemClock.elapsedRealtime();
            pausedMonoAt = 0L;
            totalPausedMs = 0L;
            countdownLeft = 0;
            status = "recording";

            PolarisShowcaseOverlay.setRecordingActive(this, true, touchFxEnabled, capsulePosition, stepBadgeEnabled);
            if (shakeEnabled) registerShake();
            updateNotification("Polaris 正在录屏（支持外部应用）",
                    activeWidth + "×" + activeHeight + " · " + activeFps + "fps" + (shakeEnabled ? " · 摇一摇停止" : ""),
                    false);
            emitStatus("started", null);
        } catch (Exception e) {
            Log.e(TAG, "MediaRecorder start failed", e);
            cleanupHardware();
            failStart("启动录屏编码器失败：" + e.getMessage());
        }
    }

    @SuppressWarnings("deprecation")
    private MediaRecorder createLegacyRecorder() {
        return new MediaRecorder();
    }

    private void pauseRecording() {
        if (!"recording".equals(status) || recorder == null) return;
        try {
            recorder.pause();
            pausedMonoAt = SystemClock.elapsedRealtime();
            status = "paused";
            recordTimelineEvent(this, "pause", "已暂停录制", null, null, null, null, null, null);
            PolarisShowcaseOverlay.updateCaption(this, "⏸ 录制已暂停（跳过隐私页后点继续）");
            updateNotification("Polaris 录屏已暂停", "操作完隐私页面后点「继续」无缝衔接", true);
            emitStatus("paused", null);
        } catch (Exception e) {
            Log.w(TAG, "pause failed", e);
        }
    }

    private void resumeRecording() {
        if (!"paused".equals(status) || recorder == null) return;
        try {
            if (pausedMonoAt > 0) {
                totalPausedMs += Math.max(0L, SystemClock.elapsedRealtime() - pausedMonoAt);
                pausedMonoAt = 0L;
            }
            recorder.resume();
            status = "recording";
            recordTimelineEvent(this, "resume", "继续录制", null, null, null, null, null, null);
            PolarisShowcaseOverlay.updateCaption(this, "● 继续录制中…");
            updateNotification("Polaris 正在录屏（支持外部应用）",
                    activeWidth + "×" + activeHeight + " · " + activeFps + "fps", false);
            emitStatus("resumed", null);
        } catch (Exception e) {
            Log.w(TAG, "resume failed", e);
        }
    }

    private void stopAndFinalize() {
        if (stopping) return;
        stopping = true;
        unregisterShake();
        PolarisShowcaseOverlay.showCountdown(this, 0);
        PolarisShowcaseOverlay.setRecordingActive(this, false, touchFxEnabled, capsulePosition, stepBadgeEnabled);

        boolean wasActive = "recording".equals(status) || "paused".equals(status);
        long fallbackDur = currentElapsedMs();
        final String recId = activeId;
        final String recTitle = activeTitle;
        final long recCreatedAt = startedWallAt > 0 ? startedWallAt : System.currentTimeMillis();
        final int recW = activeWidth;
        final int recH = activeHeight;
        final int recFps = activeFps;
        final String recAudio = activeAudioMode;
        final int trimTail = autoTrimTailMs;
        final File rawFile = outputFile;
        final List<JSONObject> eventsCopy;
        synchronized (liveTimeline) {
            eventsCopy = new ArrayList<>(liveTimeline);
            liveTimeline.clear();
        }

        cleanupHardware();
        resetStaticState();

        if (!wasActive || rawFile == null || !rawFile.isFile() || rawFile.length() < 1024) {
            if (rawFile != null && rawFile.exists()) //noinspection ResultOfMethodCallIgnored
                rawFile.delete();
            emitStatus("stopped", null);
            stopForeground(STOP_FOREGROUND_REMOVE);
            stopSelf();
            return;
        }

        final Context appCtx = getApplicationContext();
        WORKER.execute(() -> {
            try {
                long durationMs = VideoPostProcessor.probeDurationMs(rawFile);
                if (durationMs <= 0) durationMs = fallbackDur;

                // 自动无损裁掉结尾穿帮画面（如摇手机/点通知栏那 0.8s）
                if (trimTail > 0 && durationMs > trimTail + 1800L) {
                    File tmp = new File(rawFile.getParentFile(), recId + ".trim.mp4");
                    try {
                        VideoPostProcessor.TrimResult tr = VideoPostProcessor.trimMp4(rawFile, tmp, 0L, durationMs - trimTail);
                        if (tmp.isFile() && tmp.length() > 1024) {
                            //noinspection ResultOfMethodCallIgnored
                            rawFile.delete();
                            if (tmp.renameTo(rawFile)) {
                                durationMs = tr.actualDurationMs;
                            }
                        }
                    } catch (Exception e) {
                        Log.w(TAG, "auto tail trim skipped: " + e.getMessage());
                        if (tmp.exists()) //noinspection ResultOfMethodCallIgnored
                            tmp.delete();
                    }
                }

                // 过滤超出最终时长的时间轴事件
                JSONArray evArr = new JSONArray();
                for (JSONObject ev : eventsCopy) {
                    if (ev.optLong("tMs", 0) <= durationMs + 500) {
                        evArr.put(ev);
                    }
                }

                boolean savedGallery = exportMp4ToGallery(appCtx, rawFile, recId + ".mp4");
                JSONObject meta = new JSONObject();
                meta.put("id", recId);
                meta.put("title", recTitle);
                meta.put("createdAt", recCreatedAt);
                meta.put("durationMs", durationMs);
                meta.put("sizeBytes", rawFile.length());
                meta.put("width", recW);
                meta.put("height", recH);
                meta.put("fps", recFps);
                meta.put("audioMode", recAudio);
                meta.put("savedToGallery", savedGallery);
                meta.put("events", evArr);
                writeMeta(appCtx, recId, meta);

                JSONObject itemJson = enrichItem(meta);
                main.post(() -> emitStatus("finished", itemJson));
            } catch (Exception e) {
                Log.e(TAG, "finalize recording failed", e);
                lastError = "保存录屏失败：" + e.getMessage();
                main.post(() -> emitStatus("error", null));
            } finally {
                main.post(() -> {
                    try {
                        stopForeground(STOP_FOREGROUND_REMOVE);
                        stopSelf();
                    } catch (Exception ignored) {
                    }
                });
            }
        });
    }

    private void failStart(String msg) {
        lastError = msg;
        cleanupHardware();
        resetStaticState();
        PolarisShowcaseOverlay.showCountdown(this, 0);
        PolarisShowcaseOverlay.setRecordingActive(this, false, touchFxEnabled, capsulePosition, stepBadgeEnabled);
        emitStatus("error", null);
        try {
            stopForeground(STOP_FOREGROUND_REMOVE);
        } catch (Exception ignored) {
        }
        stopSelf();
    }

    private void cleanupHardware() {
        if (recorder != null) {
            try {
                recorder.stop();
            } catch (Exception ignored) {
            }
            try {
                recorder.reset();
            } catch (Exception ignored) {
            }
            try {
                recorder.release();
            } catch (Exception ignored) {
            }
            recorder = null;
        }
        if (virtualDisplay != null) {
            try {
                virtualDisplay.release();
            } catch (Exception ignored) {
            }
            virtualDisplay = null;
        }
        if (projection != null) {
            try {
                projection.stop();
            } catch (Exception ignored) {
            }
            projection = null;
        }
    }

    private static void resetStaticState() {
        status = "idle";
        activeId = "";
        activeTitle = "";
        startedWallAt = 0L;
        startedMonoAt = 0L;
        pausedMonoAt = 0L;
        totalPausedMs = 0L;
        countdownLeft = 0;
        activeStepCount = 0;
    }

    // ------------------------------------------------------------ 摇一摇停止

    private void registerShake() {
        try {
            sensorManager = (SensorManager) getSystemService(Context.SENSOR_SERVICE);
            if (sensorManager == null) return;
            Sensor acc = sensorManager.getDefaultSensor(Sensor.TYPE_ACCELEROMETER);
            if (acc != null) {
                sensorManager.registerListener(this, acc, SensorManager.SENSOR_DELAY_UI);
            }
        } catch (Exception ignored) {
        }
    }

    private void unregisterShake() {
        if (sensorManager != null) {
            try {
                sensorManager.unregisterListener(this);
            } catch (Exception ignored) {
            }
            sensorManager = null;
        }
        shakePeakCount = 0;
        lastShakePeakAt = 0L;
    }

    @Override
    public void onSensorChanged(SensorEvent event) {
        if (!shakeEnabled || !isRecordingOrPaused() || event == null || event.values == null || event.values.length < 3) {
            return;
        }
        float gx = event.values[0] / SensorManager.GRAVITY_EARTH;
        float gy = event.values[1] / SensorManager.GRAVITY_EARTH;
        float gz = event.values[2] / SensorManager.GRAVITY_EARTH;
        double gForce = Math.sqrt(gx * gx + gy * gy + gz * gz);
        if (gForce > 2.45) {
            long now = SystemClock.uptimeMillis();
            if (now - lastShakePeakAt > 120 && now - lastShakePeakAt < 750) {
                shakePeakCount++;
            } else if (now - lastShakePeakAt >= 750) {
                shakePeakCount = 1;
            }
            lastShakePeakAt = now;
            if (shakePeakCount >= 2) {
                shakePeakCount = 0;
                main.post(this::stopAndFinalize);
            }
        }
    }

    @Override
    public void onAccuracyChanged(Sensor sensor, int accuracy) {
    }

    // ------------------------------------------------------------ 通知栏快捷控制

    private Notification buildNotification(String title, String text, boolean paused) {
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (nm != null && Build.VERSION.SDK_INT >= 26) {
            NotificationChannel ch = new NotificationChannel(CHANNEL_ID, "跨应用录屏演播", NotificationManager.IMPORTANCE_LOW);
            ch.setDescription("跨应用宣传录屏运行状态与快捷暂停/停止");
            nm.createNotificationChannel(ch);
        }

        Intent launch = new Intent(this, MainActivity.class);
        launch.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent openPi = PendingIntent.getActivity(this, 21, launch,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        Notification.Builder nb = new Notification.Builder(this, CHANNEL_ID)
                .setSmallIcon(android.R.drawable.presence_video_online)
                .setContentTitle(title)
                .setContentText(text)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setContentIntent(openPi);

        Intent pauseIntent = new Intent(this, PolarisScreenRecordService.class)
                .setAction(paused ? ACTION_RESUME : ACTION_PAUSE);
        PendingIntent pausePi = PendingIntent.getService(this, paused ? 23 : 22, pauseIntent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        Intent stopIntent = new Intent(this, PolarisScreenRecordService.class).setAction(ACTION_STOP);
        PendingIntent stopPi = PendingIntent.getService(this, 24, stopIntent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        nb.addAction(new Notification.Action.Builder(null, paused ? "继续录制" : "暂停", pausePi).build());
        nb.addAction(new Notification.Action.Builder(null, "停止并保存", stopPi).build());
        return nb.build();
    }

    private void updateNotification(String title, String text, boolean paused) {
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (nm != null) nm.notify(NOTIF_ID, buildNotification(title, text, paused));
    }

    // ------------------------------------------------------------ 存储、相册、裁剪、SRT 静态库

    static File recordingsDir(Context ctx) {
        return new File(ctx.getFilesDir(), "recordings");
    }

    static boolean isSafeId(String id) {
        return id != null && id.matches("[A-Za-z0-9_-]{3,64}");
    }

    static File findVideoFile(Context ctx, String id) {
        if (!isSafeId(id)) return null;
        File f = new File(recordingsDir(ctx), id + ".mp4");
        return f.isFile() ? f : null;
    }

    private static File metaFile(Context ctx, String id) {
        return new File(recordingsDir(ctx), id + ".json");
    }

    private static void writeMeta(Context ctx, String id, JSONObject meta) throws IOException {
        File f = metaFile(ctx, id);
        try (FileOutputStream out = new FileOutputStream(f)) {
            out.write(meta.toString().getBytes(StandardCharsets.UTF_8));
        }
    }

    private static JSONObject readMeta(File f) {
        if (f == null || !f.isFile()) return null;
        try (FileInputStream in = new FileInputStream(f)) {
            ByteArrayOutputStream buf = new ByteArrayOutputStream();
            byte[] tmp = new byte[8192];
            int n;
            while ((n = in.read(tmp)) >= 0) buf.write(tmp, 0, n);
            return new JSONObject(buf.toString(StandardCharsets.UTF_8.name()));
        } catch (Exception e) {
            return null;
        }
    }

    private static JSONObject enrichItem(JSONObject meta) {
        JSONObject copy = new JSONObject();
        try {
            copy = new JSONObject(meta.toString());
            String id = copy.optString("id", "");
            copy.put("videoUrl", "/~recording/" + id);
            copy.put("srtUrl", "/~recording/" + id + "/srt");
        } catch (Exception ignored) {
        }
        return copy;
    }

    static JSONArray listRecordings(Context ctx) {
        JSONArray arr = new JSONArray();
        File dir = recordingsDir(ctx);
        if (!dir.isDirectory()) return arr;
        File[] files = dir.listFiles((d, name) -> name.endsWith(".mp4") && !name.endsWith(".trim.mp4"));
        if (files == null || files.length == 0) return arr;
        Arrays.sort(files, Comparator.comparingLong(File::lastModified).reversed());
        for (File mp4 : files) {
            String name = mp4.getName();
            String id = name.substring(0, name.length() - 4);
            if (!isSafeId(id)) continue;
            JSONObject meta = readMeta(metaFile(ctx, id));
            if (meta == null) {
                meta = new JSONObject();
                try {
                    meta.put("id", id);
                    meta.put("title", id);
                    meta.put("createdAt", mp4.lastModified());
                    meta.put("durationMs", VideoPostProcessor.probeDurationMs(mp4));
                    meta.put("width", 1072);
                    meta.put("height", 2400);
                    meta.put("fps", 30);
                    meta.put("audioMode", "none");
                    meta.put("savedToGallery", false);
                    meta.put("events", new JSONArray());
                } catch (Exception ignored) {
                }
            }
            try {
                meta.put("sizeBytes", mp4.length());
            } catch (Exception ignored) {
            }
            arr.put(enrichItem(meta));
        }
        return arr;
    }

    static boolean deleteRecording(Context ctx, String id) {
        if (!isSafeId(id)) return false;
        File mp4 = new File(recordingsDir(ctx), id + ".mp4");
        File meta = metaFile(ctx, id);
        boolean ok = !mp4.exists() || mp4.delete();
        if (meta.exists()) //noinspection ResultOfMethodCallIgnored
            meta.delete();
        return ok;
    }

    static boolean saveRecordingToGallery(Context ctx, String id) {
        File mp4 = findVideoFile(ctx, id);
        if (mp4 == null) return false;
        boolean ok = exportMp4ToGallery(ctx, mp4, id + ".mp4");
        if (ok) {
            JSONObject meta = readMeta(metaFile(ctx, id));
            if (meta != null) {
                try {
                    meta.put("savedToGallery", true);
                    writeMeta(ctx, id, meta);
                } catch (Exception ignored) {
                }
            }
        }
        return ok;
    }

    /** 无损裁剪并生成新作品（同步重映射时间轴并存入相册） */
    static JSONObject trimRecording(Context ctx, String id, long startMs, long endMs) throws IOException {
        File src = findVideoFile(ctx, id);
        if (src == null) throw new IOException("找不到该录屏文件");
        String newId = "rec_trim_" + new SimpleDateFormat("yyyyMMdd_HHmmss", Locale.ROOT).format(new Date())
                + "_" + (System.currentTimeMillis() % 1000);
        File dst = new File(recordingsDir(ctx), newId + ".mp4");
        VideoPostProcessor.TrimResult tr = VideoPostProcessor.trimMp4(src, dst, startMs, endMs);

        JSONObject oldMeta = readMeta(metaFile(ctx, id));
        String title = (oldMeta != null ? oldMeta.optString("title", id) : id) + " (精剪)";
        JSONArray oldEvs = oldMeta != null ? oldMeta.optJSONArray("events") : null;
        JSONArray newEvs = new JSONArray();
        if (oldEvs != null) {
            for (int i = 0; i < oldEvs.length(); i++) {
                JSONObject ev = oldEvs.optJSONObject(i);
                if (ev == null) continue;
                long t = ev.optLong("tMs", 0L);
                if (t < tr.actualStartMs || t > tr.actualStartMs + tr.actualDurationMs) continue;
                try {
                    JSONObject copy = new JSONObject(ev.toString());
                    copy.put("tMs", Math.max(0L, t - tr.actualStartMs));
                    newEvs.put(copy);
                } catch (Exception ignored) {
                }
            }
        }

        boolean savedGallery = exportMp4ToGallery(ctx, dst, newId + ".mp4");
        JSONObject meta = new JSONObject();
        try {
            meta.put("id", newId);
            meta.put("title", title);
            meta.put("createdAt", System.currentTimeMillis());
            meta.put("durationMs", tr.actualDurationMs);
            meta.put("sizeBytes", dst.length());
            meta.put("width", oldMeta != null ? oldMeta.optInt("width", 1072) : 1072);
            meta.put("height", oldMeta != null ? oldMeta.optInt("height", 2400) : 2400);
            meta.put("fps", oldMeta != null ? oldMeta.optInt("fps", 30) : 30);
            meta.put("audioMode", oldMeta != null ? oldMeta.optString("audioMode", "none") : "none");
            meta.put("savedToGallery", savedGallery);
            meta.put("trimmedFromId", id);
            meta.put("events", newEvs);
        } catch (Exception ignored) {
        }
        writeMeta(ctx, newId, meta);
        return enrichItem(meta);
    }

    /** 服务端生成标准 SRT 字幕文件，供 LocalServer /~recording/<id>/srt 下载或分享 */
    static String buildSrtText(Context ctx, String id) {
        JSONObject meta = readMeta(metaFile(ctx, id));
        if (meta == null) return "";
        JSONArray evs = meta.optJSONArray("events");
        if (evs == null || evs.length() == 0) return "";
        long totalMs = meta.optLong("durationMs", 0L);
        List<JSONObject> visible = new ArrayList<>();
        for (int i = 0; i < evs.length(); i++) {
            JSONObject ev = evs.optJSONObject(i);
            if (ev == null) continue;
            String k = ev.optString("kind", "");
            if ("thinking_end".equals(k) || "pause".equals(k) || "resume".equals(k)) continue;
            if (!ev.optString("label", "").trim().isEmpty()) visible.add(ev);
        }
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < visible.size(); i++) {
            JSONObject cur = visible.get(i);
            JSONObject next = i + 1 < visible.size() ? visible.get(i + 1) : null;
            long start = Math.max(0L, cur.optLong("tMs", 0L));
            long end = next != null ? Math.min(next.optLong("tMs", start + 1500) - 80, start + 3400)
                    : Math.min(Math.max(totalMs, start + 1600), start + 3400);
            if (end <= start + 300) end = start + 1200;
            String lbl = cur.optString("label", "").trim();
            if ("thinking_start".equals(cur.optString("kind", ""))) lbl = "[可加速] " + lbl;
            sb.append(i + 1).append('\n')
                    .append(formatSrtMs(start)).append(" --> ").append(formatSrtMs(end)).append('\n')
                    .append(lbl).append("\n\n");
        }
        return sb.toString();
    }

    private static String formatSrtMs(long ms) {
        long s = Math.max(0L, ms);
        long h = s / 3_600_000;
        long m = (s % 3_600_000) / 60_000;
        long sec = (s % 60_000) / 1000;
        long rem = s % 1000;
        return String.format(Locale.ROOT, "%02d:%02d:%02d,%03d", h, m, sec, rem);
    }

    private static boolean exportMp4ToGallery(Context ctx, File src, String displayName) {
        if (src == null || !src.isFile()) return false;
        try {
            ContentResolver cr = ctx.getContentResolver();
            ContentValues cv = new ContentValues();
            cv.put(MediaStore.Video.Media.DISPLAY_NAME, displayName);
            cv.put(MediaStore.Video.Media.MIME_TYPE, "video/mp4");
            if (Build.VERSION.SDK_INT >= 29) {
                cv.put(MediaStore.Video.Media.RELATIVE_PATH, Environment.DIRECTORY_MOVIES + "/Polaris");
                cv.put(MediaStore.Video.Media.IS_PENDING, 1);
            }
            Uri uri = cr.insert(MediaStore.Video.Media.EXTERNAL_CONTENT_URI, cv);
            if (uri == null) return false;
            try (OutputStream out = cr.openOutputStream(uri);
                 FileInputStream in = new FileInputStream(src)) {
                if (out == null) return false;
                byte[] buf = new byte[64 * 1024];
                int n;
                while ((n = in.read(buf)) >= 0) out.write(buf, 0, n);
            }
            if (Build.VERSION.SDK_INT >= 29) {
                ContentValues done = new ContentValues();
                done.put(MediaStore.Video.Media.IS_PENDING, 0);
                cr.update(uri, done, null, null);
            }
            return true;
        } catch (Exception e) {
            Log.w(TAG, "exportMp4ToGallery failed: " + e.getMessage());
            return false;
        }
    }

    @SuppressWarnings("deprecation")
    private int[] resolvePhysicalScreen() {
        DisplayMetrics dm = getResources().getDisplayMetrics();
        int w = dm.widthPixels;
        int h = dm.heightPixels;
        int dpi = dm.densityDpi;
        try {
            WindowManager wm = (WindowManager) getSystemService(Context.WINDOW_SERVICE);
            if (wm != null) {
                if (Build.VERSION.SDK_INT >= 30) {
                    Rect bounds = wm.getMaximumWindowMetrics().getBounds();
                    if (bounds.width() > 0 && bounds.height() > 0) {
                        w = bounds.width();
                        h = bounds.height();
                    }
                } else {
                    Display d = wm.getDefaultDisplay();
                    if (d != null) {
                        DisplayMetrics real = new DisplayMetrics();
                        d.getRealMetrics(real);
                        if (real.widthPixels > 0 && real.heightPixels > 0) {
                            w = real.widthPixels;
                            h = real.heightPixels;
                            dpi = real.densityDpi;
                        }
                    }
                }
            }
        } catch (Exception ignored) {
        }
        return new int[]{w, h, Math.max(160, dpi)};
    }

    private static int[] alignSize(int screenW, int screenH, int targetShort) {
        int sw = Math.max(320, screenW);
        int sh = Math.max(320, screenH);
        int shortSide = Math.min(sw, sh);
        double scale = shortSide > targetShort ? ((double) targetShort / shortSide) : 1.0;
        int w = (int) Math.round(sw * scale);
        int h = (int) Math.round(sh * scale);
        int longSide = Math.max(w, h);
        if (longSide > 2560) {
            double down = 2560.0 / longSide;
            w = (int) Math.round(w * down);
            h = (int) Math.round(h * down);
        }
        w = Math.max(320, (w / 16) * 16);
        h = Math.max(320, (h / 16) * 16);
        return new int[]{w, h};
    }
}
