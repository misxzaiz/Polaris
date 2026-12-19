package phone.polaris.app;

import android.app.AlarmManager;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.RemoteInput;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;

import org.json.JSONObject;

/**
 * 聊天室主动巡检接力闹钟 + 通知栏 RemoteInput 快捷回复接收器：
 * - 进程与页面存活时：短暂拉起 PolarisKeepAliveService（最长 90s 超时自动释放）并派发 proactive-tick；
 * - Activity 已退或进程已杀时：直接拉起纯原生 ProactiveWorkerService 独立完成抓源+调模型+弹通知+预约下一次；
 * - 收到通知栏直接回复时：前台存活直派事件，离线则写入 proactive_inbox 供打开 App 时无缝接续。
 */
public class ProactiveAlarmReceiver extends BroadcastReceiver {
    static final String PREFS = "polaris_proactive";
    static final String KEY_PENDING_AT = "pending_at";
    static final String KEY_NEXT_AT = "next_at";
    static final String EXTRA_REASON = "reason";
    private static final int REQ_CODE = 9201;
    private static final long MAX_KEEPALIVE_MS = 90_000L;

    private static volatile Events activeEvents = null;
    private static final Handler main = new Handler(Looper.getMainLooper());
    private static Runnable autoStopKeepAlive = null;

    static void attachEvents(Events ev) {
        activeEvents = ev;
    }

    static void scheduleNext(Context ctx, long triggerAtMs, String reason) {
        AlarmManager am = (AlarmManager) ctx.getSystemService(Context.ALARM_SERVICE);
        if (am == null) return;
        Intent intent = new Intent(ctx, ProactiveAlarmReceiver.class);
        if (reason != null && !reason.isEmpty()) intent.putExtra(EXTRA_REASON, reason);
        PendingIntent pi = PendingIntent.getBroadcast(
                ctx, REQ_CODE, intent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        long safeAt = Math.max(System.currentTimeMillis() + 60_000L, triggerAtMs);
        try {
            if (Build.VERSION.SDK_INT >= 23) {
                am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, safeAt, pi);
            } else {
                am.set(AlarmManager.RTC_WAKEUP, safeAt, pi);
            }
            ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                    .edit()
                    .putLong(KEY_NEXT_AT, safeAt)
                    .apply();
        } catch (Exception ignored) {
        }
    }

    static void cancelScheduled(Context ctx) {
        AlarmManager am = (AlarmManager) ctx.getSystemService(Context.ALARM_SERVICE);
        if (am != null) {
            Intent intent = new Intent(ctx, ProactiveAlarmReceiver.class);
            PendingIntent pi = PendingIntent.getBroadcast(
                    ctx, REQ_CODE, intent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            try {
                am.cancel(pi);
            } catch (Exception ignored) {
            }
        }
        ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                .edit()
                .remove(KEY_NEXT_AT)
                .apply();
    }

    static long consumePendingAt(Context ctx) {
        SharedPreferences sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        long at = sp.getLong(KEY_PENDING_AT, 0L);
        if (at > 0L) sp.edit().remove(KEY_PENDING_AT).apply();
        return at;
    }

    static void clearAutoStop() {
        if (autoStopKeepAlive != null) {
            main.removeCallbacks(autoStopKeepAlive);
            autoStopKeepAlive = null;
        }
    }

    @Override
    public void onReceive(Context context, Intent intent) {
        long now = System.currentTimeMillis();
        // 处理通知栏 RemoteInput 快捷回复
        if (intent != null && ProactiveWorkerService.ACTION_QUICK_REPLY.equals(intent.getAction())) {
            handleQuickReply(context, intent, now);
            return;
        }

        String reason = intent != null ? intent.getStringExtra(EXTRA_REASON) : null;
        Events ev = activeEvents;
        if (ev == null) {
            // 退出窗口/进程已杀：直接拉起纯原生离线服务执行巡检发消息
            ProactiveWorkerService.enqueue(context);
            return;
        }

        final boolean startedByPulse = !PolarisKeepAliveService.isRunning();
        if (startedByPulse) {
            PolarisKeepAliveService.start(context, "Polaris 群友刷手机中…", "检查完会自动结束以省电", "running");
            clearAutoStop();
            final Context appCtx = context.getApplicationContext();
            autoStopKeepAlive = () -> {
                if (PolarisKeepAliveService.isRunning()) {
                    PolarisKeepAliveService.stop(appCtx);
                }
            };
            main.postDelayed(autoStopKeepAlive, MAX_KEEPALIVE_MS);
        }

        try {
            JSONObject d = new JSONObject();
            d.put("at", now);
            d.put("reason", reason == null ? "alarm" : reason);
            d.put("startedKeepAlive", startedByPulse);
            ev.emit(Events.PROACTIVE_TICK, d);
        } catch (Exception ignored) {
        }
    }

    private void handleQuickReply(Context context, Intent intent, long now) {
        Bundle remote = RemoteInput.getResultsFromIntent(intent);
        CharSequence cs = remote != null ? remote.getCharSequence(ProactiveWorkerService.KEY_REPLY_TEXT) : null;
        String text = cs == null ? "" : cs.toString().trim();
        String roomId = intent.getStringExtra(ProactiveWorkerService.EXTRA_ROOM_ID);
        int notifId = intent.getIntExtra(ProactiveWorkerService.EXTRA_NOTIF_ID, 0);
        if (notifId > 0) {
            NotificationManager nm = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) nm.cancel(notifId);
        }
        if (text.isEmpty() || roomId == null || roomId.isEmpty()) return;

        Events ev = activeEvents;
        if (ev != null) {
            try {
                ev.emit(Events.CHATROOM_QUICK_REPLY, new JSONObject().put("roomId", roomId).put("text", text).put("at", now));
                return;
            } catch (Exception ignored) {
            }
        }
        try {
            JSONObject entry = new JSONObject();
            entry.put("roomId", roomId);
            entry.put("quickReply", new JSONObject().put("roomId", roomId).put("text", text).put("at", now));
            ProactiveWorkerService.appendInboxEntry(context, entry);
        } catch (Exception ignored) {
        }
    }
}
