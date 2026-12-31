package phone.polaris.app;

import android.Manifest;
import android.app.Activity;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.database.Cursor;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.os.VibratorManager;
import android.provider.MediaStore;
import android.provider.OpenableColumns;
import android.provider.Settings;
import android.speech.RecognitionListener;
import android.speech.RecognitionService;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;
import android.util.Base64;
import android.util.Log;
import android.view.WindowManager;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.regex.Pattern;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.BiConsumer;

/**
 * 页面经 POST /~native/<能力> 调用的原生能力。每个能力都是「一个动作 + 一段 JSON 参数 + 一次回复」，
 * 回复形状见 LocalServer；失败时给出机器可读的 error（页面据此决定要不要申请权限后重试）和给人看的 message。
 */
final class NativeActions {
    interface Callback {
        void ok(JSONObject data);

        void fail(String code, String message);
    }

    /** 接收一个布尔结果（标准库里没有这个现成的函数式接口）。 */
    interface BooleanCallback {
        void accept(boolean value);
    }

    /** 需要界面配合的动作交给 Activity 去做。 */
    interface Host {
        /** 切到主线程执行。 */
        void onMain(Runnable r);

        /** 发起一个等结果的操作；对方不存在时直接按「取消」回调。 */
        void startForResult(Intent intent, BiConsumer<Integer, Intent> onDone);

        /** 申请运行期权限；回调的是「是否全部拿到」。 */
        void askPermissions(String[] permissions, BooleanCallback onDone);

        boolean hasPermission(String permission);

        /** 切换粘性沉浸全屏（隐藏状态栏与导航栏，边缘滑动临时呼出） */
        void setFullscreen(boolean enabled);

        /** 开/关主线程帧间隔探针（第 0 批 0B，默认关；见 MainActivity.setDiagFrameProbe） */
        void setDiagFrameProbe(boolean on);

        /** 轻量直推语音音量振幅给前端波形（不经过 Events 100 条环形队列） */
        void dispatchVoiceLevel(float level, boolean speaking);
    }

    static final String UNSUPPORTED = "unsupported";
    static final String PERMISSION = "permission";
    static final String UNAVAILABLE = "unavailable";
    static final String CANCELLED = "cancelled";
    static final String BAD_REQUEST = "bad-request";
    static final String FAILED = "failed";

    /** 这台设备（这个壳）支持的动作，随 device.info 告诉页面，页面据此决定显示哪些入口。 */
    private final List<String> supported = buildSupported();

    private static List<String> buildSupported() {
        java.util.ArrayList<String> list = new java.util.ArrayList<>(Arrays.asList(
                "clipboard.read", "clipboard.write", "notify", "vibrate", "open.url", "location.get",
                "speak", "speak.stop", "speak.voices",
                "audio.play", "audio.pause", "audio.resume", "audio.stop", "audio.params",
                "listen",
                "speech.stop", "speech.cancel", "speech.info", "speech.open_engine_settings",
                "audio.record.start", "audio.record.stop", "audio.record.cancel", "audio.record.snapshot",
                "permission.request", "photo.take", "data.save", "file.pick", "keep_awake", "window.fullscreen",
                "proactive.schedule", "proactive.cancel", "proactive.consume_pending",
                "proactive.sync_snapshot", "proactive.drain_inbox",
                "plugin.save", "plugin.remove", "plugin.list",
                "backup.save", "backup.list", "backup.read", "backup.delete",
                "backup.asset_put", "backup.asset_list", "backup.asset_get",
                "diag.on", "diag.off"));
        list.addAll(java.util.Arrays.asList(AppUpdateActions.ACTIONS));
        list.addAll(PhoneControlActions.ACTIONS);
        list.addAll(BrowserEngine.ACTIONS);
        return list;
    }

    private static final Pattern PLUGIN_ID_RE = Pattern.compile("^[a-z][a-z0-9_-]{1,31}$");
    private static final int MAX_PLUGIN_FILE_BYTES = 2 * 1024 * 1024;
    private static final Pattern BACKUP_ID_RE = Pattern.compile("^[a-zA-Z0-9_-]{4,64}$");
    private static final int MAX_BACKUP_BYTES = 48 * 1024 * 1024;
    private static final int MAX_BACKUP_KEEP = 5;
    private static final int MAX_BACKUP_ASSET_BYTES = 15 * 1024 * 1024;
    private static final Object BACKUP_LOCK = new Object();

    private static final String CHANNEL = "polaris";
    private static final String CHANNEL_CHATROOM = "polaris_chatroom";
    private static final long FRESH_LOCATION_NS = 120_000_000_000L; // 2 分钟内的定位直接用
    private static final long LOCATION_WAIT_MS = 20_000;

    private final Activity activity;
    private final Context context;
    private final Host host;
    private final ShareFiles files;
    private final Speaker speaker;
    private final Events events;
    private final Handler main = new Handler(Looper.getMainLooper());
    /** 通用异步 IO 池（文件/传感器/插件/录屏等互不阻塞） */
    private final ExecutorService io = Executors.newFixedThreadPool(3);
    /** 无障碍跨 App 动作专属单飞队列（保证屏幕操作严格有序、不与通用 IO 互相卡顿） */
    private final ExecutorService a11yExec = Executors.newSingleThreadExecutor();
    private final PhoneControlActions phoneCtrl;
    private final BrowserEngine browserEngine;
    private final AppUpdateActions appUpdates;
    /** 内置终端；轻量版安装包里为 null，此时 term.* 动作一律按「不支持」回复 */
    private final TermEngine termEngine;
    private int notificationSeq = 1000;
    private static final int REC_SAMPLE_RATE = 16000;
    private static final int REC_MAX_PCM_BYTES = REC_SAMPLE_RATE * 2 * 120; // 最长 120 秒 (~3.84MB)
    private final Object pcmLock = new Object();
    private volatile boolean pcmRecording = false;
    private AudioRecord activeAudioRecord;
    private Thread activeRecordThread;
    private ByteArrayOutputStream activePcmBuf;
    private long activeRecordStartMs;
    private volatile long activeLastSpokeMs;
    private volatile int activeLastSpokeBytes;
    private volatile double activeNoiseFloor = 0.0025;
    private long lastRmsEmitMs;
    private SpeechRecognizer activeRecognizer;
    private Callback activeSpeechCb;
    private String activeSpeechPartial = "";
    private String activeSpeechEnginePkg = "";
    private Runnable activeSpeechTimeout;

    NativeActions(Activity activity, Host host, ShareFiles files, Speaker speaker, Events events, BrowserEngine browserEngine) {
        this.activity = activity;
        this.context = activity.getApplicationContext();
        this.host = host;
        this.files = files;
        this.speaker = speaker;
        this.events = events;
        this.phoneCtrl = new PhoneControlActions(activity, host, io, a11yExec);
        this.browserEngine = browserEngine;
        this.appUpdates = new AppUpdateActions(context, events, io);
        // 完整版与轻量版是同一套代码：构建时按 phoneFull 注入布尔资源，只有完整版装配终端引擎
        this.termEngine = activity.getResources().getBoolean(R.bool.phone_full) ? new TermEngine(context) : null;
        if (termEngine != null) supported.addAll(TermEngine.ACTIONS);
    }

    void destroy() {
        phoneCtrl.destroy();
        if (termEngine != null) termEngine.destroy();
    }

    void handle(String action, JSONObject args, Callback cb) {
        switch (action) {
            case "device.info": deviceInfo(cb); break;
            case "window.fullscreen": {
                boolean enabled = args.optBoolean("enabled", true);
                host.setFullscreen(enabled);
                JSONObject out = new JSONObject();
                try {
                    out.put("enabled", enabled);
                } catch (JSONException ignored) {
                }
                cb.ok(out);
                break;
            }
            case "diag.on":
            case "diag.off": {
                // 第 0 批 0B：页面诊断开关同步控制原生主线程帧间隔探针（默认关，不采集内容）
                final boolean on = "diag.on".equals(action);
                host.onMain(() -> host.setDiagFrameProbe(on));
                JSONObject out = new JSONObject();
                try {
                    out.put("on", on);
                } catch (JSONException ignored) {
                }
                cb.ok(out);
                break;
            }
            case "clipboard.read": host.onMain(() -> clipboardRead(cb)); break;
            case "clipboard.write": host.onMain(() -> clipboardWrite(args, cb)); break;
            case "notify": host.onMain(() -> notifyUser(args, cb)); break;
            case "vibrate": phoneCtrl.vibrate(args, cb); break;
            case "open.url": host.onMain(() -> openUrl(args, cb)); break;
            case "location.get": host.onMain(() -> location(cb)); break;
            case "speak": speak(args, cb); break;
            case "speak.stop": speaker.stop(cb); break;
            case "speak.voices": speaker.listVoices(cb); break;
            case "audio.play": io.execute(() -> speaker.playAudio(args, cb)); break;
            case "audio.pause": speaker.pauseAudio(cb); break;
            case "audio.resume": speaker.resumeAudio(cb); break;
            case "audio.stop": speaker.stop(cb); break;
            case "audio.params": speaker.setAudioParams(args, cb); break;
            case "listen": host.onMain(() -> listen(cb)); break;
            case "speech.stop": host.onMain(() -> speechStop(cb)); break;
            case "speech.cancel": host.onMain(() -> speechCancel(cb)); break;
            case "speech.info": host.onMain(() -> speechInfo(cb)); break;
            case "speech.open_engine_settings": host.onMain(() -> speechOpenEngineSettings(args, cb)); break;
            case "audio.record.start": host.onMain(() -> audioRecordStart(cb)); break;
            case "audio.record.stop": host.onMain(() -> audioRecordStop(args, cb)); break;
            case "audio.record.cancel": host.onMain(() -> audioRecordCancel(cb)); break;
            case "audio.record.snapshot": io.execute(() -> audioRecordSnapshot(args, cb)); break;
            case "permission.request": host.onMain(() -> requestPermission(args, cb)); break;
            case "photo.take": host.onMain(() -> takePhoto(cb)); break;
            case "data.save": host.onMain(() -> saveDocument(args, cb)); break;
            case "file.pick": host.onMain(() -> pickAndReadFile(args, cb)); break;
            case "keep_awake": host.onMain(() -> keepAwake(args, cb)); break;
            case "proactive.schedule": host.onMain(() -> proactiveSchedule(args, cb)); break;
            case "proactive.cancel": host.onMain(() -> proactiveCancel(cb)); break;
            case "proactive.consume_pending": host.onMain(() -> proactiveConsumePending(cb)); break;
            case "proactive.sync_snapshot": io.execute(() -> proactiveSyncSnapshot(args, cb)); break;
            case "proactive.drain_inbox": io.execute(() -> proactiveDrainInbox(cb)); break;
            case "plugin.save": io.execute(() -> pluginSave(args, cb)); break;
            case "plugin.remove": io.execute(() -> pluginRemove(args, cb)); break;
            case "plugin.list": io.execute(() -> pluginList(cb)); break;
            case "backup.save": io.execute(() -> backupSave(args, cb)); break;
            case "backup.list": io.execute(() -> backupList(cb)); break;
            case "backup.read": io.execute(() -> backupRead(args, cb)); break;
            case "backup.delete": io.execute(() -> backupDelete(args, cb)); break;
            case "backup.asset_put": io.execute(() -> backupAssetPut(args, cb)); break;
            case "backup.asset_list": io.execute(() -> backupAssetList(cb)); break;
            case "backup.asset_get": io.execute(() -> backupAssetGet(args, cb)); break;
            case "app.update.status":
            case "app.update.check":
            case "app.update.run":
            case "app.update.open_settings":
                appUpdates.handle(action, args, cb); break;
            default:
                if (!phoneCtrl.handle(action, args, cb) && (browserEngine == null || !browserEngine.handle(action, args, cb))
                        && (termEngine == null || !termEngine.handle(action, args, cb))) {
                    cb.fail(UNSUPPORTED, "这台设备不支持「" + action + "」");
                }
        }
    }

