package phone.polaris.app;

import android.app.Notification;
import android.os.Bundle;
import android.service.notification.NotificationListenerService;
import android.service.notification.StatusBarNotification;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.LinkedList;
import java.util.List;

/**
 * 系统通知栏监听服务：
 * - 捕获手机所有应用发出的通知（保留最近 60 条环形队列）；
 * - 实时经 Events 推送至网页端，供验证码提取、快递汇总与微信/支付宝消费自动记账。
 */
public class PolarisNotificationListener extends NotificationListenerService {
    private static final int MAX_ITEMS = 60;
    private static final LinkedList<JSONObject> BUFFER = new LinkedList<>();
    private static volatile boolean connected = false;
    private static volatile Events activeEvents = null;

    static void attachEvents(Events ev) {
        activeEvents = ev;
    }

    static boolean isConnected() {
        return connected;
    }

    static JSONArray snapshot() {
        synchronized (BUFFER) {
            JSONArray a = new JSONArray();
            for (JSONObject o : BUFFER) a.put(o);
            return a;
        }
    }

    static void clearBuffer() {
        synchronized (BUFFER) {
            BUFFER.clear();
        }
    }

    @Override
    public void onListenerConnected() {
        super.onListenerConnected();
        connected = true;
    }

    @Override
    public void onListenerDisconnected() {
        super.onListenerDisconnected();
        connected = false;
    }

    @Override
    public void onNotificationPosted(StatusBarNotification sbn) {
        if (sbn == null) return;
        String pkg = sbn.getPackageName();
        // 忽略本应用自己的保活/提醒通知，避免死循环
        if ("phone.polaris.app".equals(pkg)) return;
        Notification n = sbn.getNotification();
        if (n == null || n.extras == null) return;
        Bundle ex = n.extras;
        CharSequence t = ex.getCharSequence(Notification.EXTRA_TITLE);
        CharSequence b = ex.getCharSequence(Notification.EXTRA_BIG_TEXT);
        if (b == null) b = ex.getCharSequence(Notification.EXTRA_TEXT);
        String title = t == null ? "" : t.toString().trim();
        String text = b == null ? "" : b.toString().trim();
        if (title.isEmpty() && text.isEmpty()) return;

        try {
            JSONObject item = new JSONObject();
            item.put("id", sbn.getKey() + "_" + sbn.getPostTime());
            item.put("pkg", pkg == null ? "" : pkg);
            item.put("title", title);
            item.put("text", text);
            item.put("at", sbn.getPostTime());
            synchronized (BUFFER) {
                if (!BUFFER.isEmpty()) {
                    JSONObject prev = BUFFER.getFirst();
                    if (pkg.equals(prev.optString("pkg")) && title.equals(prev.optString("title"))
                            && text.equals(prev.optString("text"))
                            && Math.abs(sbn.getPostTime() - prev.optLong("at")) < 2000) {
                        return; // 2 秒内相同通知去重
                    }
                }
                BUFFER.addFirst(item);
                while (BUFFER.size() > MAX_ITEMS) BUFFER.removeLast();
            }
            Events ev = activeEvents;
            if (ev != null) ev.emit(Events.NOTIFICATION, item);
        } catch (Exception ignored) {
        }
    }
}
