package phone.polaris.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.media.MediaMetadata;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;

import org.json.JSONObject;

/**
 * 统一后台保活与媒体播放前台服务（纯 Android Framework API，零 AndroidX）：
 * - 同时覆盖常规后台任务（dataSync）与语音连续播放/无限模式（mediaPlayback），满足 Android 15 规范；
 * - 活跃期自动续期 PARTIAL_WAKE_LOCK（修复原 60 分钟后锁屏自动失效的 bug），停止即释放；
 * - 媒体模式下挂载原生 MediaSession + Notification.MediaStyle：锁屏与蓝牙耳机
 *   上一句 / 播放·暂停 / 下一句(步进) / 停止 统一经 Events.MEDIA_CONTROL 驱动前端。
 */
public class PolarisKeepAliveService extends Service {
    static final String ACTION_START = "phone.polaris.app.KEEP_ALIVE_START";
    static final String ACTION_STOP = "phone.polaris.app.KEEP_ALIVE_STOP";
    static final String ACTION_CMD_PAUSE = "phone.polaris.app.KEEP_ALIVE_PAUSE";
    static final String ACTION_CMD_RESUME = "phone.polaris.app.KEEP_ALIVE_RESUME";
    static final String ACTION_CMD_STOP_TASK = "phone.polaris.app.KEEP_ALIVE_STOP_TASK";
    static final String ACTION_MEDIA_CMD = "phone.polaris.app.MEDIA_CMD";

    static final String EXTRA_TITLE = "title";
    static final String EXTRA_TEXT = "text";
    static final String EXTRA_STATE = "state";
    static final String EXTRA_MODE = "mode"; // "task" | "media"

    private static final String CHANNEL_ID = "polaris_bg";
    private static final int NOTIF_ID = 9001;
    private static final long WAKELOCK_SLICE_MS = 50L * 60L * 1000L;
    private static final long WAKELOCK_RENEW_MS = 40L * 60L * 1000L;

    private static volatile boolean running = false;
    private static volatile Events activeEvents = null;
    private static volatile String lastTitle = "Polaris 后台运行中";
    private static volatile String lastText = "切到其他应用时任务会继续执行";
    private static volatile String lastState = "running";
    private static volatile String lastMode = "task";

    private PowerManager.WakeLock wakeLock;
    private MediaSession mediaSession;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Runnable renewWakeLockTask = new Runnable() {
        @Override
        public void run() {
            if (!running) return;
            refreshWakeLock();
            main.postDelayed(this, WAKELOCK_RENEW_MS);
        }
    };

    static void attachEvents(Events ev) {
        activeEvents = ev;
    }

    static boolean isRunning() {
        return running;
    }

    static void start(Context ctx, String title, String text) {
        start(ctx, title, text, "running", "task");
    }

    static void start(Context ctx, String title, String text, String state) {
        start(ctx, title, text, state, "task");
    }

    static void start(Context ctx, String title, String text, String state, String mode) {
        Intent i = new Intent(ctx, PolarisKeepAliveService.class);
        i.setAction(ACTION_START);
        i.putExtra(EXTRA_TITLE, title == null || title.isEmpty() ? "Polaris 后台运行中" : title);
        i.putExtra(EXTRA_TEXT, text == null || text.isEmpty() ? "切到其他应用时任务会继续执行" : text);
        i.putExtra(EXTRA_STATE, state == null || state.isEmpty() ? "running" : state);
        i.putExtra(EXTRA_MODE, "media".equals(mode) ? "media" : "task");
        try {
            if (Build.VERSION.SDK_INT >= 26) ctx.startForegroundService(i);
            else ctx.startService(i);
        } catch (Exception ignored) {
            /* Android 12+ 后台限制时静默降级 */
        }
    }

    static void stop(Context ctx) {
        running = false;
        try {
            ctx.stopService(new Intent(ctx, PolarisKeepAliveService.class));
        } catch (Exception ignored) {
        }
    }

    private void emitTaskControl(String action) {
        Events ev = activeEvents;
        if (ev == null) return;
        try {
            JSONObject d = new JSONObject();
            d.put("action", action);
            d.put("source", "notification");
            ev.emit(Events.OVERLAY_ACTION, d);
        } catch (Exception ignored) {
        }
    }

    private void emitMediaControl(String action) {
        Events ev = activeEvents;
        if (ev == null) return;
        try {
            JSONObject d = new JSONObject();
            d.put("action", action);
            d.put("source", "media-session");
            ev.emit(Events.MEDIA_CONTROL, d);
        } catch (Exception ignored) {
        }
    }