    // ------------------------------------------------------------ 设备

    private void deviceInfo(Callback cb) {
        ok(cb, () -> {
            String brand = Build.MANUFACTURER == null ? "" : Build.MANUFACTURER.trim();
            if (!brand.isEmpty()) brand = brand.substring(0, 1).toUpperCase(Locale.ROOT) + brand.substring(1);
            String version = "1.0.1";
            try {
                String v = context.getPackageManager().getPackageInfo(context.getPackageName(), 0).versionName;
                if (v != null) version = v;
            } catch (PackageManager.NameNotFoundException ignored) {
                // 不可能：查的就是自己
            }
            return obj(
                    "platform", "android",
                    "brand", brand,
                    "model", Build.MODEL == null ? "" : Build.MODEL,
                    "os", "Android " + Build.VERSION.RELEASE,
                    "app", version,
                    "actions", new JSONArray(supported),
                    // 安装包类型（light=轻量版 / full=完整版）与 CPU 首选 ABI：关于页与终端环境展示用
                    "variant", context.getResources().getBoolean(R.bool.phone_full) ? "full" : "light",
                    "arch", Build.SUPPORTED_ABIS == null || Build.SUPPORTED_ABIS.length == 0 ? "" : Build.SUPPORTED_ABIS[0],
                    // 原生进程的纪元：页面凭它判断「上次留下的分享文件还在不在」
                    "epoch", events.epoch);
        });
    }

    private void vibrate(JSONObject args, Callback cb) {
        int ms = Math.max(50, Math.min(2000, args.optInt("ms", 200)));
        Vibrator v;
        if (Build.VERSION.SDK_INT >= 31) {
            VibratorManager vm = (VibratorManager) context.getSystemService(Context.VIBRATOR_MANAGER_SERVICE);
            v = vm == null ? null : vm.getDefaultVibrator();
        } else {
            v = (Vibrator) context.getSystemService(Context.VIBRATOR_SERVICE);
        }
        if (v == null || !v.hasVibrator()) {
            cb.fail(UNAVAILABLE, "这台设备没有震动马达");
            return;
        }
        v.vibrate(VibrationEffect.createOneShot(ms, VibrationEffect.DEFAULT_AMPLITUDE));
        ok(cb, JSONObject::new);
    }

    private void openUrl(JSONObject args, Callback cb) {
        Uri uri = Uri.parse(args.optString("url", ""));
        String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
        if (!(scheme.equals("http") || scheme.equals("https") || scheme.equals("mailto") || scheme.equals("tel"))) {
            cb.fail(BAD_REQUEST, "只支持 http、https、mailto、tel 链接");
            return;
        }
        try {
            activity.startActivity(new Intent(Intent.ACTION_VIEW, uri));
            ok(cb, JSONObject::new);
        } catch (Exception e) { // ActivityNotFoundException 及个别定制的限制
            cb.fail(FAILED, "没有应用能打开这个链接");
        }
    }

    @SuppressWarnings("deprecation")
    private void keepAwake(JSONObject args, Callback cb) {
        int flag = WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON;
        if (args.optBoolean("on", false)) activity.getWindow().addFlags(flag);
        else activity.getWindow().clearFlags(flag);
        ok(cb, JSONObject::new);
    }

    // ------------------------------------------------------------ 剪贴板

    private void clipboardRead(Callback cb) {
        ClipboardManager cm = (ClipboardManager) context.getSystemService(Context.CLIPBOARD_SERVICE);
        if (cm == null) {
            cb.fail(UNAVAILABLE, "这台设备没有剪贴板服务");
            return;
        }
        try {
            ClipData clip = cm.getPrimaryClip();
            CharSequence text = clip == null || clip.getItemCount() == 0 ? "" : clip.getItemAt(0).coerceToText(context);
            String s = text == null ? "" : text.toString();
            ok(cb, () -> obj("text", s));
        } catch (SecurityException e) {
            cb.fail(PERMISSION, "系统现在不允许读取剪贴板。请先切回你复制内容的那个应用停一下，再回来重试。");
        }
    }

    private void clipboardWrite(JSONObject args, Callback cb) {
        String text = args.isNull("text") ? "" : args.optString("text", "");
        ClipboardManager cm = (ClipboardManager) context.getSystemService(Context.CLIPBOARD_SERVICE);
        if (cm == null) {
            cb.fail(UNAVAILABLE, "这台设备没有剪贴板服务");
            return;
        }
        try {
            cm.setPrimaryClip(ClipData.newPlainText("polaris", text));
            ok(cb, JSONObject::new);
        } catch (SecurityException e) {
            cb.fail(PERMISSION, "系统现在不允许改写剪贴板");
        }
    }

    // ------------------------------------------------------------ 通知

    private void notifyUser(JSONObject args, Callback cb) {
        String text = args.optString("text", "").trim();
        String title = args.optString("title", "").trim();
        String route = args.optString("route", "").trim();
        String channelKey = args.optString("channel", "").trim();
        if (text.isEmpty()) {
            cb.fail(BAD_REQUEST, "通知内容不能为空");
            return;
        }
        NotificationManager nm = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) {
            cb.fail(UNAVAILABLE, "这台设备没有通知功能");
            return;
        }
        if (Build.VERSION.SDK_INT >= 33 && !host.hasPermission(Manifest.permission.POST_NOTIFICATIONS)) {
            cb.fail(PERMISSION, "需要通知权限");
            return;
        }
        if (!nm.areNotificationsEnabled()) {
            cb.fail(PERMISSION, "本应用的通知被关掉了：请在系统设置里允许 Polaris 发通知");
            return;
        }
        String chId = "chatroom".equals(channelKey) ? CHANNEL_CHATROOM : CHANNEL;
        String chName = "chatroom".equals(channelKey) ? "聊天室主动消息" : "Polaris";
        nm.createNotificationChannel(new NotificationChannel(chId, chName, NotificationManager.IMPORTANCE_DEFAULT));
        Intent openIntent = new Intent(context, activity.getClass());
        openIntent.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        if (!route.isEmpty()) openIntent.putExtra("polaris_route", route);
        int reqId = notificationSeq++;
        PendingIntent tap = PendingIntent.getActivity(
                context, reqId, openIntent,
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        Notification n = new Notification.Builder(context, chId)
                .setSmallIcon(R.drawable.ic_notify)
                .setContentTitle(title.isEmpty() ? "Polaris" : title)
                .setContentText(text)
                .setStyle(new Notification.BigTextStyle().bigText(text))
                .setContentIntent(tap)
                .setAutoCancel(true)
                .build();
        nm.notify(reqId, n);
        ok(cb, JSONObject::new);
    }

    private void proactiveSchedule(JSONObject args, Callback cb) {
        long triggerAt = args.optLong("triggerAt", 0L);
        String reason = args.optString("reason", "chatroom");
        if (triggerAt <= 0L) {
            cb.fail(BAD_REQUEST, "缺少合法的 triggerAt 时间戳");
            return;
        }
        ProactiveAlarmReceiver.scheduleNext(context, triggerAt, reason);
        ok(cb, () -> obj("scheduled", true, "triggerAt", triggerAt));
    }

    private void proactiveCancel(Callback cb) {
        ProactiveAlarmReceiver.cancelScheduled(context);
        ProactiveAlarmReceiver.clearAutoStop();
        ok(cb, () -> obj("cancelled", true));
    }

    private void proactiveConsumePending(Callback cb) {
        long pendingAt = ProactiveAlarmReceiver.consumePendingAt(context);
        ok(cb, () -> obj("pendingAt", pendingAt));
    }

    private void proactiveSyncSnapshot(JSONObject args, Callback cb) {
        JSONObject snap = args.optJSONObject("snapshot");
        if (snap == null) {
            cb.fail(BAD_REQUEST, "缺少 snapshot 对象");
            return;
        }
        ProactiveWorkerService.saveSnapshot(context, snap.toString());
        ok(cb, () -> obj("synced", true));
    }

    private void proactiveDrainInbox(Callback cb) {
        JSONArray entries = ProactiveWorkerService.drainInbox(context);
        ok(cb, () -> obj("entries", entries));
    }

    // ------------------------------------------------------------ 定位

    private void location(Callback cb) {
        LocationManager lm = (LocationManager) context.getSystemService(Context.LOCATION_SERVICE);
        if (lm == null) {
            cb.fail(UNAVAILABLE, "这台设备没有定位功能");
            return;
        }
        if (!(host.hasPermission(Manifest.permission.ACCESS_FINE_LOCATION) || host.hasPermission(Manifest.permission.ACCESS_COARSE_LOCATION))) {
            cb.fail(PERMISSION, "需要定位权限");
            return;
        }
        Location last = lastKnown(lm);
        if (last != null && SystemClock.elapsedRealtimeNanos() - last.getElapsedRealtimeNanos() < FRESH_LOCATION_NS) {
            replyLocation(last, false, cb);
            return;
        }
        requestLocation(lm, last, cb);
    }

