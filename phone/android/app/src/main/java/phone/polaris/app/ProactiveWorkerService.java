package phone.polaris.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.RemoteInput;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Calendar;
import java.util.Date;
import java.util.HashSet;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * 生产级原生离线主动消息执行器（App 退出窗口或被划掉杀进程后仍可按时主动发消息）：
 * - 读取私有沙箱 filesDir/proactive_snapshot.json（不进共享备份，仅应用私有可读）；
 * - 严格门控（勿扰时段 / 活跃时间窗 / 每日上限 / 冷却时间）→ 零网络零 Token 过滤；
 * - 纯 Java HttpURLConnection 抓取动态源（RSS / JSON API / 360 搜索，含 SSRF 内网校验）→ 14 天去重；
 * - 单次调用大模型（适配 OpenAI 兼容与 Anthropic 原生，给足 2048+ token 预算防思考截断）生成 2~4 条活人群聊微对话；
 * - 写入 filesDir/proactive_inbox.json，并弹出带「通知栏直接回复（RemoteInput）」与深链直达的系统通知；
 * - 完毕后自动计算并预约下一次 AlarmManager 闹钟，60 秒总超时硬熔断，不常驻耗电。
 */
public final class ProactiveWorkerService extends Service {
    private static final String TAG = "ProactiveWorker";
    static final String SNAPSHOT_FILE = "proactive_snapshot.json";
    static final String INBOX_FILE = "proactive_inbox.json";
    static final String ACTION_RUN_OFFLINE = "phone.polaris.app.ACTION_PROACTIVE_OFFLINE";
    static final String CHANNEL_BG = "polaris_proactive_bg";
    static final String CHANNEL_CHATROOM = "polaris_chatroom";
    static final String KEY_REPLY_TEXT = "key_chatroom_quick_reply";
    static final String ACTION_QUICK_REPLY = "phone.polaris.app.ACTION_CHATROOM_QUICK_REPLY";
    static final String EXTRA_ROOM_ID = "room_id";
    static final String EXTRA_NOTIF_ID = "notif_id";

    private static final int FG_NOTIF_ID = 9210;
    private static final AtomicBoolean BUSY = new AtomicBoolean(false);
    private static final Object FILE_LOCK = new Object();

    private final ExecutorService exec = Executors.newSingleThreadExecutor();
    private PowerManager.WakeLock wakeLock;

    static void enqueue(Context ctx) {
        Intent i = new Intent(ctx, ProactiveWorkerService.class);
        i.setAction(ACTION_RUN_OFFLINE);
        try {
            if (Build.VERSION.SDK_INT >= 26) ctx.startForegroundService(i);
            else ctx.startService(i);
        } catch (Exception e) {
            Log.w(TAG, "拉起离线巡检服务受限，记挂起标记: " + e.getMessage());
            ctx.getSharedPreferences(ProactiveAlarmReceiver.PREFS, Context.MODE_PRIVATE)
                    .edit()
                    .putLong(ProactiveAlarmReceiver.KEY_PENDING_AT, System.currentTimeMillis())
                    .apply();
        }
    }

    static void saveSnapshot(Context ctx, String json) {
        synchronized (FILE_LOCK) {
            writeTextFile(new File(ctx.getFilesDir(), SNAPSHOT_FILE), json);
        }
    }

    static JSONArray drainInbox(Context ctx) {
        synchronized (FILE_LOCK) {
            File f = new File(ctx.getFilesDir(), INBOX_FILE);
            if (!f.exists()) return new JSONArray();
            String raw = readTextFile(f);
            // 清空已消费队列
            //noinspection ResultOfMethodCallIgnored
            f.delete();
            try {
                return raw != null && !raw.trim().isEmpty() ? new JSONArray(raw) : new JSONArray();
            } catch (Exception e) {
                return new JSONArray();
            }
        }
    }