    private void ensureMediaSession() {
        if (mediaSession != null) return;
        mediaSession = new MediaSession(this, "PolarisMediaSession");
        mediaSession.setCallback(new MediaSession.Callback() {
            @Override
            public void onPlay() {
                lastState = "running";
                updateMediaSessionState();
                refreshNotification();
                emitMediaControl("play");
            }

            @Override
            public void onPause() {
                lastState = "paused";
                updateMediaSessionState();
                refreshNotification();
                emitMediaControl("pause");
            }

            @Override
            public void onSkipToPrevious() {
                emitMediaControl("prev");
            }

            @Override
            public void onSkipToNext() {
                emitMediaControl("next");
            }

            @Override
            public void onStop() {
                emitMediaControl("stop");
            }
        });
        mediaSession.setActive(true);
    }

    private void updateMediaSessionState() {
        if (mediaSession == null) return;
        boolean paused = "paused".equals(lastState) || "handoff".equals(lastState);
        long actions = PlaybackState.ACTION_PLAY
                | PlaybackState.ACTION_PAUSE
                | PlaybackState.ACTION_PLAY_PAUSE
                | PlaybackState.ACTION_SKIP_TO_PREVIOUS
                | PlaybackState.ACTION_SKIP_TO_NEXT
                | PlaybackState.ACTION_STOP;
        mediaSession.setPlaybackState(new PlaybackState.Builder()
                .setActions(actions)
                .setState(paused ? PlaybackState.STATE_PAUSED : PlaybackState.STATE_PLAYING, PlaybackState.PLAYBACK_POSITION_UNKNOWN, 1.0f)
                .build());
        mediaSession.setMetadata(new MediaMetadata.Builder()
                .putString(MediaMetadata.METADATA_KEY_TITLE, lastTitle)
                .putString(MediaMetadata.METADATA_KEY_ARTIST, lastText)
                .build());
    }

