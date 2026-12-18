package phone.polaris.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.RemoteInput;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.os.Bundle;

import java.util.concurrent.Executors;

/**
 * 通知栏免切屏无线调试 6 位配对码接收器：
 * 用户在系统「无线调试 → 使用配对码配对设备」页面直接下拉通知栏输入 6 位码（或 端口:6位码），
 * 无需切换 App，后台立刻自动完成配对、连接并拉起 PolarisShellDaemon。
 */
public final class AdbPairingReceiver extends BroadcastReceiver {
    static final String ACTION_PAIR_REPLY = "phone.polaris.app.ACTION_ADB_PAIR_REPLY";
    static final String KEY_PAIR_CODE = "key_adb_pair_code";
    private static final String CHANNEL_ID = "polaris_adb_pair";
    private static final int NOTIF_ID = 4108;

    static void showPairingNotification(Context ctx, int detectedPort) {
        NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;
        ensureChannel(nm);

        Intent replyIntent = new Intent(ctx, AdbPairingReceiver.class);
        replyIntent.setAction(ACTION_PAIR_REPLY);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= 31) flags |= PendingIntent.FLAG_MUTABLE;
        PendingIntent pi = PendingIntent.getBroadcast(ctx, 4108, replyIntent, flags);

        RemoteInput ri = new RemoteInput.Builder(KEY_PAIR_CODE)
                .setLabel(detectedPort > 0 ? ("输入 6 位配对码（已发现端口 " + detectedPort + "）") : "输入 6 位配对码（或 端口:配对码）")
                .build();

        Notification.Action replyAction = new Notification.Action.Builder(
                android.R.drawable.ic_menu_send, "输入 6 位配对码", pi)
                .addRemoteInput(ri)
                .build();

        String body = detectedPort > 0
                ? ("已自动发现本机配对端口 " + detectedPort + "！点下方直接输入系统显示的 6 位数字配对码。")
                : "请在「无线调试」点「使用配对码配对设备」，点下方直接输入 6 位码（若自动发现慢，可填 端口:6位码）。";

        Notification n = new Notification.Builder(ctx, CHANNEL_ID)
                .setSmallIcon(android.R.drawable.stat_sys_data_bluetooth)
                .setContentTitle("Polaris 免 Shizuku 无线配对")
                .setContentText(body)
                .setStyle(new Notification.BigTextStyle().bigText(body))
                .setOngoing(false)
                .addAction(replyAction)
                .build();
        nm.notify(NOTIF_ID, n);
    }

    static void updateNotificationStatus(Context ctx, String title, String message, boolean keepReply) {
        NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;
        ensureChannel(nm);
        Notification.Builder b = new Notification.Builder(ctx, CHANNEL_ID)
                .setSmallIcon(android.R.drawable.stat_sys_data_bluetooth)
                .setContentTitle(title)
                .setContentText(message)
                .setStyle(new Notification.BigTextStyle().bigText(message))
                .setAutoCancel(!keepReply);
        if (keepReply) {
            Intent replyIntent = new Intent(ctx, AdbPairingReceiver.class);
            replyIntent.setAction(ACTION_PAIR_REPLY);
            int flags = PendingIntent.FLAG_UPDATE_CURRENT;
            if (Build.VERSION.SDK_INT >= 31) flags |= PendingIntent.FLAG_MUTABLE;
            PendingIntent pi = PendingIntent.getBroadcast(ctx, 4108, replyIntent, flags);
            RemoteInput ri = new RemoteInput.Builder(KEY_PAIR_CODE).setLabel("重新输入 6 位配对码").build();
            b.addAction(new Notification.Action.Builder(android.R.drawable.ic_menu_send, "重试输码", pi).addRemoteInput(ri).build());
        }
        nm.notify(NOTIF_ID, b.build());
    }

    private static void ensureChannel(NotificationManager nm) {
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationChannel ch = new NotificationChannel(CHANNEL_ID, "Polaris 无线调试配对", NotificationManager.IMPORTANCE_HIGH);
            ch.setDescription("在系统无线调试界面下拉直接输入 6 位配对码，免装 Shizuku");
            nm.createNotificationChannel(ch);
        }
    }

    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null || !ACTION_PAIR_REPLY.equals(intent.getAction())) return;
        Bundle remote = RemoteInput.getResultsFromIntent(intent);
        if (remote == null) return;
        CharSequence raw = remote.getCharSequence(KEY_PAIR_CODE);
        String text = raw == null ? "" : raw.toString().trim();
        if (text.isEmpty()) return;

        PendingResult pending = goAsync();
        Context appCtx = context.getApplicationContext();
        updateNotificationStatus(appCtx, "正在配对并激活…", "正在连接本机无线调试端口完成认证…", false);

        Executors.newSingleThreadExecutor().execute(() -> {
            try {
                // 支持纯 6 位码，也支持 "端口:6位码" 手动指定端口
                int manualPort = -1;
                String code = text;
                if (text.contains(":")) {
                    String[] parts = text.split(":", 2);
                    try { manualPort = Integer.parseInt(parts[0].trim()); } catch (Exception ignored) {}
                    code = parts[1].trim();
                } else if (text.contains(" ")) {
                    String[] parts = text.split("\\s+", 2);
                    if (parts[0].matches("^\\d{4,5}$") && parts[1].matches("^\\d{6}$")) {
                        manualPort = Integer.parseInt(parts[0]);
                        code = parts[1];
                    }
                }
                LocalAdbEngine engine = LocalAdbEngine.getInstance(appCtx);
                engine.pairAndActivate(code, manualPort);
                updateNotificationStatus(appCtx, "Polaris 提权引擎已激活 ✓", "已免 Shizuku 启动常驻守护进程，现在可以开启后台虚拟副屏不抢主屏了！", false);
            } catch (Exception e) {
                updateNotificationStatus(appCtx, "配对未成功（点此重试）", String.valueOf(e.getMessage()), true);
            } finally {
                pending.finish();
            }
        });
    }
}