    static void appendInboxEntry(Context ctx, JSONObject entry) {
        synchronized (FILE_LOCK) {
            File f = new File(ctx.getFilesDir(), INBOX_FILE);
            JSONArray arr;
            try {
                String raw = f.exists() ? readTextFile(f) : null;
                arr = raw != null && !raw.trim().isEmpty() ? new JSONArray(raw) : new JSONArray();
            } catch (Exception e) {
                arr = new JSONArray();
            }
            arr.put(entry);
            // 最多保留最近 40 批离线消息
            while (arr.length() > 40) arr.remove(0);
            writeTextFile(f, arr.toString());
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        startFgNotification();
        if (!BUSY.compareAndSet(false, true)) {
            stopSelf(startId);
            return START_NOT_STICKY;
        }
        acquireWakeLock();
        final Context appCtx = getApplicationContext();
        exec.execute(() -> {
            try {
                runOfflinePulse(appCtx);
            } catch (Exception e) {
                Log.w(TAG, "离线主动巡检异常", e);
            } finally {
                releaseWakeLock();
                BUSY.set(false);
                stopSelf();
            }
        });
        return START_NOT_STICKY;
    }

    private void startFgNotification() {
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (nm != null && Build.VERSION.SDK_INT >= 26) {
            NotificationChannel ch = new NotificationChannel(CHANNEL_BG, "后台逛网状态", NotificationManager.IMPORTANCE_MIN);
            ch.setShowBadge(false);
            nm.createNotificationChannel(ch);
        }
        Notification n = new Notification.Builder(this, CHANNEL_BG)
                .setSmallIcon(R.drawable.ic_notify)
                .setContentTitle("Polaris 群友刷手机中…")
                .setContentText("检查完会自动退出以省电")
                .setOngoing(true)
                .build();
        try {
            if (Build.VERSION.SDK_INT >= 29) {
                startForeground(FG_NOTIF_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
            } else {
                startForeground(FG_NOTIF_ID, n);
            }
        } catch (Exception ignored) {
        }
    }

    private void acquireWakeLock() {
        try {
            PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
            if (pm != null) {
                wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "PolarisPhone:ProactiveWorker");
                wakeLock.setReferenceCounted(false);
                wakeLock.acquire(60_000L);
            }
        } catch (Exception ignored) {
        }
    }

    private void releaseWakeLock() {
        try {
            if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        } catch (Exception ignored) {
        }
        wakeLock = null;
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public void onDestroy() {
        releaseWakeLock();
        exec.shutdownNow();
        super.onDestroy();
    }

    // ------------------------------------------------------------ 核心离线巡检

    private void runOfflinePulse(Context ctx) throws Exception {
        long startedAt = System.currentTimeMillis();
        String snapRaw;
        synchronized (FILE_LOCK) {
            File f = new File(ctx.getFilesDir(), SNAPSHOT_FILE);
            if (!f.exists()) return;
            snapRaw = readTextFile(f);
        }
        if (snapRaw == null || snapRaw.trim().isEmpty()) return;
        JSONObject snap = new JSONObject(snapRaw);
        JSONObject sched = snap.optJSONObject("schedule");
        JSONObject room = snap.optJSONObject("room");
        JSONObject llm = snap.optJSONObject("llm");
        if (sched == null || room == null || llm == null) return;
        if (!sched.optBoolean("enabled", false)) return;

        // 无论是否发言，先接力预约下一次闹钟，保证不会断链
        long nextAt = computeNextAlarmMs(sched, startedAt);
        ProactiveAlarmReceiver.scheduleNext(ctx, nextAt, "offline-relay");

        // 1. 门控检查（勿扰 / 活跃窗 / 每日上限 / 冷却）
        if (isQuietNow(sched, startedAt) || !isInActiveWindow(sched, startedAt)) return;
        String today = new SimpleDateFormat("yyyy-MM-dd", Locale.ROOT).format(new Date(startedAt));
        int todayCount = today.equals(snap.optString("todayDate")) ? snap.optInt("todayGlobalCount", 0) : 0;
        int dailyCap = Math.max(1, sched.optInt("dailyCap", 5));
        if (todayCount >= dailyCap) return;
        long lastAt = room.optLong("lastProactiveAt", 0L);
        long cooldownMs = Math.max(sched.optInt("minCooldownMin", 35), room.optInt("cooldownMin", 45)) * 60_000L;
        if (lastAt > 0 && startedAt - lastAt < cooldownMs) return;

        // 2. 收集候选资讯（从快照源里抽最多 3 个稳定源）
        Set<String> seenUrls = toStringSet(snap.optJSONArray("seenUrls"));
        Set<String> seenTitles = toStringSet(snap.optJSONArray("seenTitleFps"));
        JSONArray sources = snap.optJSONArray("sources");
        List<JSONObject> candidates = new ArrayList<>();
        JSONArray sourceStats = new JSONArray();
        if (sources != null) {
            int picked = 0;
            for (int i = 0; i < sources.length() && picked < 3; i++) {
                JSONObject src = sources.optJSONObject(i);
                if (src == null) continue;
                picked++;
                try {
                    List<JSONObject> got = fetchSourceItems(src);
                    sourceStats.put(new JSONObject()
                            .put("title", src.optString("title"))
                            .put("ok", true)
                            .put("count", got.size()));
                    for (JSONObject it : got) {
                        String u = it.optString("url", "");
                        String tfp = titleFp(it.optString("title", ""));
                        if (seenUrls.contains(u) || seenTitles.contains(tfp)) continue;
                        seenUrls.add(u);
                        seenTitles.add(tfp);
                        candidates.add(it);
                    }
                } catch (Exception e) {
                    sourceStats.put(new JSONObject()
                            .put("title", src.optString("title"))
                            .put("ok", false)
                            .put("count", 0)
                            .put("error", String.valueOf(e.getMessage())));
                }
            }
        }

        boolean dailyFallback = candidates.isEmpty() && sched.optBoolean("dailyBanterEnabled", true);
        if (candidates.isEmpty() && !dailyFallback) return;

        // 3. 单次调大模型生成 2~3 条活人微对话
        JSONArray personas = snap.optJSONArray("personas");
        if (personas == null || personas.length() == 0) return;
        StringBuilder speakerDesc = new StringBuilder();
        for (int i = 0; i < Math.min(3, personas.length()); i++) {
            JSONObject p = personas.optJSONObject(i);
            if (p == null) continue;
            speakerDesc.append("- personaId=\"").append(p.optString("id"))
                    .append("\", 昵称=\"").append(p.optString("name"))
                    .append("\", 人设：").append(p.optString("persona")).append("\n");
        }

        String userProfile = snap.optString("userProfile", "").trim();
        String sysPrompt = "你是微信聊天室「" + room.optString("name", "老友摸鱼群") + "」的活人角色。\n"
                + "风格：" + room.optString("styleGuide", "真朋友微信群短句互动") + "\n"
                + (userProfile.isEmpty() ? "" : "用户长期画像与偏好：" + userProfile + "\n")
                + "参与角色：\n" + speakerDesc
                + "彻底去AI味铁律：禁止「刚刷到一条跟你挺有关的」「要不要我帮你」「希望对你有帮助」「以下是总结」和列表腔；用 5~40 字自然口语短句，群友之间自然接茬吐槽。\n"
                + "只输出严格 JSON：{\"worthTalking\":true,\"selectedIndex\":0,\"reason\":\"一句话理由\",\"bubbles\":[{\"personaId\":\"...\",\"text\":\"...\"}]}";

        StringBuilder userPrompt = new StringBuilder();
        userPrompt.append("当前时间：").append(new SimpleDateFormat("yyyy-MM-dd HH:mm", Locale.ROOT).format(new Date(startedAt))).append("\n");
        if (dailyFallback) {
            userPrompt.append("现在是日常闲聊时间，请生成 2~3 条群友自然冒泡短句（聊当前时段/摸鱼/午饭晚饭/轻松话题）。");
        } else {
            userPrompt.append("请从以下候选新鲜事中挑最有聊点的一条，生成 2~3 条群友接力微对话：\n");
            for (int i = 0; i < Math.min(6, candidates.size()); i++) {
                JSONObject c = candidates.get(i);
                userPrompt.append("[").append(i).append("] 《").append(c.optString("title")).append("》 ")
                        .append(c.optString("snippet")).append("\n");
            }
        }

        String llmText = callLlmOnce(llm, sysPrompt, userPrompt.toString());
        JSONObject parsed = extractJsonObject(llmText);
        if (parsed == null || !parsed.optBoolean("worthTalking", true)) return;
        JSONArray rawBubbles = parsed.optJSONArray("bubbles");
        if (rawBubbles == null || rawBubbles.length() == 0) return;

        int selIdx = Math.max(0, Math.min(Math.max(0, candidates.size() - 1), parsed.optInt("selectedIndex", 0)));
        JSONObject chosen = candidates.isEmpty() ? null : candidates.get(selIdx);

        String roomId = room.optString("id", "room_banter");
        String burstId = "burst_off_" + Long.toString(startedAt, 36);
        JSONArray outMsgs = new JSONArray();
        String firstSender = "群友";
        String firstText = "";
        for (int i = 0; i < Math.min(4, rawBubbles.length()); i++) {
            JSONObject b = rawBubbles.optJSONObject(i);
            if (b == null) continue;
            String txt = b.optString("text", "").trim();
            if (txt.isEmpty()) continue;
            String pid = b.optString("personaId", "");
            JSONObject pObj = findPersona(personas, pid, i);
            String pId = pObj != null ? pObj.optString("id", "persona_star") : "persona_star";
            String pName = pObj != null ? pObj.optString("name", "星汐") : "星汐";
            if (firstText.isEmpty()) {
                firstSender = pName;
                firstText = txt;
            }
            JSONObject msg = new JSONObject();
            msg.put("id", "rm_off_" + Long.toString(startedAt + i, 36) + "_" + i);
            msg.put("roomId", roomId);
            msg.put("senderId", pId);
            msg.put("senderName", pName);
            msg.put("burstId", burstId);
            msg.put("kind", "voice".equals(b.optString("kind")) ? "voice" : "text");
            msg.put("text", txt);
            msg.put("at", startedAt + i * 900L);
            msg.put("proactive", true);
            msg.put("origin", "offline");
            if (i == 0 && chosen != null) {
                JSONArray srcs = new JSONArray();
                srcs.put(new JSONObject()
                        .put("title", chosen.optString("title"))
                        .put("url", chosen.optString("url"))
                        .put("site", chosen.optString("site"))
                        .put("snippet", chosen.optString("snippet")));
                msg.put("sources", srcs);
            }
            outMsgs.put(msg);
        }
        if (outMsgs.length() == 0) return;

        // 4. 写入离线收件箱 + 更新快照状态防重复发
        JSONObject inboxEntry = new JSONObject();
        inboxEntry.put("roomId", roomId);
        inboxEntry.put("messages", outMsgs);
        if (chosen != null) {
            inboxEntry.put("seenItem", new JSONObject().put("url", chosen.optString("url")).put("title", chosen.optString("title")));
        }
        inboxEntry.put("pulseLog", new JSONObject()
                .put("at", startedAt)
                .put("trigger", "offline")
                .put("mode", dailyFallback ? "daily" : "news")
                .put("status", "spoken")
                .put("roomId", roomId)
                .put("durationMs", System.currentTimeMillis() - startedAt)
                .put("sourceStats", sourceStats)
                .put("unseenCount", candidates.size())
                .put("pickedTitle", chosen != null ? chosen.optString("title") : parsed.optString("reason", "离线冒泡"))
                .put("note", "后台离线主动发送（" + outMsgs.length() + " 条）"));
        appendInboxEntry(ctx, inboxEntry);

        // 更新本地快照中的当日计数、lastProactiveAt 与已看记录
        try {
            snap.put("todayDate", today);
            snap.put("todayGlobalCount", todayCount + 1);
            room.put("lastProactiveAt", startedAt);
            if (chosen != null) {
                JSONArray su = snap.optJSONArray("seenUrls");
                if (su == null) su = new JSONArray();
                su.put(chosen.optString("url"));
                snap.put("seenUrls", su);
                JSONArray st = snap.optJSONArray("seenTitleFps");
                if (st == null) st = new JSONArray();
                st.put(titleFp(chosen.optString("title")));
                snap.put("seenTitleFps", st);
            }
            saveSnapshot(ctx, snap.toString());
        } catch (Exception ignored) {
        }

        // 5. 弹出带通知栏直接回复（RemoteInput）+ 点击直达聊天室的通知
        postChatroomNotification(ctx, roomId, room.optString("name", "聊天室"), firstSender, firstText);
    }

    static void postChatroomNotification(Context ctx, String roomId, String roomName, String sender, String text) {
        NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationChannel ch = new NotificationChannel(CHANNEL_CHATROOM, "聊天室主动消息", NotificationManager.IMPORTANCE_HIGH);
            ch.setDescription("聊天室群友主动发来的消息，支持下拉直接回复");
            nm.createNotificationChannel(ch);
        }
        int notifId = 9300 + Math.abs(roomId.hashCode() % 500);

        Intent openIntent = new Intent(ctx, MainActivity.class);
        openIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        openIntent.putExtra("polaris_route", "chatroom:" + roomId);
        PendingIntent openPi = PendingIntent.getActivity(
                ctx, notifId, openIntent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        // 通知栏直接回复（复用 AdbPairingReceiver 成熟 RemoteInput 范式）
        Intent replyIntent = new Intent(ctx, ProactiveAlarmReceiver.class);
        replyIntent.setAction(ACTION_QUICK_REPLY);
        replyIntent.putExtra(EXTRA_ROOM_ID, roomId);
        replyIntent.putExtra(EXTRA_NOTIF_ID, notifId);
        int replyFlags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= 31) replyFlags |= PendingIntent.FLAG_MUTABLE;
        PendingIntent replyPi = PendingIntent.getBroadcast(ctx, notifId + 1000, replyIntent, replyFlags);
        RemoteInput ri = new RemoteInput.Builder(KEY_REPLY_TEXT).setLabel("直接回复 " + sender + "…").build();
        Notification.Action replyAction = new Notification.Action.Builder(
                android.R.drawable.ic_menu_send, "快捷回复", replyPi)
                .addRemoteInput(ri)
                .build();

        String body = sender + "：" + text;
        Notification n = new Notification.Builder(ctx, CHANNEL_CHATROOM)
                .setSmallIcon(R.drawable.ic_notify)
                .setContentTitle(roomName)
                .setContentText(body)
                .setStyle(new Notification.BigTextStyle().bigText(body))
                .setContentIntent(openPi)
                .setAutoCancel(true)
                .addAction(replyAction)
                .build();
        try {
            nm.notify(notifId, n);
        } catch (SecurityException ignored) {
        }
    }

    // ------------------------------------------------------------ HTTP 与解析工具

    private static List<JSONObject> fetchSourceItems(JSONObject src) throws Exception {
        String kind = src.optString("kind", "");
        List<JSONObject> out = new ArrayList<>();
        if ("json_api".equals(kind)) {
            String url = src.optString("url", "");
            assertPublicHttpUrl(url);
            String body = httpGet(url, 12_000);
            Object root = body.trim().startsWith("[") ? new JSONArray(body) : new JSONObject(body);
            Object arrObj = resolvePath(root, src.optString("itemsPath", ""));
            if (!(arrObj instanceof JSONArray)) return out;
            JSONArray arr = (JSONArray) arrObj;
            String tp = src.optString("titlePath", "title");
            String up = src.optString("urlPath", "url");
            String sp = src.optString("snippetPath", "summary");
            for (int i = 0; i < arr.length() && out.size() < 5; i++) {
                Object row = arr.opt(i);
                if (!(row instanceof JSONObject)) continue;
                String title = strVal(resolvePath(row, tp));
                if (title.length() < 5) continue;
                String link = strVal(resolvePath(row, up));
                if (link.isEmpty()) link = url;
                String snip = strVal(resolvePath(row, sp)).replaceAll("<[^>]+>", " ").replaceAll("\\s+", " ").trim();
                out.add(new JSONObject()
                        .put("title", clip(title, 120))
                        .put("url", link)
                        .put("site", hostOf(link))
                        .put("snippet", clip(snip, 180)));
            }
            return out;
        }
        if ("rss_atom".equals(kind)) {
            String url = src.optString("url", "");
            assertPublicHttpUrl(url);
            String xml = httpGet(url, 12_000);
            Matcher m = Pattern.compile("<(?:item|entry)\\b[^>]*>([\\s\\S]*?)</(?:item|entry)>", Pattern.CASE_INSENSITIVE).matcher(xml);
            while (m.find() && out.size() < 5) {
                String blk = m.group(1);
                String title = pickXmlTag(blk, "title");
                if (title.length() < 5) continue;
                String link = pickXmlTag(blk, "link");
                if (link.isEmpty()) {
                    Matcher lm = Pattern.compile("<link[^>]+href=[\"']([^\"']+)[\"']", Pattern.CASE_INSENSITIVE).matcher(blk);
                    if (lm.find()) link = lm.group(1);
                }
                if (link.isEmpty()) link = url;
                String snip = pickXmlTag(blk, "description");
                if (snip.isEmpty()) snip = pickXmlTag(blk, "summary");
                out.add(new JSONObject()
                        .put("title", clip(title, 120))
                        .put("url", link)
                        .put("site", hostOf(link))
                        .put("snippet", clip(snip, 180)));
            }
            return out;
        }
        if ("search_query".equals(kind)) {
            String q = src.optString("query", "").trim();
            if (q.isEmpty()) return out;
            String url = "https://m.so.com/s?q=" + URLEncoder.encode(q, "UTF-8");
            String html = httpGet(url, 12_000);
            String[] parts = html.split("(?=<div[^>]*class=\"[^\"]*\\bg-card\\b[^\"]*\")");
            for (String blk : parts) {
                if (out.size() >= 4) break;
                Matcher am = Pattern.compile("<a[^>]*href=\"(https?://[^\"]+)\"[^>]*>([\\s\\S]*?)</a>", Pattern.CASE_INSENSITIVE).matcher(blk);
                if (!am.find()) continue;
                String link = am.group(1).replace("&amp;", "&");
                if (link.contains("so.com/jump?")) {
                    Matcher um = Pattern.compile("[?&]u=([^&]+)").matcher(link);
                    if (um.find()) {
                        try {
                            link = java.net.URLDecoder.decode(um.group(1), "UTF-8");
                        } catch (Exception ignored) {
                        }
                    }
                }
                String host = hostOf(link);
                if (host.endsWith("so.com")) continue;
                Matcher hm = Pattern.compile("<h3[^>]*>([\\s\\S]*?)</h3>", Pattern.CASE_INSENSITIVE).matcher(blk);
                String title = stripHtml(hm.find() ? hm.group(1) : am.group(2));
                if (title.length() < 6) continue;
                out.add(new JSONObject().put("title", clip(title, 120)).put("url", link).put("site", host).put("snippet", ""));
            }
        }
        return out;
    }

    private static String callLlmOnce(JSONObject llm, String sysPrompt, String userPrompt) throws Exception {
        String endpoint = llm.optString("endpoint", "").trim();
        String apiKey = llm.optString("apiKey", "").trim();
        String model = llm.optString("model", "").trim();
        String protocol = llm.optString("protocol", "openai").trim();
        if (endpoint.isEmpty() || model.isEmpty()) throw new IllegalStateException("离线快照缺少模型配置");

        JSONObject body = new JSONObject();
        JSONObject headers = new JSONObject();
        JSONObject customHeaders = llm.optJSONObject("headers");
        if (customHeaders != null) {
            Iterator<String> it = customHeaders.keys();
            while (it.hasNext()) {
                String k = it.next();
                headers.put(k, customHeaders.optString(k));
            }
        }
        headers.put("Content-Type", "application/json");
        headers.put("Accept", "application/json");

        if ("anthropic".equalsIgnoreCase(protocol)) {
            if (!apiKey.isEmpty()) headers.put("x-api-key", apiKey);
            if (!headers.has("anthropic-version")) headers.put("anthropic-version", "2023-06-01");
            body.put("model", model);
            body.put("max_tokens", 2048);
            body.put("system", sysPrompt);
            body.put("messages", new JSONArray().put(new JSONObject().put("role", "user").put("content", userPrompt)));
        } else {
            if (!apiKey.isEmpty()) headers.put("Authorization", "Bearer " + apiKey);
            body.put("model", model);
            body.put("max_tokens", 2048);
            body.put("stream", false);
            body.put("messages", new JSONArray()
                    .put(new JSONObject().put("role", "system").put("content", sysPrompt))
                    .put(new JSONObject().put("role", "user").put("content", userPrompt)));
        }

        String respText = httpPostJson(endpoint, headers, body.toString(), 35_000);
        JSONObject resp = new JSONObject(respText);
        if ("anthropic".equalsIgnoreCase(protocol)) {
            JSONArray content = resp.optJSONArray("content");
            if (content != null) {
                StringBuilder sb = new StringBuilder();
                for (int i = 0; i < content.length(); i++) {
                    JSONObject blk = content.optJSONObject(i);
                    if (blk != null && "text".equals(blk.optString("type"))) sb.append(blk.optString("text"));
                }
                return sb.toString();
            }
            return "";
        }
        JSONArray choices = resp.optJSONArray("choices");
        if (choices != null && choices.length() > 0) {
            JSONObject msg = choices.optJSONObject(0).optJSONObject("message");
            if (msg != null) return msg.optString("content", "");
        }
        return "";
    }

    private static String httpGet(String urlStr, int timeoutMs) throws Exception {
        HttpURLConnection c = (HttpURLConnection) new URL(urlStr).openConnection();
        c.setRequestMethod("GET");
        c.setConnectTimeout(timeoutMs);
        c.setReadTimeout(timeoutMs);
        c.setRequestProperty("User-Agent", "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/126.0.0.0 Mobile Safari/537.36");
        c.setRequestProperty("Accept-Language", "zh-CN,zh;q=0.9");
        try {
            int code = c.getResponseCode();
            InputStream is = code >= 200 && code < 300 ? c.getInputStream() : c.getErrorStream();
            String body = readStreamLimited(is, 600_000);
            if (code < 200 || code >= 300) throw new Exception("HTTP " + code);
            return body;
        } finally {
            c.disconnect();
        }
    }

    private static String httpPostJson(String urlStr, JSONObject headers, String jsonBody, int timeoutMs) throws Exception {
        HttpURLConnection c = (HttpURLConnection) new URL(urlStr).openConnection();
        c.setRequestMethod("POST");
        c.setConnectTimeout(timeoutMs);
        c.setReadTimeout(timeoutMs);
        c.setDoOutput(true);
        Iterator<String> it = headers.keys();
        while (it.hasNext()) {
            String k = it.next();
            c.setRequestProperty(k, headers.optString(k));
        }
        byte[] bytes = jsonBody.getBytes(StandardCharsets.UTF_8);
        try (OutputStream os = c.getOutputStream()) {
            os.write(bytes);
        }
        try {
            int code = c.getResponseCode();
            InputStream is = code >= 200 && code < 300 ? c.getInputStream() : c.getErrorStream();
            String body = readStreamLimited(is, 600_000);
            if (code < 200 || code >= 300) throw new Exception("LLM HTTP " + code);
            return body;
        } finally {
            c.disconnect();
        }
    }

    private static void assertPublicHttpUrl(String raw) throws Exception {
        URL u = new URL(raw);
        String proto = u.getProtocol().toLowerCase(Locale.ROOT);
        if (!"http".equals(proto) && !"https".equals(proto)) throw new SecurityException("仅允许 http/https");
        String host = u.getHost().toLowerCase(Locale.ROOT);
        if ("localhost".equals(host) || host.endsWith(".local")) throw new SecurityException("拦截本机地址");
        InetAddress addr = InetAddress.getByName(host);
        if (addr.isLoopbackAddress() || addr.isSiteLocalAddress() || addr.isLinkLocalAddress() || addr.isAnyLocalAddress()) {
            throw new SecurityException("拦截内网地址");
        }
    }

    private static boolean isQuietNow(JSONObject sched, long now) {
        if (!sched.optBoolean("quietEnabled", true)) return false;
        return inTimeRange(minuteOfDay(now), parseHHMM(sched.optString("quietStart", "23:30")), parseHHMM(sched.optString("quietEnd", "07:30")));
    }

    private static boolean isInActiveWindow(JSONObject sched, long now) {
        JSONArray wins = sched.optJSONArray("activeWindows");
        if (wins == null || wins.length() == 0) return true;
        int cur = minuteOfDay(now);
        for (int i = 0; i < wins.length(); i++) {
            JSONObject w = wins.optJSONObject(i);
            if (w == null) continue;
            if (inTimeRange(cur, parseHHMM(w.optString("start", "08:30")), parseHHMM(w.optString("end", "23:00")))) return true;
        }
        return false;
    }

    static long computeNextAlarmMs(JSONObject sched, long now) {
        int interval = Math.max(15, sched.optInt("intervalMin", 90));
        long cand = now + interval * 60_000L;
        for (int i = 0; i < 96; i++) {
            if (!isQuietNow(sched, cand) && isInActiveWindow(sched, cand)) return cand;
            cand += 15 * 60_000L;
        }
        return now + interval * 60_000L;
    }

    private static int minuteOfDay(long ts) {
        Calendar cal = Calendar.getInstance();
        cal.setTimeInMillis(ts);
        return cal.get(Calendar.HOUR_OF_DAY) * 60 + cal.get(Calendar.MINUTE);
    }

    private static int parseHHMM(String s) {
        String[] p = s.trim().split(":");
        if (p.length != 2) return 0;
        try {
            return Math.max(0, Math.min(1439, Integer.parseInt(p[0]) * 60 + Integer.parseInt(p[1])));
        } catch (Exception e) {
            return 0;
        }
    }

    private static boolean inTimeRange(int cur, int start, int end) {
        if (start == end) return false;
        return start < end ? (cur >= start && cur < end) : (cur >= start || cur < end);
    }

    private static JSONObject findPersona(JSONArray arr, String pid, int idx) {
        for (int i = 0; i < arr.length(); i++) {
            JSONObject p = arr.optJSONObject(i);
            if (p != null && pid.equals(p.optString("id"))) return p;
        }
        return arr.optJSONObject(idx % arr.length());
    }

    private static JSONObject extractJsonObject(String raw) {
        if (raw == null) return null;
        String clean = raw.replaceAll("(?is)<think>[\\s\\S]*?</think>", "").trim();
        int first = clean.indexOf('{');
        int last = clean.lastIndexOf('}');
        if (first < 0 || last <= first) return null;
        try {
            return new JSONObject(clean.substring(first, last + 1));
        } catch (Exception e) {
            return null;
        }
    }

    private static Object resolvePath(Object root, String path) {
        if (path == null || path.trim().isEmpty()) return root;
        Object cur = root;
        for (String seg : path.trim().split("\\.")) {
            if (cur == null) return null;
            if (cur instanceof JSONObject) cur = ((JSONObject) cur).opt(seg);
            else if (cur instanceof JSONArray) {
                try {
                    cur = ((JSONArray) cur).opt(Integer.parseInt(seg));
                } catch (Exception e) {
                    return null;
                }
            } else return null;
        }
        return cur;
    }

    private static String pickXmlTag(String block, String tag) {
        Matcher m = Pattern.compile("<" + tag + "(?:\\s[^>]*)?>([\\s\\S]*?)</" + tag + ">", Pattern.CASE_INSENSITIVE).matcher(block);
        return m.find() ? stripHtml(m.group(1)) : "";
    }

    private static String stripHtml(String s) {
        if (s == null) return "";
        return s.replaceAll("<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>", "$1")
                .replaceAll("<[^>]+>", " ")
                .replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"").replace("&nbsp;", " ")
                .replaceAll("\\s+", " ")
                .trim();
    }