    private PendingIntent mediaCmdPi(String cmd, int reqCode) {
        Intent i = new Intent(this, PolarisKeepAliveService.class)
                .setAction(ACTION_MEDIA_CMD)
                .putExtra("cmd", cmd);
        return PendingIntent.getService(this, reqCode, i, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    private Notification buildNotification(String title, String text, String state, String mode) {
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (nm != null && Build.VERSION.SDK_INT >= 26) {
            NotificationChannel ch = new NotificationChannel(CHANNEL_ID, "后台运行与语音播放", NotificationManager.IMPORTANCE_LOW);
            ch.setDescription("确保切换应用或锁屏时语音朗读、无限模式与跨应用任务继续执行");
            nm.createNotificationChannel(ch);
        }

        Intent launch = new Intent(this, MainActivity.class);
        launch.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent openPi = PendingIntent.getActivity(this, 1, launch, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        boolean paused = "paused".equals(state) || "handoff".equals(state);
        Notification.Builder nb = new Notification.Builder(this, CHANNEL_ID)
                .setSmallIcon(android.R.drawable.ic_lock_silent_mode_off)
                .setContentTitle(title)
                .setContentText(text)
                .setOngoing(!paused)
                .setOnlyAlertOnce(true)
                .setVisibility(Notification.VISIBILITY_PUBLIC)
                .setContentIntent(openPi);

        if ("media".equals(mode)) {
            ensureMediaSession();
            updateMediaSessionState();
            Notification.MediaStyle style = new Notification.MediaStyle()
                    .setShowActionsInCompactView(0, 1, 2);
            if (mediaSession != null) style.setMediaSession(mediaSession.getSessionToken());
            nb.setStyle(style);
            nb.addAction(new Notification.Action.Builder(
                    android.R.drawable.ic_media_previous, "上一句", mediaCmdPi("prev", 21)).build());
            nb.addAction(new Notification.Action.Builder(
                    paused ? android.R.drawable.ic_media_play : android.R.drawable.ic_media_pause,
                    paused ? "播放" : "暂停",
                    mediaCmdPi(paused ? "play" : "pause", 22)).build());
            nb.addAction(new Notification.Action.Builder(
                    android.R.drawable.ic_media_next, "下一句", mediaCmdPi("next", 23)).build());
            nb.addAction(new Notification.Action.Builder(
                    android.R.drawable.ic_menu_close_clear_cancel, "停止", mediaCmdPi("stop", 24)).build());
            return nb.build();
        }

        nb.setStyle(new Notification.BigTextStyle().bigText(text));
        Intent toggleIntent = new Intent(this, PolarisKeepAliveService.class)
                .setAction(paused ? ACTION_CMD_RESUME : ACTION_CMD_PAUSE);
        PendingIntent togglePi = PendingIntent.getService(
                this, paused ? 12 : 11, toggleIntent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Intent stopTaskIntent = new Intent(this, PolarisKeepAliveService.class)
                .setAction(ACTION_CMD_STOP_TASK);
        PendingIntent stopTaskPi = PendingIntent.getService(
                this, 13, stopTaskIntent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        nb.addAction(new Notification.Action.Builder(null, paused ? "交回 AI 继续" : "接手/暂停", togglePi).build());
        nb.addAction(new Notification.Action.Builder(null, "停止任务", stopTaskPi).build());
        return nb.build();
    }

    private void refreshNotification() {
        if (!running) return;
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (nm != null) nm.notify(NOTIF_ID, buildNotification(lastTitle, lastText, lastState, lastMode));
    }

    private void refreshWakeLock() {
        if (wakeLock == null) {
            PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
            if (pm != null) {
                wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "polaris:bg");
                wakeLock.setReferenceCounted(false);
            }
        }
        if (wakeLock != null) {
            try {
                // 每次更新直接刷新租约（修复原 !isHeld() 导致 60 分钟后永不续期的 bug）
                wakeLock.acquire(WAKELOCK_SLICE_MS);
            } catch (Exception ignored) {
            }
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : null;
        if (ACTION_STOP.equals(action)) {
            stopSelf();
            return START_NOT_STICKY;
        }
        if (ACTION_MEDIA_CMD.equals(action)) {
            String cmd = intent.getStringExtra("cmd");
            if (cmd != null && !cmd.isEmpty()) {
                if ("pause".equals(cmd)) lastState = "paused";
                else if ("play".equals(cmd)) lastState = "running";
                emitMediaControl(cmd);
                refreshNotification();
            }
            return START_STICKY;
        }
        if (ACTION_CMD_PAUSE.equals(action)) {
            lastState = "paused";
            emitTaskControl("pause");
            if (running) {
                NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
                if (nm != null) nm.notify(NOTIF_ID, buildNotification(lastTitle, "已暂停，等你操作完点「交回 AI 继续」", lastState, lastMode));
            }
            return START_STICKY;
        }
        if (ACTION_CMD_RESUME.equals(action)) {
            lastState = "running";
            emitTaskControl("resume");
            if (running) {
                NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
                if (nm != null) nm.notify(NOTIF_ID, buildNotification(lastTitle, "已交回 AI，继续执行中…", lastState, lastMode));
            }
            return START_STICKY;
        }
        if (ACTION_CMD_STOP_TASK.equals(action)) {
            emitTaskControl("stop");
            return START_STICKY;
        }

        String title = intent != null ? intent.getStringExtra(EXTRA_TITLE) : null;
        String text = intent != null ? intent.getStringExtra(EXTRA_TEXT) : null;
        String state = intent != null ? intent.getStringExtra(EXTRA_STATE) : null;
        String mode = intent != null ? intent.getStringExtra(EXTRA_MODE) : null;
        if (title == null || title.isEmpty()) title = "Polaris 后台运行中";
        if (text == null || text.isEmpty()) text = "切到其他应用时任务会继续执行";
        if (state == null || state.isEmpty()) state = "running";
        if (mode == null || mode.isEmpty()) mode = "task";
        lastTitle = title;
        lastText = text;
        lastState = state;
        lastMode = mode;

        Notification notif = buildNotification(title, text, state, mode);
        if (Build.VERSION.SDK_INT >= 34) {
            int fgsType = "media".equals(mode)
                    ? ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
                    : ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC;
            startForeground(NOTIF_ID, notif, fgsType);
        } else {
            startForeground(NOTIF_ID, notif);
        }

        refreshWakeLock();
        main.removeCallbacks(renewWakeLockTask);
        main.postDelayed(renewWakeLockTask, WAKELOCK_RENEW_MS);
        running = true;
        return START_STICKY;
    }

    @Override
    public void onTimeout(int startId, int fgsType) {
        // Android 15 dataSync 前台服务超限时优雅停止，避免系统抛 ForegroundServiceDidNotStopInTimeException
        stopSelf();
    }

    @Override
    public void onDestroy() {
        running = false;
        main.removeCallbacksAndMessages(null);
        if (mediaSession != null) {
            try {
                mediaSession.setActive(false);
                mediaSession.release();
            } catch (Exception ignored) {
            }
            mediaSession = null;
        }
        if (wakeLock != null && wakeLock.isHeld()) {
            try {
                wakeLock.release();
            } catch (Exception ignored) {
            }
        }
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