    private Location lastKnown(LocationManager lm) {
        Location best = null;
        for (String provider : new String[]{LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER, LocationManager.PASSIVE_PROVIDER}) {
            try {
                Location l = lm.getLastKnownLocation(provider);
                if (l != null && (best == null || l.getElapsedRealtimeNanos() > best.getElapsedRealtimeNanos())) best = l;
            } catch (IllegalArgumentException | SecurityException ignored) {
                // 这台设备没有这个提供方
            }
        }
        return best;
    }

    /** 现取一个位置；等不到就用手里那个旧的（如实标明是旧的），一个都没有才报错。 */
    @SuppressWarnings("deprecation")
    private void requestLocation(LocationManager lm, Location fallback, Callback cb) {
        final AtomicBoolean done = new AtomicBoolean(false);
        final LocationListener[] holder = new LocationListener[1];
        final Runnable timeout = () -> {
            if (!done.compareAndSet(false, true)) return;
            lm.removeUpdates(holder[0]);
            if (fallback != null) replyLocation(fallback, true, cb);
            else cb.fail(UNAVAILABLE, "拿不到位置：请确认已经打开定位（GPS 或网络定位），换个地方再试。");
        };
        // 不用 lambda：旧系统上这个接口的其余回调不是默认方法，得把四个都实现出来
        holder[0] = new LocationListener() {
            @Override
            public void onLocationChanged(Location location) {
                if (!done.compareAndSet(false, true)) return;
                main.removeCallbacks(timeout);
                lm.removeUpdates(this);
                replyLocation(location, false, cb);
            }

            @Override
            public void onStatusChanged(String provider, int status, Bundle extras) {
            }

            @Override
            public void onProviderEnabled(String provider) {
            }

            @Override
            public void onProviderDisabled(String provider) {
            }
        };
        boolean asked = false;
        for (String provider : new String[]{LocationManager.NETWORK_PROVIDER, LocationManager.GPS_PROVIDER}) {
            try {
                if (lm.isProviderEnabled(provider)) {
                    lm.requestSingleUpdate(provider, holder[0], Looper.getMainLooper());
                    asked = true;
                }
            } catch (IllegalArgumentException | SecurityException ignored) {
                // 这个提供方不可用，试下一个
            }
        }
        if (!asked) {
            if (fallback != null) replyLocation(fallback, true, cb);
            else cb.fail(UNAVAILABLE, "定位没有打开：请在系统设置里打开定位后再试。");
            return;
        }
        main.postDelayed(timeout, LOCATION_WAIT_MS);
    }

    private static void replyLocation(Location l, boolean stale, Callback cb) {
        ok(cb, () -> {
            JSONObject o = obj("latitude", l.getLatitude(), "longitude", l.getLongitude());
            if (l.hasAccuracy()) o.put("accuracy", (double) l.getAccuracy());
            if (stale) o.put("stale", true);
            return o;
        });
    }

    // ------------------------------------------------------------ 语音

    private void speak(JSONObject args, Callback cb) {
        String text = args.isNull("text") ? "" : args.optString("text", "").trim();
        if (text.isEmpty()) {
            cb.fail(BAD_REQUEST, "要朗读的文字不能为空");
            return;
        }
        speaker.speak(text, args, cb);
    }

    private static boolean isXiaomiSpeechPkg(String pkg) {
        if (pkg == null) return false;
        String p = pkg.toLowerCase(Locale.ROOT);
        return p.contains("xiaomi.mibrain") || p.contains("miui.voice") || p.contains("xiaomi.voice");
    }

    private List<ResolveInfo> queryRecognitionServices() {
        try {
            Intent svcIntent = new Intent(RecognitionService.SERVICE_INTERFACE);
            List<ResolveInfo> list = context.getPackageManager().queryIntentServices(svcIntent, 0);
            return list != null ? list : new ArrayList<>();
        } catch (Exception e) {
            return new ArrayList<>();
        }
    }

    private String resolveDefaultSpeechActivityPkg() {
        try {
            Intent i = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
            ResolveInfo ri = context.getPackageManager().resolveActivity(i, 0);
            return ri != null && ri.activityInfo != null ? ri.activityInfo.packageName : "";
        } catch (Exception e) {
            return "";
        }
    }

    private static String speechErrorLabel(int code) {
        switch (code) {
            case SpeechRecognizer.ERROR_NETWORK_TIMEOUT: return "网络超时";
            case SpeechRecognizer.ERROR_NETWORK: return "网络或引擎鉴权错误";
            case SpeechRecognizer.ERROR_AUDIO: return "麦克风音频采集失败";
            case SpeechRecognizer.ERROR_SERVER: return "语音服务端拒绝";
            case SpeechRecognizer.ERROR_CLIENT: return "语音引擎客户端异常";
            case SpeechRecognizer.ERROR_SPEECH_TIMEOUT: return "未检测到说话";
            case SpeechRecognizer.ERROR_NO_MATCH: return "没有听清内容";
            case SpeechRecognizer.ERROR_RECOGNIZER_BUSY: return "语音引擎正忙";
            case SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS: return "系统语音引擎缺少授权";
            default: return "引擎错误(" + code + ")";
        }
    }

    private void releaseSpeechRecognizer() {
        if (activeSpeechTimeout != null) {
            main.removeCallbacks(activeSpeechTimeout);
            activeSpeechTimeout = null;
        }
        if (activeRecognizer != null) {
            try { activeRecognizer.cancel(); } catch (Exception ignored) {}
            try { activeRecognizer.destroy(); } catch (Exception ignored) {}
            activeRecognizer = null;
        }
        activeSpeechPartial = "";
        activeSpeechEnginePkg = "";
    }

    private void finishActiveSpeechOk(String text, String engine) {
        Callback cb = activeSpeechCb;
        activeSpeechCb = null;
        releaseSpeechRecognizer();
        if (cb != null) {
            ok(cb, () -> obj("text", text, "engine", engine));
        }
    }

    private void finishActiveSpeechFail(String code, String msg) {
        Callback cb = activeSpeechCb;
        activeSpeechCb = null;
        releaseSpeechRecognizer();
        if (cb != null) {
            cb.fail(code, msg);
        }
    }

    /** 查询本机语音识别引擎状态（供设置页与错误引导精准诊断，识别小米 mibrain 限制）。 */
    private void speechInfo(Callback cb) {
        try {
            boolean mic = host.hasPermission(Manifest.permission.RECORD_AUDIO);
            boolean onDevice = Build.VERSION.SDK_INT >= 31 && SpeechRecognizer.isOnDeviceRecognitionAvailable(context);
            boolean svcAvail = SpeechRecognizer.isRecognitionAvailable(context);
            String actPkg = resolveDefaultSpeechActivityPkg();
            List<ResolveInfo> svcs = queryRecognitionServices();
            PackageManager pm = context.getPackageManager();
            JSONArray arr = new JSONArray();
            boolean hasNonXiaomi = false;
            String xiaomiPkg = isXiaomiSpeechPkg(actPkg) ? actPkg : "";
            for (ResolveInfo ri : svcs) {
                if (ri.serviceInfo == null) continue;
                String pkg = ri.serviceInfo.packageName;
                if (!isXiaomiSpeechPkg(pkg)) hasNonXiaomi = true;
                else if (xiaomiPkg.isEmpty()) xiaomiPkg = pkg;
                JSONObject o = new JSONObject();
                o.put("package", pkg);
                o.put("className", ri.serviceInfo.name);
                o.put("label", String.valueOf(ri.loadLabel(pm)));
                arr.put(o);
            }
            JSONObject out = new JSONObject();
            out.put("micPermission", mic);
            out.put("onDeviceAvailable", onDevice);
            out.put("serviceAvailable", svcAvail);
            out.put("defaultActivityPackage", actPkg);
            out.put("xiaomiEnginePackage", xiaomiPkg);
            out.put("isXiaomiEngine", !xiaomiPkg.isEmpty() && !hasNonXiaomi && !onDevice);
            out.put("hasNonXiaomiService", hasNonXiaomi);
            out.put("services", arr);
            cb.ok(out);
        } catch (Exception e) {
            cb.fail(FAILED, "读取语音引擎状态失败：" + e.getMessage());
        }
    }