    private static String strVal(Object o) {
        return o == null || o == JSONObject.NULL ? "" : String.valueOf(o).trim();
    }

    private static String hostOf(String url) {
        try {
            return new URL(url).getHost().replaceFirst("^www\\.", "");
        } catch (Exception e) {
            return "";
        }
    }

    private static String titleFp(String title) {
        return title == null ? "" : title.toLowerCase(Locale.ROOT).replaceAll("[\\s\\p{Punct}]+", "");
    }

    private static String clip(String s, int max) {
        return s == null ? "" : (s.length() > max ? s.substring(0, max) + "…" : s);
    }

    private static Set<String> toStringSet(JSONArray arr) {
        Set<String> set = new HashSet<>();
        if (arr != null) {
            for (int i = 0; i < arr.length(); i++) {
                String v = arr.optString(i, "");
                if (!v.isEmpty()) set.add(v);
            }
        }
        return set;
    }

    private static String readStreamLimited(InputStream is, int maxBytes) throws Exception {
        if (is == null) return "";
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int total = 0;
        int n;
        while (total < maxBytes && (n = is.read(buf, 0, Math.min(buf.length, maxBytes - total))) > 0) {
            bos.write(buf, 0, n);
            total += n;
        }
        return bos.toString("UTF-8");
    }

    private static void writeTextFile(File f, String content) {
        try (FileOutputStream fos = new FileOutputStream(f)) {
            fos.write(content.getBytes(StandardCharsets.UTF_8));
        } catch (Exception ignored) {
        }
    }

    private static String readTextFile(File f) {
        try (FileInputStream fis = new FileInputStream(f)) {
            return readStreamLimited(fis, 2_000_000);
        } catch (Exception e) {
            return null;
        }
    }
}
