package phone.polaris.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;

import org.json.JSONObject;

/**
 * 前台保活服务（支持切后台继续运行 AI 流式任务、跨应用操控与实时监听）：
 * - 在通知栏挂载低干扰常驻状态条（实时更新当前任务步骤与状态）；
 * - 通知栏内置「接手/继续」「停止」快捷按钮，没开悬浮窗时也可随时控制；
 * - 持有 PARTIAL_WAKE_LOCK 防止锁屏或切后台后 CPU 立刻冻结网络流与 JS 定时器。
 */
public class PolarisKeepAliveService extends Service {
    static final String ACTION_START = "phone.polaris.app.KEEP_ALIVE_START";
    static final String ACTION_STOP = "phone.polaris.app.KEEP_ALIVE_STOP";
    static final String ACTION_CMD_PAUSE = "phone.polaris.app.KEEP_ALIVE_PAUSE";
    static final String ACTION_CMD_RESUME = "phone.polaris.app.KEEP_ALIVE_RESUME";
    static final String ACTION_CMD_STOP_TASK = "phone.polaris.app.KEEP_ALIVE_STOP_TASK";
    static final String EXTRA_TITLE = "title";
    static final String EXTRA_TEXT = "text";
    static final String EXTRA_STATE = "state";

    private static final String CHANNEL_ID = "polaris_bg";
    private static final int NOTIF_ID = 9001;

    private static volatile boolean running = false;
    private static volatile Events activeEvents = null;
    private static volatile String lastTitle = "Polaris 后台运行中";
    private static volatile String lastText = "切到其他应用时任务会继续执行";
    private static volatile String lastState = "running";

    private PowerManager.WakeLock wakeLock;

    static void attachEvents(Events ev) {
        activeEvents = ev;
    }

    static boolean isRunning() {
        return running;
    }

    static void start(Context ctx, String title, String text) {
        start(ctx, title, text, "running");
    }

    static void start(Context ctx, String title, String text, String state) {
        Intent i = new Intent(ctx, PolarisKeepAliveService.class);
        i.setAction(ACTION_START);
        i.putExtra(EXTRA_TITLE, title == null || title.isEmpty() ? "Polaris 后台运行中" : title);
        i.putExtra(EXTRA_TEXT, text == null || text.isEmpty() ? "切到其他应用时任务会继续执行" : text);
        i.putExtra(EXTRA_STATE, state == null || state.isEmpty() ? "running" : state);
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

    private void emitControl(String action) {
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

    private Notification buildNotification(String title, String text, String state) {
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (nm != null && Build.VERSION.SDK_INT >= 26) {
            NotificationChannel ch = new NotificationChannel(CHANNEL_ID, "后台运行保活", NotificationManager.IMPORTANCE_LOW);
            ch.setDescription("确保切换应用或锁屏时 AI 对话与跨应用操控继续执行");
            nm.createNotificationChannel(ch);
        }

        Intent launch = new Intent(this, MainActivity.class);
        launch.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent openPi = PendingIntent.getActivity(this, 1, launch, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        Notification.Builder nb = new Notification.Builder(this, CHANNEL_ID)
                .setSmallIcon(android.R.drawable.ic_dialog_info)
                .setContentTitle(title)
                .setContentText(text)
                .setStyle(new Notification.BigTextStyle().bigText(text))
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setContentIntent(openPi);

        boolean paused = "paused".equals(state) || "handoff".equals(state);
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

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : null;
        if (ACTION_STOP.equals(action)) {
            stopSelf();
            return START_NOT_STICKY;
        }
        if (ACTION_CMD_PAUSE.equals(action)) {
            lastState = "paused";
            emitControl("pause");
            if (running) {
                NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
                if (nm != null) nm.notify(NOTIF_ID, buildNotification(lastTitle, "已暂停，等你操作完点「交回 AI 继续」", lastState));
            }
            return START_STICKY;
        }
        if (ACTION_CMD_RESUME.equals(action)) {
            lastState = "running";
            emitControl("resume");
            if (running) {
                NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
                if (nm != null) nm.notify(NOTIF_ID, buildNotification(lastTitle, "已交回 AI，继续执行中…", lastState));
            }
            return START_STICKY;
        }
        if (ACTION_CMD_STOP_TASK.equals(action)) {
            emitControl("stop");
            return START_STICKY;
        }

        String title = intent != null ? intent.getStringExtra(EXTRA_TITLE) : null;
        String text = intent != null ? intent.getStringExtra(EXTRA_TEXT) : null;
        String state = intent != null ? intent.getStringExtra(EXTRA_STATE) : null;
        if (title == null || title.isEmpty()) title = "Polaris 后台运行中";
        if (text == null || text.isEmpty()) text = "切到其他应用时任务会继续执行";
        if (state == null || state.isEmpty()) state = "running";
        lastTitle = title;
        lastText = text;
        lastState = state;

        Notification notif = buildNotification(title, text, state);
        if (Build.VERSION.SDK_INT >= 34) {
            startForeground(NOTIF_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
        } else {
            startForeground(NOTIF_ID, notif);
        }

        if (wakeLock == null) {
            PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
            if (pm != null) {
                wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "polaris:bg");
                wakeLock.setReferenceCounted(false);
            }
        }
        if (wakeLock != null && !wakeLock.isHeld()) {
            try {
                wakeLock.acquire(60L * 60L * 1000L);
            } catch (Exception ignored) {
            }
        }
        running = true;
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        running = false;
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