    /** 打开系统语音引擎自身的应用权限页（如小米 com.xiaomi.mibrain.speech）或系统语音输入引擎设置页。 */
    private void speechOpenEngineSettings(JSONObject args, Callback cb) {
        String target = args.optString("target", "engine_app");
        try {
            Intent intent = null;
            if ("voice_input".equals(target)) {
                intent = new Intent(Settings.ACTION_VOICE_INPUT_SETTINGS);
                if (intent.resolveActivity(context.getPackageManager()) == null) {
                    intent = new Intent(Settings.ACTION_INPUT_METHOD_SETTINGS);
                }
            } else if ("app_settings".equals(target)) {
                intent = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + context.getPackageName()));
            } else {
                String pkg = args.optString("package", "").trim();
                if (pkg.isEmpty()) pkg = resolveDefaultSpeechActivityPkg();
                if (pkg.isEmpty()) {
                    for (ResolveInfo ri : queryRecognitionServices()) {
                        if (ri.serviceInfo != null) {
                            pkg = ri.serviceInfo.packageName;
                            break;
                        }
                    }
                }
                if (!pkg.isEmpty()) {
                    intent = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + pkg));
                } else {
                    intent = new Intent(Settings.ACTION_VOICE_INPUT_SETTINGS);
                }
            }
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            context.startActivity(intent);
            ok(cb, () -> obj("opened", true));
        } catch (Exception e) {
            try {
                Intent fallback = new Intent(Settings.ACTION_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                context.startActivity(fallback);
                ok(cb, () -> obj("opened", true));
            } catch (Exception e2) {
                cb.fail(FAILED, "无法打开语音引擎设置：" + e2.getMessage());
            }
        }
    }

    private void speechStop(Callback cb) {
        if (activeRecognizer == null || activeSpeechCb == null) {
            ok(cb, () -> obj("stopped", false));
            return;
        }
        try {
            activeRecognizer.stopListening();
        } catch (Exception ignored) {
        }
        // 部分引擎 stopListening 后不回调 onResults：若已有实时部分文本，1.2 秒后直接收口返回
        final String snapshotPartial = activeSpeechPartial;
        final String snapshotEngine = activeSpeechEnginePkg;
        if (!snapshotPartial.isEmpty()) {
            main.postDelayed(() -> {
                if (activeSpeechCb != null && !activeSpeechPartial.isEmpty()) {
                    finishActiveSpeechOk(activeSpeechPartial, snapshotEngine);
                }
            }, 1200L);
        }
        ok(cb, () -> obj("stopped", true));
    }

    private void speechCancel(Callback cb) {
        finishActiveSpeechFail(CANCELLED, "已取消语音输入");
        ok(cb, () -> obj("cancelled", true));
    }

    /**
     * 系统语音识别（彻底规避小米 com.xiaomi.mibrain.speech 弹窗报错 2）：
     * 1) 优先 Android 12+ 离线端侧识别（OnDeviceSpeechRecognizer，不依赖云端与小米授权）；
     * 2) 其次绑定非小米 RecognitionService（讯飞/Google/百度等，应用内静默听写无外部弹窗）；
     * 3) 其次绑定默认 RecognitionService（必带 EXTRA_CALLING_PACKAGE + 实时部分结果事件）；
     * 4) 仅当无任何 RecognitionService 时才回退 ACTION_RECOGNIZE_SPEECH（带 EXTRA_CALLING_PACKAGE），
     *    并对小米系统引擎拦截给出明确可操作原因，绝不误报「没有听到内容」。
     */
    private void listen(Callback cb) {
        if (!host.hasPermission(Manifest.permission.RECORD_AUDIO)) {
            cb.fail(PERMISSION, "需要麦克风权限才能语音输入");
            return;
        }
        if (activeSpeechCb != null) {
            finishActiveSpeechFail(CANCELLED, "已开启新的语音输入");
        }
        List<ResolveInfo> svcs = queryRecognitionServices();
        boolean onDevice = Build.VERSION.SDK_INT >= 31 && SpeechRecognizer.isOnDeviceRecognitionAvailable(context);
        ComponentName nonXiaomiComp = null;
        String nonXiaomiPkg = "";
        for (ResolveInfo ri : svcs) {
            if (ri.serviceInfo != null && !isXiaomiSpeechPkg(ri.serviceInfo.packageName)) {
                nonXiaomiComp = new ComponentName(ri.serviceInfo.packageName, ri.serviceInfo.name);
                nonXiaomiPkg = ri.serviceInfo.packageName;
                break;
            }
        }
        String defaultActPkg = resolveDefaultSpeechActivityPkg();
        boolean svcAvail = SpeechRecognizer.isRecognitionAvailable(context);

        if (onDevice) {
            startInAppSpeechRecognizer(cb, true, null, "on-device", nonXiaomiComp, nonXiaomiPkg, svcAvail, defaultActPkg);
            return;
        }
        if (nonXiaomiComp != null) {
            startInAppSpeechRecognizer(cb, false, nonXiaomiComp, nonXiaomiPkg, null, "", false, defaultActPkg);
            return;
        }
        if (svcAvail) {
            String pkg = !svcs.isEmpty() && svcs.get(0).serviceInfo != null ? svcs.get(0).serviceInfo.packageName : defaultActPkg;
            startInAppSpeechRecognizer(cb, false, null, pkg, null, "", false, defaultActPkg);
            return;
        }
        listenViaActivityIntent(cb, defaultActPkg);
    }

    private void startInAppSpeechRecognizer(
            Callback cb,
            boolean useOnDevice,
            ComponentName explicitComp,
            String engineLabel,
            ComponentName fallbackComp,
            String fallbackPkg,
            boolean fallbackDefaultSvc,
            String defaultActPkg) {
        SpeechRecognizer sr = null;
        try {
            if (useOnDevice && Build.VERSION.SDK_INT >= 31) {
                sr = SpeechRecognizer.createOnDeviceSpeechRecognizer(context);
            } else if (explicitComp != null) {
                sr = SpeechRecognizer.createSpeechRecognizer(context, explicitComp);
            } else {
                sr = SpeechRecognizer.createSpeechRecognizer(context);
            }
        } catch (Exception e) {
            sr = null;
        }
        if (sr == null) {
            if (fallbackComp != null) {
                startInAppSpeechRecognizer(cb, false, fallbackComp, fallbackPkg, null, "", false, defaultActPkg);
                return;
            }
            if (fallbackDefaultSvc) {
                startInAppSpeechRecognizer(cb, false, null, defaultActPkg, null, "", false, defaultActPkg);
                return;
            }
            listenViaActivityIntent(cb, defaultActPkg);
            return;
        }

        activeRecognizer = sr;
        activeSpeechCb = cb;
        activeSpeechPartial = "";
        activeSpeechEnginePkg = engineLabel == null ? "" : engineLabel;

        sr.setRecognitionListener(new RecognitionListener() {
            @Override public void onReadyForSpeech(Bundle params) {
                try { events.emit(Events.SPEECH_PARTIAL, obj("state", "listening", "text", "")); } catch (Exception ignored) {}
            }
            @Override public void onBeginningOfSpeech() {}
            @Override public void onRmsChanged(float rmsdB) {
                long now = SystemClock.elapsedRealtime();
                if (now - lastRmsEmitMs < 75) return;
                lastRmsEmitMs = now;
                float norm = Math.max(0f, Math.min(1f, (rmsdB + 2f) / 12f));
                host.dispatchVoiceLevel(norm, norm > 0.18f);
            }
            @Override public void onBufferReceived(byte[] buffer) {}
            @Override public void onEndOfSpeech() {
                try { events.emit(Events.SPEECH_PARTIAL, obj("state", "processing", "text", activeSpeechPartial)); } catch (Exception ignored) {}
            }
            @Override
            public void onPartialResults(Bundle partialResults) {
                ArrayList<String> list = partialResults != null
                        ? partialResults.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION) : null;
                if (list != null && !list.isEmpty()) {
                    String t = String.valueOf(list.get(0)).trim();
                    if (!t.isEmpty()) {
                        activeSpeechPartial = t;
                        try { events.emit(Events.SPEECH_PARTIAL, obj("state", "partial", "text", t)); } catch (Exception ignored) {}
                    }
                }
            }
            @Override
            public void onResults(Bundle results) {
                ArrayList<String> list = results != null
                        ? results.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION) : null;
                String text = list != null && !list.isEmpty() ? String.valueOf(list.get(0)).trim() : "";
                if (text.isEmpty()) text = activeSpeechPartial;
                if (text.isEmpty()) {
                    finishActiveSpeechFail(CANCELLED, "没有听清内容，请靠近麦克风再试一次");
                } else {
                    finishActiveSpeechOk(text, activeSpeechEnginePkg);
                }
            }
            @Override
            public void onError(int error) {
                if ((error == SpeechRecognizer.ERROR_NO_MATCH || error == SpeechRecognizer.ERROR_SPEECH_TIMEOUT)
                        && !activeSpeechPartial.isEmpty()) {
                    finishActiveSpeechOk(activeSpeechPartial, activeSpeechEnginePkg);
                    return;
                }
                if (useOnDevice) {
                    // 端侧离线模型未下载或不支持当前语言时，静默切到可用服务重试
                    Callback pending = activeSpeechCb;
                    activeSpeechCb = null;
                    releaseSpeechRecognizer();
                    if (pending != null) {
                        if (fallbackComp != null) {
                            startInAppSpeechRecognizer(pending, false, fallbackComp, fallbackPkg, null, "", false, defaultActPkg);
                            return;
                        }
                        if (fallbackDefaultSvc) {
                            startInAppSpeechRecognizer(pending, false, null, defaultActPkg, null, "", false, defaultActPkg);
                            return;
                        }
                        listenViaActivityIntent(pending, defaultActPkg);
                    }
                    return;
                }
                if (error == SpeechRecognizer.ERROR_NO_MATCH || error == SpeechRecognizer.ERROR_SPEECH_TIMEOUT) {
                    finishActiveSpeechFail(CANCELLED, "没有听清内容，请靠近麦克风再试一次");
                    return;
                }
                boolean xiaomi = isXiaomiSpeechPkg(activeSpeechEnginePkg) || isXiaomiSpeechPkg(defaultActPkg);
                if (xiaomi) {
                    finishActiveSpeechFail(
                            UNAVAILABLE,
                            "小米系统语音引擎（com.xiaomi.mibrain.speech）拒绝第三方调用（错误码 " + error + "：" + speechErrorLabel(error)
                                    + "）。这是小米系统引擎自身限制，并非本应用未授权；建议改用下方 STT 音频转写（走本应用自带录音，不经过小米引擎）或输入法自带语音键");
                    return;
                }
                finishActiveSpeechFail(
                        UNAVAILABLE,
                        "系统语音引擎报错（错误码 " + error + "：" + speechErrorLabel(error) + "）");
            }
            @Override public void onEvent(int eventType, Bundle params) {}
        });

        Intent i = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
        i.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
        i.putExtra(RecognizerIntent.EXTRA_CALLING_PACKAGE, context.getPackageName());
        i.putExtra(RecognizerIntent.EXTRA_LANGUAGE, Locale.getDefault().toLanguageTag());
        i.putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true);
        i.putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 3);
        try {
            sr.startListening(i);
            activeSpeechTimeout = () -> {
                if (activeSpeechCb != null) {
                    if (!activeSpeechPartial.isEmpty()) finishActiveSpeechOk(activeSpeechPartial, activeSpeechEnginePkg);
                    else finishActiveSpeechFail(CANCELLED, "语音听写超时，请重试");
                }
            };
            main.postDelayed(activeSpeechTimeout, 35_000L);
        } catch (Exception e) {
            finishActiveSpeechFail(UNAVAILABLE, "无法启动系统语音引擎：" + e.getMessage());
        }
    }

    private void listenViaActivityIntent(Callback cb, String defaultActPkg) {
        Intent i = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
        i.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
        i.putExtra(RecognizerIntent.EXTRA_CALLING_PACKAGE, context.getPackageName());
        i.putExtra(RecognizerIntent.EXTRA_LANGUAGE, Locale.getDefault().toLanguageTag());
        i.putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1);
        if (i.resolveActivity(context.getPackageManager()) == null) {
            cb.fail(UNAVAILABLE, "这台手机没有可用的系统语音识别服务");
            return;
        }
        final long t0 = SystemClock.elapsedRealtime();
        host.startForResult(i, (code, data) -> {
            ArrayList<String> heard = code == Activity.RESULT_OK && data != null
                    ? data.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS) : null;
            String text = heard == null || heard.isEmpty() ? "" : String.valueOf(heard.get(0)).trim();
            if (!text.isEmpty()) {
                ok(cb, () -> obj("text", text, "engine", defaultActPkg));
                return;
            }
            long elapsed = SystemClock.elapsedRealtime() - t0;
            if (isXiaomiSpeechPkg(defaultActPkg) && code != Activity.RESULT_OK) {
                cb.fail(UNAVAILABLE,
                        "小米系统语音引擎（com.xiaomi.mibrain.speech）未返回结果"
                                + (elapsed < 2500 ? "（触发了系统引擎授权/错误2拦截）" : "")
                                + "。这是小米系统引擎限制，并非 Polaris 未授权；请配置 STT 音频转写（走本应用自有录音）或直接用输入法语音键");
            } else {
                cb.fail(CANCELLED, "没有听到内容，或者你取消了");
            }
        });
    }

    /** 原生录音开始（AudioRecord 采 16kHz 16-bit Mono PCM，实时推送声波并支持录音中 WAV 快照预览，零系统语音引擎依赖）。 */
    @SuppressWarnings("MissingPermission")
    private void audioRecordStart(Callback cb) {
        if (!host.hasPermission(Manifest.permission.RECORD_AUDIO)) {
            cb.fail(PERMISSION, "需要麦克风权限才能录音");
            return;
        }
        releaseRecorder(true);
        int minBuf = AudioRecord.getMinBufferSize(REC_SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
        int bufBytes = Math.max(minBuf * 2, 4096);
        int[] sources = new int[]{MediaRecorder.AudioSource.MIC, MediaRecorder.AudioSource.VOICE_RECOGNITION};
        Exception lastErr = null;
        for (int src : sources) {
            AudioRecord rec = null;
            try {
                rec = new AudioRecord(src, REC_SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, bufBytes);
                if (rec.getState() != AudioRecord.STATE_INITIALIZED) {
                    rec.release();
                    continue;
                }
                rec.startRecording();
                ByteArrayOutputStream pcmOut = new ByteArrayOutputStream(REC_SAMPLE_RATE * 2 * 10);
                synchronized (pcmLock) {
                    activeAudioRecord = rec;
                    activePcmBuf = pcmOut;
                    activeRecordStartMs = SystemClock.elapsedRealtime();
                    activeLastSpokeMs = 0;
                    activeLastSpokeBytes = 0;
                    activeNoiseFloor = 0.0025;
                    pcmRecording = true;
                }
                final AudioRecord workerRec = rec;
                Thread t = new Thread(() -> {
                    short[] frame = new short[1024];
                    byte[] raw = new byte[frame.length * 2];
                    long lastEmit = 0;
                    long calibStart = SystemClock.elapsedRealtime();
                    double noiseAcc = 0;
                    int noiseCnt = 0;
                    while (pcmRecording) {
                        int n;
                        try {
                            n = workerRec.read(frame, 0, frame.length);
                        } catch (Exception e) {
                            break;
                        }
                        if (n <= 0) continue;
                        double sumSq = 0;
                        for (int i = 0; i < n; i++) {
                            short s = frame[i];
                            sumSq += (double) s * s;
                            raw[i * 2] = (byte) (s & 0xff);
                            raw[i * 2 + 1] = (byte) ((s >>> 8) & 0xff);
                        }
                        double rms = Math.sqrt(sumSq / n) / 32768.0;
                        long now = SystemClock.elapsedRealtime();
                        // 前 200ms 采样环境底噪，之后缓慢自适应低能量底噪
                        if (now - calibStart <= 200) {
                            noiseAcc += rms;
                            noiseCnt++;
                            if (noiseCnt > 0) activeNoiseFloor = Math.max(0.0015, Math.min(0.015, noiseAcc / noiseCnt));
                        } else if (rms < activeNoiseFloor * 1.6) {
                            activeNoiseFloor = activeNoiseFloor * 0.94 + rms * 0.06;
                        }
                        double speechThresh = Math.max(0.004, activeNoiseFloor * 2.4);
                        boolean speaking = rms > speechThresh;
                        float level = (float) Math.min(1.0, Math.pow(rms * 11.0, 0.62));
                        int curSize;
                        synchronized (pcmLock) {
                            if (activePcmBuf != pcmOut) break;
                            if (pcmOut.size() + n * 2 > REC_MAX_PCM_BYTES) {
                                pcmRecording = false;
                                break;
                            }
                            pcmOut.write(raw, 0, n * 2);
                            curSize = pcmOut.size();
                        }
                        if (speaking) {
                            activeLastSpokeMs = now;
                            activeLastSpokeBytes = curSize;
                        }
                        if (now - lastEmit >= 75) {
                            lastEmit = now;
                            host.dispatchVoiceLevel(level, speaking);
                        }
                    }
                }, "polaris-voice-pcm");
                activeRecordThread = t;
                t.start();
                ok(cb, () -> obj("recording", true));
                return;
            } catch (Exception e) {
                lastErr = e;
                if (rec != null) {
                    try { rec.release(); } catch (Exception ignored) {}
                }
            }
        }
        releaseRecorder(true);
        cb.fail(FAILED, "无法启动录音：" + (lastErr != null ? lastErr.getMessage() : "未知错误"));
    }

    /** 录音中途无损读取 [fromBytes .. total] 区间 PCM 封装 WAV 快照，供前端增量滑窗实时转写。 */
    private void audioRecordSnapshot(JSONObject args, Callback cb) {
        int reqFrom = args != null ? Math.max(0, args.optInt("fromBytes", 0)) : 0;
        reqFrom = reqFrom - (reqFrom % 2);
        byte[] allPcm;
        long lastSpoke;
        int lastSpokeBytes;
        synchronized (pcmLock) {
            if (!pcmRecording || activePcmBuf == null) {
                ok(cb, () -> obj("base64", "", "pcmBytes", 0, "totalPcmBytes", 0, "fromBytes", 0, "slicePcmBytes", 0));
                return;
            }
            allPcm = activePcmBuf.toByteArray();
            lastSpoke = activeLastSpokeMs;
            lastSpokeBytes = activeLastSpokeBytes;
        }
        int total = allPcm.length;
        int start = Math.min(reqFrom, total);
        int sliceLen = total - start;
        final long silenceRunMs = lastSpoke > 0 ? Math.max(0, SystemClock.elapsedRealtime() - lastSpoke) : 0L;
        final boolean hasSpeech = lastSpokeBytes > start;
        if (sliceLen < 4800) {
            final int finalStart = start;
            final int finalSlice = sliceLen;
            ok(cb, () -> obj(
                    "base64", "",
                    "pcmBytes", total,
                    "totalPcmBytes", total,
                    "fromBytes", finalStart,
                    "slicePcmBytes", finalSlice,
                    "silenceRunMs", silenceRunMs,
                    "hasSpeech", hasSpeech));
            return;
        }
        byte[] slice = start == 0 ? allPcm : Arrays.copyOfRange(allPcm, start, total);
        byte[] wav = wrapPcm16Wav(slice, REC_SAMPLE_RATE, 1);
        final String b64 = Base64.encodeToString(wav, Base64.NO_WRAP);
        final int finalStart = start;
        final int finalSlice = sliceLen;
        ok(cb, () -> obj(
                "base64", b64,
                "mime", "audio/wav",
                "filename", "voice.wav",
                "pcmBytes", total,
                "totalPcmBytes", total,
                "fromBytes", finalStart,
                "slicePcmBytes", finalSlice,
                "silenceRunMs", silenceRunMs,
                "lastSpeechMsAgo", silenceRunMs,
                "hasSpeech", hasSpeech));
    }

    /** 停止原生录音并返回 [fromBytes .. end] 区间或完整 WAV 的 Base64 字节。 */
    private void audioRecordStop(JSONObject args, Callback cb) {
        int reqFrom = args != null ? Math.max(0, args.optInt("fromBytes", 0)) : 0;
        reqFrom = reqFrom - (reqFrom % 2);
        AudioRecord rec;
        Thread th;
        ByteArrayOutputStream buf;
        long durMs;
        long lastSpoke;
        int lastSpokeBytes;
        synchronized (pcmLock) {
            rec = activeAudioRecord;
            th = activeRecordThread;
            buf = activePcmBuf;
            durMs = activeRecordStartMs > 0 ? Math.max(0, SystemClock.elapsedRealtime() - activeRecordStartMs) : 0;
            lastSpoke = activeLastSpokeMs;
            lastSpokeBytes = activeLastSpokeBytes;
            pcmRecording = false;
            activeAudioRecord = null;
            activeRecordThread = null;
            activePcmBuf = null;
            activeRecordStartMs = 0;
            activeLastSpokeMs = 0;
            activeLastSpokeBytes = 0;
        }
        if (rec == null || buf == null) {
            cb.fail(BAD_REQUEST, "当前没有正在进行的录音");
            return;
        }
        final int fromOffset = reqFrom;
        io.execute(() -> {
            try {
                try { rec.stop(); } catch (Exception ignored) {}
                if (th != null) {
                    try { th.join(450); } catch (InterruptedException ignored) {}
                }
                try { rec.release(); } catch (Exception ignored) {}
                byte[] allPcm = buf.toByteArray();
                if (allPcm.length < 4800) {
                    cb.fail(CANCELLED, "说话时间太短，请按住或稍多说几个字再结束");
                    return;
                }
                int start = Math.min(fromOffset, allPcm.length);
                byte[] slice = start == 0 ? allPcm : Arrays.copyOfRange(allPcm, start, allPcm.length);
                byte[] wav = wrapPcm16Wav(slice, REC_SAMPLE_RATE, 1);
                final String b64 = Base64.encodeToString(wav, Base64.NO_WRAP);
                final long silenceRunMs = lastSpoke > 0 ? Math.max(0, SystemClock.elapsedRealtime() - lastSpoke) : 0L;
                final boolean hasSpeech = lastSpokeBytes > start;
                ok(cb, () -> obj(
                        "base64", b64,
                        "mime", "audio/wav",
                        "filename", "voice.wav",
                        "durationMs", durMs,
                        "pcmBytes", allPcm.length,
                        "totalPcmBytes", allPcm.length,
                        "fromBytes", start,
                        "slicePcmBytes", slice.length,
                        "silenceRunMs", silenceRunMs,
                        "hasSpeech", hasSpeech));
            } catch (Exception e) {
                cb.fail(FAILED, "读取录音失败：" + e.getMessage());
            }
        });
    }

    private void audioRecordCancel(Callback cb) {
        releaseRecorder(true);
        ok(cb, () -> obj("cancelled", true));
    }

    private void releaseRecorder(boolean clear) {
        AudioRecord rec;
        Thread th;
        synchronized (pcmLock) {
            pcmRecording = false;
            rec = activeAudioRecord;
            th = activeRecordThread;
            activeAudioRecord = null;
            activeRecordThread = null;
            if (clear) activePcmBuf = null;
            activeRecordStartMs = 0;
            activeLastSpokeMs = 0;
        }
        if (rec != null) {
            try { rec.stop(); } catch (Exception ignored) {}
            if (th != null && Thread.currentThread() != th) {
                try { th.join(250); } catch (InterruptedException ignored) {}
            }
            try { rec.release(); } catch (Exception ignored) {}
        }
    }

    private static byte[] wrapPcm16Wav(byte[] pcm, int sampleRate, int channels) {
        int dataLen = pcm.length;
        int byteRate = sampleRate * channels * 2;
        int blockAlign = channels * 2;
        byte[] out = new byte[44 + dataLen];
        out[0] = 'R'; out[1] = 'I'; out[2] = 'F'; out[3] = 'F';
        putLe32(out, 4, 36 + dataLen);
        out[8] = 'W'; out[9] = 'A'; out[10] = 'V'; out[11] = 'E';
        out[12] = 'f'; out[13] = 'm'; out[14] = 't'; out[15] = ' ';
        putLe32(out, 16, 16);
        putLe16(out, 20, 1);
        putLe16(out, 22, channels);
        putLe32(out, 24, sampleRate);
        putLe32(out, 28, byteRate);
        putLe16(out, 32, blockAlign);
        putLe16(out, 34, 16);
        out[36] = 'd'; out[37] = 'a'; out[38] = 't'; out[39] = 'a';
        putLe32(out, 40, dataLen);
        System.arraycopy(pcm, 0, out, 44, dataLen);
        return out;
    }

    private static void putLe16(byte[] b, int off, int v) {
        b[off] = (byte) (v & 0xff);
        b[off + 1] = (byte) ((v >>> 8) & 0xff);
    }

    private static void putLe32(byte[] b, int off, int v) {
        b[off] = (byte) (v & 0xff);
        b[off + 1] = (byte) ((v >>> 8) & 0xff);
        b[off + 2] = (byte) ((v >>> 16) & 0xff);
        b[off + 3] = (byte) ((v >>> 24) & 0xff);
    }

    // ------------------------------------------------------------ 权限

    private void requestPermission(JSONObject args, Callback cb) {
        String which = args.optString("permission", "");
        String[] perms;
        switch (which) {
            case "notifications":
                if (Build.VERSION.SDK_INT < 33) {
                    // 旧系统没有运行期通知权限：只看通知总开关
                    NotificationManager nm = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
                    ok(cb, () -> obj("granted", nm == null || nm.areNotificationsEnabled()));
                    return;
                }
                perms = new String[]{Manifest.permission.POST_NOTIFICATIONS};
                break;
            case "location":
                perms = new String[]{Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION};
                break;
            case "microphone":
                perms = new String[]{Manifest.permission.RECORD_AUDIO};
                break;
            default:
                cb.fail(BAD_REQUEST, "不认识这种权限：" + which);
                return;
        }
        boolean all = true;
        for (String p : perms) all &= host.hasPermission(p);
        if (all) {
            ok(cb, () -> obj("granted", true));
            return;
        }
        host.askPermissions(perms, granted -> {
            // 「大概位置」也算拿到了定位权限，所以逐个看而不是只看「是否全部」
            boolean any = false;
            for (String p : perms) any |= host.hasPermission(p);
            final boolean yes = granted || any;
            ok(cb, () -> obj("granted", yes));
        });
    }

    // ------------------------------------------------------------ 拍照与导出

    private void takePhoto(Callback cb) {
        Intent i = new Intent(MediaStore.ACTION_IMAGE_CAPTURE);
        if (i.resolveActivity(context.getPackageManager()) == null) {
            cb.fail(UNAVAILABLE, "这台手机没有可用的相机应用");
            return;
        }
        File dir = new File(context.getCacheDir(), "camera");
        if (!dir.isDirectory() && !dir.mkdirs()) {
            cb.fail(FAILED, "创建不了照片目录");
            return;
        }
        File[] old = dir.listFiles();
        if (old != null) {
            for (File f : old) {
                // 上一张早已读进页面，这里的临时文件可以清了
                if (!f.delete()) Log.w("PolarisCamera", "删不掉旧照片：" + f);
            }
        }
        final File photo = new File(dir, "photo-" + System.currentTimeMillis() + ".jpg");
        Uri out = new Uri.Builder()
                .scheme("content")
                .authority(CameraFileProvider.AUTHORITY)
                .appendPath("camera")
                .appendPath(photo.getName())
                .build();
        i.putExtra(MediaStore.EXTRA_OUTPUT, out);
        i.addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_READ_URI_PERMISSION);
        host.startForResult(i, (code, data) -> {
            if (code != Activity.RESULT_OK) {
                photo.delete();
                cb.fail(CANCELLED, "没有拍照");
                return;
            }
            if (!photo.isFile() || photo.length() == 0) {
                photo.delete();
                cb.fail(FAILED, "相机没有返回照片");
                return;
            }
            ok(cb, () -> files.register(photo, photo.getName(), "image/jpeg"));
        });
    }

    private void saveDocument(JSONObject args, Callback cb) {
        String name = args.optString("name", "").trim();
        String text = args.isNull("text") ? "" : args.optString("text", "");
        String base64 = args.isNull("base64") ? "" : args.optString("base64", "").trim();
        String mime = args.optString("mime", "application/json");
        if (mime.isEmpty()) mime = "application/octet-stream";
        Intent i = new Intent(Intent.ACTION_CREATE_DOCUMENT);
        i.addCategory(Intent.CATEGORY_OPENABLE);
        i.setType(mime);
        i.putExtra(Intent.EXTRA_TITLE, name.isEmpty() ? "polaris-phone.json" : name);
        host.startForResult(i, (code, data) -> {
            Uri uri = code == Activity.RESULT_OK && data != null ? data.getData() : null;
            if (uri == null) {
                cb.fail(CANCELLED, "已取消导出");
                return;
            }
            // 这个回调在主线程上：写文件交给后台线程（对方可能是个云盘，慢得很）
            io.execute(
                    () -> {
                        try (OutputStream os = context.getContentResolver().openOutputStream(uri)) {
                            if (os == null) throw new IOException("打不开所选的位置");
                            byte[] rawBytes = !base64.isEmpty()
                                    ? android.util.Base64.decode(base64, android.util.Base64.DEFAULT)
                                    : text.getBytes(StandardCharsets.UTF_8);
                            os.write(rawBytes);
                            final int bytes = rawBytes.length;
                            ok(cb, () -> obj("bytes", bytes, "chars", text.length()));
                        } catch (Exception e) {
                            cb.fail(FAILED, "写入失败：" + e.getMessage());
                        }
                    });
        });
    }

    /** 通过系统单文件选择器读取任意手机本机文件（无需预先授权整文件夹，支持文本与 base64 二进制，上限 8MB）。 */
    private void pickAndReadFile(JSONObject args, Callback cb) {
        boolean asBinary = args.optBoolean("binary", false);
        int reqMax = args.optInt("maxBytes", asBinary ? (8 * 1024 * 1024) : (2 * 1024 * 1024));
        final int maxBytes = Math.max(4096, Math.min(8 * 1024 * 1024, reqMax));
        Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        i.addCategory(Intent.CATEGORY_OPENABLE);
        String singleMime = "*/*";
        JSONArray acceptArr = args.optJSONArray("accept");
        if (acceptArr != null && acceptArr.length() > 0) {
            java.util.ArrayList<String> mimes = new java.util.ArrayList<>();
            for (int idx = 0; idx < acceptArr.length(); idx++) {
                String m = acceptArr.optString(idx, "").trim();
                if (!m.isEmpty()) mimes.add(m);
            }
            if (mimes.size() == 1) {
                singleMime = mimes.get(0);
            } else if (mimes.size() > 1) {
                i.putExtra(Intent.EXTRA_MIME_TYPES, mimes.toArray(new String[0]));
            }
        } else {
            String acceptStr = args.optString("accept", "").trim();
            if (!acceptStr.isEmpty() && acceptStr.contains("/")) {
                singleMime = acceptStr;
            }
        }
        i.setType(singleMime);
        host.startForResult(i, (code, data) -> {
            Uri uri = code == Activity.RESULT_OK && data != null ? data.getData() : null;
            if (uri == null) {
                cb.fail(CANCELLED, "已取消选择文件");
                return;
            }
            io.execute(() -> {
                try {
                    String displayName = "file";
                    long reportedSize = -1;
                    try (Cursor c = context.getContentResolver().query(
                            uri,
                            new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE},
                            null,
                            null,
                            null)) {
                        if (c != null && c.moveToFirst()) {
                            int nameIdx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                            if (nameIdx >= 0 && !c.isNull(nameIdx)) displayName = c.getString(nameIdx);
                            int sizeIdx = c.getColumnIndex(OpenableColumns.SIZE);
                            if (sizeIdx >= 0 && !c.isNull(sizeIdx)) reportedSize = c.getLong(sizeIdx);
                        }
                    } catch (Exception ignored) {
                    }
                    String mime = context.getContentResolver().getType(uri);
                    if (mime == null || mime.isEmpty()) mime = "application/octet-stream";

                    ByteArrayOutputStream bos = new ByteArrayOutputStream();
                    boolean truncated = false;
                    try (InputStream in = context.getContentResolver().openInputStream(uri)) {
                        if (in == null) throw new IOException("无法打开所选文件");
                        byte[] buf = new byte[8192];
                        int n, total = 0;
                        while ((n = in.read(buf)) > 0) {
                            int remaining = maxBytes - total;
                            if (remaining <= 0) {
                                truncated = true;
                                break;
                            }
                            int take = Math.min(n, remaining);
                            bos.write(buf, 0, take);
                            total += take;
                            if (take < n) {
                                truncated = true;
                                break;
                            }
                        }
                    }
                    if (asBinary && truncated) {
                        cb.fail(FAILED, "所选文件超过 " + (maxBytes / 1024 / 1024) + "MB 读取上限：" + displayName);
                        return;
                    }
                    byte[] raw = bos.toByteArray();
                    final String fName = displayName;
                    final String fMime = mime;
                    final long fSize = reportedSize >= 0 ? reportedSize : raw.length;
                    final boolean fTrunc = truncated;
                    final boolean looksText = !asBinary && (fMime.startsWith("text/")
                            || fMime.contains("json")
                            || fMime.contains("xml")
                            || fMime.contains("csv")
                            || fMime.contains("javascript")
                            || fName.toLowerCase(Locale.ROOT).matches(".*\\.(txt|md|csv|tsv|json|xml|html|css|js|ts|log|yaml|yml|ini)$"));
                    JSONObject out = new JSONObject()
                            .put("name", fName)
                            .put("mime", fMime)
                            .put("size", fSize)
                            .put("bytes", raw.length)
                            .put("truncated", fTrunc);
                    if (looksText) {
                        out.put("text", new String(raw, StandardCharsets.UTF_8));
                    } else {
                        out.put("base64", Base64.encodeToString(raw, Base64.NO_WRAP));
                    }
                    cb.ok(out);
                } catch (Exception e) {
                    cb.fail(FAILED, "读取文件失败：" + e.getMessage());
                }
            });
        });
    }

    // ------------------------------------------------------------ 同源外部插件资产托管

    private File pluginsRootDir() throws IOException {
        File root = new File(context.getFilesDir(), "plugins");
        if (!root.exists() && !root.mkdirs()) throw new IOException("无法创建插件存储目录");
        return root.getCanonicalFile();
    }

    /** 写入一个或多个静态文件到 files/plugins/<id>/，供 LocalServer /~plugins/<id>/<file> 同源托管。 */
    private void pluginSave(JSONObject args, Callback cb) {
        String id = args.optString("id", "").trim();
        if (!PLUGIN_ID_RE.matcher(id).matches()) {
            cb.fail(BAD_REQUEST, "非法插件 id（需 2-32 位小写字母/数字/-/_）");
            return;
        }
        JSONObject fileMap = args.optJSONObject("files");
        if (fileMap == null || fileMap.length() == 0) {
            cb.fail(BAD_REQUEST, "files 不能为空");
            return;
        }
        try {
            File root = pluginsRootDir();
            File dir = new File(root, id).getCanonicalFile();
            if (!dir.getPath().startsWith(root.getPath() + File.separator)) {
                cb.fail(BAD_REQUEST, "非法插件目录");
                return;
            }
            if (!dir.exists() && !dir.mkdirs()) throw new IOException("无法创建插件子目录");
            JSONArray saved = new JSONArray();
            java.util.Iterator<String> keys = fileMap.keys();
            while (keys.hasNext()) {
                String rel = keys.next().trim();
                if (rel.isEmpty() || rel.contains("..") || rel.contains("\\") || rel.startsWith("/")) {
                    cb.fail(BAD_REQUEST, "非法文件名：" + rel);
                    return;
                }
                File target = new File(dir, rel).getCanonicalFile();
                if (!target.getPath().startsWith(dir.getPath() + File.separator)) {
                    cb.fail(BAD_REQUEST, "文件路径越界：" + rel);
                    return;
                }
                File parent = target.getParentFile();
                if (parent != null && !parent.exists() && !parent.mkdirs()) {
                    throw new IOException("无法创建子目录：" + rel);
                }
                String content = fileMap.optString(rel, "");
                byte[] bytes = content.getBytes(StandardCharsets.UTF_8);
                if (bytes.length > MAX_PLUGIN_FILE_BYTES) {
                    cb.fail(BAD_REQUEST, "文件过大（超过 2MB 上限）：" + rel);
                    return;
                }
                try (FileOutputStream fos = new FileOutputStream(target)) {
                    fos.write(bytes);
                }
                saved.put(rel);
            }
            final String baseUrl = "/~plugins/" + id + "/";
            ok(cb, () -> obj("id", id, "baseUrl", baseUrl, "files", saved));
        } catch (Exception e) {
            cb.fail(FAILED, "保存插件资源失败：" + e.getMessage());
        }
    }

    /** 删除插件的本地静态托管目录 files/plugins/<id>/。 */
    private void pluginRemove(JSONObject args, Callback cb) {
        String id = args.optString("id", "").trim();
        if (!PLUGIN_ID_RE.matcher(id).matches()) {
            cb.fail(BAD_REQUEST, "非法插件 id");
            return;
        }
        try {
            File root = pluginsRootDir();
            File dir = new File(root, id).getCanonicalFile();
            if (!dir.getPath().startsWith(root.getPath() + File.separator)) {
                cb.fail(BAD_REQUEST, "非法插件目录");
                return;
            }
            boolean removed = dir.exists() && deleteRecursive(dir);
            ok(cb, () -> obj("id", id, "removed", removed));
        } catch (Exception e) {
            cb.fail(FAILED, "删除插件资源失败：" + e.getMessage());
        }
    }

    /** 列出已托管静态资产的插件目录及文件清单。 */
    private void pluginList(Callback cb) {
        try {
            File root = pluginsRootDir();
            File[] dirs = root.listFiles();
            JSONArray out = new JSONArray();
            if (dirs != null) {
                for (File d : dirs) {
                    if (!d.isDirectory() || !PLUGIN_ID_RE.matcher(d.getName()).matches()) continue;
                    JSONArray fnames = new JSONArray();
                    collectRelativeFiles(d, "", fnames);
                    out.put(obj("id", d.getName(), "baseUrl", "/~plugins/" + d.getName() + "/", "files", fnames));
                }
            }
            ok(cb, () -> obj("plugins", out));
        } catch (Exception e) {
            cb.fail(FAILED, "读取插件目录失败：" + e.getMessage());
        }
    }

    private static void collectRelativeFiles(File dir, String prefix, JSONArray out) {
        File[] children = dir.listFiles();
        if (children == null) return;
        for (File c : children) {
            String rel = prefix.isEmpty() ? c.getName() : prefix + "/" + c.getName();
            if (c.isDirectory()) collectRelativeFiles(c, rel, out);
            else out.put(rel);
        }
    }

    private static boolean deleteRecursive(File f) {
        if (f.isDirectory()) {
            File[] children = f.listFiles();
            if (children != null) {
                for (File c : children) deleteRecursive(c);
            }
        }
        return f.delete();
    }

    // ------------------------------------------------------------ 本机自动快照备份与桌宠资产镜像

    private File backupsRootDir() throws IOException {
        File dir = new File(context.getFilesDir(), "backups");
        if (!dir.exists() && !dir.mkdirs()) {
            throw new IOException("无法创建备份目录");
        }
        return dir.getCanonicalFile();
    }

    private File backupAssetsRootDir() throws IOException {
        File dir = new File(backupsRootDir(), "pet-assets");
        if (!dir.exists() && !dir.mkdirs()) {
            throw new IOException("无法创建桌宠资产备份目录");
        }
        return dir.getCanonicalFile();
    }

    private static void atomicWriteBytes(File target, byte[] bytes) throws IOException {
        File parent = target.getParentFile();
        if (parent != null && !parent.exists() && !parent.mkdirs()) {
            throw new IOException("无法创建目标目录");
        }
        File tmp = new File(parent, target.getName() + ".tmp");
        try (FileOutputStream fos = new FileOutputStream(tmp)) {
            fos.write(bytes);
            fos.flush();
            try {
                fos.getFD().sync();
            } catch (Exception ignored) {
            }
        }
        if (target.exists() && !target.delete()) {
            // 某些文件系统不允许覆盖 rename，先删失败时仍尝试 renameTo
        }
        if (!tmp.renameTo(target)) {
            // 回退直接覆盖并清理临时文件
            try (FileOutputStream fos = new FileOutputStream(target)) {
                fos.write(bytes);
                fos.flush();
            } finally {
                //noinspection ResultOfMethodCallIgnored
                tmp.delete();
            }
        }
    }

    private static byte[] readFileBytes(File f, int maxBytes) throws IOException {
        if (!f.exists() || !f.isFile()) return null;
        if (f.length() > maxBytes) throw new IOException("文件超过大小上限");
        ByteArrayOutputStream bos = new ByteArrayOutputStream((int) Math.max(256, Math.min(f.length(), 1024 * 1024)));
        byte[] buf = new byte[16 * 1024];
        try (FileInputStream fis = new FileInputStream(f)) {
            int n;
            while ((n = fis.read(buf)) > 0) {
                bos.write(buf, 0, n);
                if (bos.size() > maxBytes) throw new IOException("文件超过大小上限");
            }
        }
        return bos.toByteArray();
    }

    private JSONArray loadBackupIndexLocked(File root) {
        File idxFile = new File(root, "index.json");
        try {
            byte[] raw = readFileBytes(idxFile, 2 * 1024 * 1024);
            if (raw == null || raw.length == 0) return new JSONArray();
            return new JSONArray(new String(raw, StandardCharsets.UTF_8));
        } catch (Exception e) {
            return new JSONArray();
        }
    }

    private void saveBackupIndexLocked(File root, JSONArray arr) throws IOException {
        File idxFile = new File(root, "index.json");
        atomicWriteBytes(idxFile, arr.toString().getBytes(StandardCharsets.UTF_8));
    }

    /** 原子保存一份核心数据快照到 filesDir/backups/ 并自动滚动保留最近 5 份。 */
    private void backupSave(JSONObject args, Callback cb) {
        String text = args.optString("json", "");
        if (text.isEmpty()) {
            cb.fail(BAD_REQUEST, "缺少备份内容 json");
            return;
        }
        byte[] bytes = text.getBytes(StandardCharsets.UTF_8);
        if (bytes.length > MAX_BACKUP_BYTES) {
            cb.fail(BAD_REQUEST, "单份备份超过上限（48MB）");
            return;
        }
        long now = System.currentTimeMillis();
        String id = "core_" + now;
        int sessionsCount = Math.max(0, args.optInt("sessionsCount", 0));
        int petCustomCount = Math.max(0, args.optInt("petCustomCount", 0));
        int memoryCount = Math.max(0, args.optInt("memoryCount", 0));
        String reason = args.optString("reason", "auto");
        if (reason.length() > 64) reason = reason.substring(0, 64);

        synchronized (BACKUP_LOCK) {
            try {
                File root = backupsRootDir();
                File target = new File(root, id + ".json");
                atomicWriteBytes(target, bytes);

                JSONObject entry = obj(
                        "id", id,
                        "at", now,
                        "bytes", bytes.length,
                        "sessionsCount", sessionsCount,
                        "petCustomCount", petCustomCount,
                        "memoryCount", memoryCount,
                        "reason", reason
                );
                JSONArray prev = loadBackupIndexLocked(root);
                JSONArray next = new JSONArray();
                next.put(entry);
                int kept = 1;
                for (int i = 0; i < prev.length(); i++) {
                    JSONObject item = prev.optJSONObject(i);
                    if (item == null) continue;
                    String oldId = item.optString("id", "");
                    if (!BACKUP_ID_RE.matcher(oldId).matches() || oldId.equals(id)) continue;
                    File oldFile = new File(root, oldId + ".json");
                    if (!oldFile.exists()) continue;
                    if (kept < MAX_BACKUP_KEEP) {
                        next.put(item);
                        kept++;
                    } else {
                        //noinspection ResultOfMethodCallIgnored
                        oldFile.delete();
                    }
                }
                saveBackupIndexLocked(root, next);
                ok(cb, () -> obj("entry", entry, "count", next.length()));
            } catch (Exception e) {
                cb.fail(FAILED, "保存本机备份失败：" + e.getMessage());
            }
        }
    }

    /** 列出 filesDir/backups/ 中仍有效的核心快照（按最新在前）。 */
    private void backupList(Callback cb) {
        synchronized (BACKUP_LOCK) {
            try {
                File root = backupsRootDir();
                JSONArray prev = loadBackupIndexLocked(root);
                JSONArray valid = new JSONArray();
                for (int i = 0; i < prev.length(); i++) {
                    JSONObject item = prev.optJSONObject(i);
                    if (item == null) continue;
                    String id = item.optString("id", "");
                    if (!BACKUP_ID_RE.matcher(id).matches()) continue;
                    File f = new File(root, id + ".json");
                    if (!f.exists() || !f.isFile()) continue;
                    valid.put(item);
                }
                ok(cb, () -> obj("backups", valid));
            } catch (Exception e) {
                cb.fail(FAILED, "读取本机备份列表失败：" + e.getMessage());
            }
        }
    }

    /** 读取指定（或最新）快照的 JSON 原文。 */
    private void backupRead(JSONObject args, Callback cb) {
        String wantedId = args.optString("id", "").trim();
        synchronized (BACKUP_LOCK) {
            try {
                File root = backupsRootDir();
                String targetId = wantedId;
                if (targetId.isEmpty()) {
                    JSONArray list = loadBackupIndexLocked(root);
                    for (int i = 0; i < list.length(); i++) {
                        JSONObject item = list.optJSONObject(i);
                        if (item == null) continue;
                        String cid = item.optString("id", "");
                        if (BACKUP_ID_RE.matcher(cid).matches() && new File(root, cid + ".json").isFile()) {
                            targetId = cid;
                            break;
                        }
                    }
                }
                if (!BACKUP_ID_RE.matcher(targetId).matches()) {
                    cb.fail(UNAVAILABLE, "未找到可用的本机快照");
                    return;
                }
                File f = new File(root, targetId + ".json").getCanonicalFile();
                if (!f.getPath().startsWith(root.getPath() + File.separator) || !f.isFile()) {
                    cb.fail(UNAVAILABLE, "指定的本机快照不存在");
                    return;
                }
                byte[] bytes = readFileBytes(f, MAX_BACKUP_BYTES);
                if (bytes == null) {
                    cb.fail(UNAVAILABLE, "指定的本机快照不存在");
                    return;
                }
                final String finalId = targetId;
                final String content = new String(bytes, StandardCharsets.UTF_8);
                ok(cb, () -> obj("id", finalId, "json", content, "bytes", bytes.length));
            } catch (Exception e) {
                cb.fail(FAILED, "读取本机快照失败：" + e.getMessage());
            }
        }
    }

    /** 删除指定本机快照。 */
    private void backupDelete(JSONObject args, Callback cb) {
        String id = args.optString("id", "").trim();
        if (!BACKUP_ID_RE.matcher(id).matches()) {
            cb.fail(BAD_REQUEST, "无效快照 id");
            return;
        }
        synchronized (BACKUP_LOCK) {
            try {
                File root = backupsRootDir();
                File f = new File(root, id + ".json").getCanonicalFile();
                boolean removed = f.getPath().startsWith(root.getPath() + File.separator) && f.exists() && f.delete();
                JSONArray prev = loadBackupIndexLocked(root);
                JSONArray next = new JSONArray();
                for (int i = 0; i < prev.length(); i++) {
                    JSONObject item = prev.optJSONObject(i);
                    if (item != null && !id.equals(item.optString("id", ""))) next.put(item);
                }
                saveBackupIndexLocked(root, next);
                ok(cb, () -> obj("id", id, "removed", removed));
            } catch (Exception e) {
                cb.fail(FAILED, "删除本机快照失败：" + e.getMessage());
            }
        }
    }

    private File resolveBackupAssetFile(String rel) throws IOException {
        if (rel == null || rel.isEmpty() || rel.contains("..") || rel.contains("\\") || rel.startsWith("/") || rel.contains("\0")) {
            throw new IOException("非法资产相对路径");
        }
        File root = backupAssetsRootDir();
        File target = new File(root, rel).getCanonicalFile();
        if (!target.getPath().startsWith(root.getPath() + File.separator)) {
            throw new IOException("非法资产越界路径");
        }
        return target;
    }

    /** 增量镜像单个桌宠二进制资产（base64）到 filesDir/backups/pet-assets/<rel>。 */
    private void backupAssetPut(JSONObject args, Callback cb) {
        String rel = args.optString("rel", "").trim();
        String base64 = args.optString("data", "");
        String mime = args.optString("mime", "image/png");
        if (rel.isEmpty() || base64.isEmpty()) {
            cb.fail(BAD_REQUEST, "缺少 rel 或 data");
            return;
        }
        synchronized (BACKUP_LOCK) {
            try {
                byte[] decoded = Base64.decode(base64, Base64.DEFAULT);
                if (decoded.length > MAX_BACKUP_ASSET_BYTES) {
                    cb.fail(BAD_REQUEST, "单个资产超过 15MB 上限");
                    return;
                }
                File target = resolveBackupAssetFile(rel);
                atomicWriteBytes(target, decoded);
                File metaFile = resolveBackupAssetFile(rel + ".meta.json");
                atomicWriteBytes(metaFile, obj("mime", mime, "bytes", decoded.length, "at", System.currentTimeMillis()).toString().getBytes(StandardCharsets.UTF_8));
                ok(cb, () -> obj("rel", rel, "bytes", decoded.length));
            } catch (Exception e) {
                cb.fail(FAILED, "镜像桌宠资产失败：" + e.getMessage());
            }
        }
    }

    /** 列出原生目录中已镜像的全部桌宠资产相对路径。 */
    private void backupAssetList(Callback cb) {
        synchronized (BACKUP_LOCK) {
            try {
                File root = backupAssetsRootDir();
                JSONArray all = new JSONArray();
                collectRelativeFiles(root, "", all);
                JSONArray filtered = new JSONArray();
                for (int i = 0; i < all.length(); i++) {
                    String rel = all.optString(i, "");
                    if (!rel.isEmpty() && !rel.endsWith(".meta.json") && !rel.endsWith(".tmp")) {
                        filtered.put(rel);
                    }
                }
                ok(cb, () -> obj("assets", filtered));
            } catch (Exception e) {
                cb.fail(FAILED, "列出桌宠资产镜像失败：" + e.getMessage());
            }
        }
    }

    /** 读取单个原生桌宠资产镜像（返回 base64 与 mime）。 */
    private void backupAssetGet(JSONObject args, Callback cb) {
        String rel = args.optString("rel", "").trim();
        if (rel.isEmpty()) {
            cb.fail(BAD_REQUEST, "缺少 rel");
            return;
        }
        synchronized (BACKUP_LOCK) {
            try {
                File target = resolveBackupAssetFile(rel);
                byte[] bytes = readFileBytes(target, MAX_BACKUP_ASSET_BYTES);
                if (bytes == null) {
                    cb.fail(UNAVAILABLE, "未找到镜像资产：" + rel);
                    return;
                }
                String mime = rel.toLowerCase(Locale.ROOT).endsWith(".webp") ? "image/webp"
                        : rel.toLowerCase(Locale.ROOT).endsWith(".jpg") || rel.toLowerCase(Locale.ROOT).endsWith(".jpeg") ? "image/jpeg"
                        : "image/png";
                try {
                    File metaFile = resolveBackupAssetFile(rel + ".meta.json");
                    byte[] metaRaw = readFileBytes(metaFile, 16 * 1024);
                    if (metaRaw != null) {
                        JSONObject meta = new JSONObject(new String(metaRaw, StandardCharsets.UTF_8));
                        String m = meta.optString("mime", "");
                        if (!m.isEmpty()) mime = m;
                    }
                } catch (Exception ignored) {
                }
                final String finalMime = mime;
                final String b64 = Base64.encodeToString(bytes, Base64.NO_WRAP);
                ok(cb, () -> obj("rel", rel, "mime", finalMime, "data", b64, "bytes", bytes.length));
            } catch (Exception e) {
                cb.fail(FAILED, "读取桌宠资产镜像失败：" + e.getMessage());
            }
        }
    }

    // ------------------------------------------------------------ 小工具

    private static JSONObject obj(Object... kv) throws JSONException {
        JSONObject o = new JSONObject();
        for (int i = 0; i + 1 < kv.length; i += 2) o.put(String.valueOf(kv[i]), kv[i + 1]);
        return o;
    }

    /** 组装并回复一条成功结果，组装过程出错不会让请求悬着。 */
    private interface Body {
        JSONObject get() throws Exception;
    }

    private static void ok(Callback cb, Body body) {
        try {
            cb.ok(body.get());
        } catch (Exception e) {
            cb.fail(FAILED, "操作失败：" + e.getMessage());
        }
    }
}
