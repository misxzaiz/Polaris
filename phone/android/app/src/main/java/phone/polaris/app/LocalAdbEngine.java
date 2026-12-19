package phone.polaris.app;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;
import android.provider.Settings;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.Locale;

/**
 * Polaris 内置免 Shizuku 本地提权引擎（Android 11+ 无线调试自激活 + app_process 常驻守护）：
 * - 首次通过系统「无线调试」+ 通知栏 RemoteInput 6 位码完成一次配对并持久化密钥；
 * - 配对后立即连接本机 `_adb-tls-connect._tcp.` 并以 uid=2000 拉起 `PolarisShellDaemon`；
 * - 守护进程拉起后，哪怕关闭「无线调试」依然常驻工作直到手机重启；
 * - 重启后无需重新配对，只需打开无线调试点「一键重连」1 秒恢复。
 */
final class LocalAdbEngine {
    private static final String PREF = "polaris_local_adb";
    private static final String KEY_PAIRED = "paired_v1";
    private static final String KEY_DAEMON_PORT = "daemon_port";
    private static final String KEY_DAEMON_TOKEN = "daemon_token";
    private static final String KEY_LAST_CONNECT_PORT = "last_connect_port";

    private static volatile LocalAdbEngine singleton = null;

    static final class ExecResult {
        final boolean ok;
        final int exitCode;
        final String stdout;
        final String stderr;

        ExecResult(boolean ok, int exitCode, String stdout, String stderr) {
            this.ok = ok;
            this.exitCode = exitCode;
            this.stdout = stdout;
            this.stderr = stderr;
        }
    }

    private final Context context;
    private final SharedPreferences prefs;
    private final AdbMdnsDiscovery mdns;
    private volatile int daemonPort = 0;
    private volatile String daemonToken = "";
    private volatile int daemonUid = -1;
    private volatile int daemonPid = -1;
    private volatile String lastError = "";
    private volatile boolean pairingGuideActive = false;

    private LocalAdbEngine(Context ctx) {
        this.context = ctx.getApplicationContext();
        this.prefs = this.context.getSharedPreferences(PREF, Context.MODE_PRIVATE);
        this.daemonPort = prefs.getInt(KEY_DAEMON_PORT, 0);
        this.daemonToken = prefs.getString(KEY_DAEMON_TOKEN, "");
        this.mdns = new AdbMdnsDiscovery(this.context, new AdbMdnsDiscovery.Listener() {
            @Override
            public void onPairingPort(int port) {
                if (pairingGuideActive) {
                    AdbPairingReceiver.showPairingNotification(context, port);
                }
            }

            @Override
            public void onConnectPort(int port) {
                prefs.edit().putInt(KEY_LAST_CONNECT_PORT, port).apply();
            }
        });
    }

    static synchronized LocalAdbEngine getInstance(Context ctx) {
        if (singleton == null) {
            singleton = new LocalAdbEngine(ctx.getApplicationContext());
        }
        return singleton;
    }

    void startDiscovery() {
        mdns.start();
    }

    void stopDiscovery() {
        pairingGuideActive = false;
        mdns.stop();
    }

    boolean isPaired() {
        return prefs.getBoolean(KEY_PAIRED, false);
    }

    boolean isDaemonAlive() {
        if (daemonPort <= 0 || daemonToken.length() < 16) return false;
        try {
            JSONObject r = daemonRequest("GET", "/ping", null, 1200);
            if (r != null && r.optBoolean("ok", false)) {
                daemonUid = r.optInt("uid", 2000);
                daemonPid = r.optInt("pid", -1);
                return true;
            }
        } catch (Exception ignored) {
        }
        return false;
    }

    /** 发带输入框的通知并直接跳转系统「开发者选项 / 无线调试」页面 */
    JSONObject startPairingGuide(Activity activity) throws Exception {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            throw new IllegalStateException("免电脑无线调试配对需要 Android 11 及以上系统");
        }
        pairingGuideActive = true;
        mdns.start();
        AdbPairingReceiver.showPairingNotification(context, mdns.getLastPairingPort());
        boolean openedSettings = false;
        try {
            Intent dev = new Intent(Settings.ACTION_APPLICATION_DEVELOPMENT_SETTINGS);
            dev.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            (activity != null ? activity : context).startActivity(dev);
            openedSettings = true;
        } catch (Exception e) {
            try {
                Intent fallback = new Intent(Settings.ACTION_SETTINGS);
                fallback.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                (activity != null ? activity : context).startActivity(fallback);
                openedSettings = true;
            } catch (Exception ignored) {}
        }
        return new JSONObject()
                .put("ok", true)
                .put("openedSettings", openedSettings)
                .put("pairingPort", mdns.getLastPairingPort())
                .put("romTip", romSpecificTip())
                .put("message", "已发送配对输入通知！请在「无线调试 → 使用配对码配对设备」看到 6 位码后直接下拉通知栏输入即可。");
    }

    /** 执行 6 位码配对，成功后立即尝试连接并启动常驻守护进程 */
    synchronized JSONObject pairAndActivate(String code, int manualPairingPort) throws Exception {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            throw new IllegalStateException("无线调试配对需要 Android 11 及以上系统");
        }
        lastError = "";
        mdns.start();
        int port = manualPairingPort > 0 ? manualPairingPort : waitForPort(true, 4500);
        if (port <= 0) {
            throw new IllegalStateException("未自动发现无线配对端口：请先打开系统的「无线调试 → 使用配对码配对设备」弹窗，或在通知栏输入「端口:6位码」");
        }
        AdbKeyStore ks = AdbKeyStore.loadOrCreate(context);
        Exception pairErr = null;
        String[] hosts = candidateHosts(mdns.getLastPairingHost());
        boolean pairedOk = false;
        for (String h : hosts) {
            try {
                AdbPairingClient.pair(h, port, code, ks);
                pairedOk = true;
                break;
            } catch (Exception e) {
                pairErr = e;
                // 若是配对码/TLS错误而非网络不可达，无需换 IP 重试
                if (!(e instanceof java.net.ConnectException) && !(e instanceof java.net.SocketTimeoutException)) {
                    break;
                }
            }
        }
        if (!pairedOk) {
            lastError = pairErr != null ? pairErr.getMessage() : "无线配对失败";
            throw pairErr != null ? pairErr : new IllegalStateException("无线配对失败");
        }
        prefs.edit().putBoolean(KEY_PAIRED, true).apply();
        pairingGuideActive = false;

        // 配对成功后顺势自动连一次连接端口并拉起常驻守护
        try {
            return connectAndStartDaemon(-1);
        } catch (Exception e) {
            lastError = e.getMessage();
            return status().put("pairedJustNow", true)
                    .put("warning", "配对已成功！请确保系统「无线调试」总开关保持打开后点「一键重连激活」（原因：" + e.getMessage() + "）。");
        }
    }

    /** 连接本机无线调试端口（或传统 5555 端口）并以 uid=2000 拉起 PolarisShellDaemon 常驻进程 */
    synchronized JSONObject connectAndStartDaemon(int manualConnectPort) throws Exception {
        lastError = "";
        if (isDaemonAlive()) {
            return status();
        }
        mdns.start();
        int port = manualConnectPort > 0 ? manualConnectPort : waitForPort(false, 4000);
        if (port <= 0) {
            int saved = prefs.getInt(KEY_LAST_CONNECT_PORT, -1);
            if (saved > 0) port = saved;
        }
        if (port <= 0) {
            throw new IllegalStateException("未发现本机无线调试连接端口：请先在系统「开发者选项 → 无线调试」打开总开关，再回来点「一键重连激活」（也可手动填写连接端口）");
        }

        AdbKeyStore ks = AdbKeyStore.loadOrCreate(context);
        AdbTlsClient adb = null;
        Exception connErr = null;
        for (String h : candidateHosts(mdns.getLastConnectHost())) {
            try {
                adb = AdbTlsClient.connect(h, port, ks, 6000);
                break;
            } catch (Exception e) {
                connErr = e;
            }
        }
        if (adb == null) {
            lastError = connErr != null ? connErr.getMessage() : "连接无线调试端口失败";
            throw connErr != null ? connErr : new IllegalStateException("连接无线调试端口失败");
        }

        try (AdbTlsClient client = adb) {
            prefs.edit().putBoolean(KEY_PAIRED, true).putInt(KEY_LAST_CONNECT_PORT, port).apply();

            int nextPort = 28910 + new SecureRandom().nextInt(900);
            String nextToken = randomHexToken(24);
            String apkPath = context.getApplicationInfo().sourceDir;

            // 使用 PID 文件精准停旧（严禁 pkill -f 误杀自身 sh），并用 trap '' HUP 脱离终端常驻运行
            String launchCmd =
                    "if [ -f /data/local/tmp/polaris_daemon.pid ]; then "
                            + "kill $(cat /data/local/tmp/polaris_daemon.pid) >/dev/null 2>&1; "
                            + "rm -f /data/local/tmp/polaris_daemon.pid; fi; "
                            + "trap '' HUP; "
                            + "(CLASSPATH='" + apkPath + "' app_process / phone.polaris.app.PolarisShellDaemon"
                            + " --port " + nextPort + " --token " + nextToken
                            + " </dev/null >/data/local/tmp/polaris_daemon.log 2>&1 &); "
                            + "echo POLARIS_LAUNCHED";
            try {
                client.execShellUntil(launchCmd, 5000, "POLARIS_LAUNCHED");
            } catch (Exception ignored) {
                // 即使流关闭稍慢，仍以实际 /ping 探活为准
            }

            daemonPort = nextPort;
            daemonToken = nextToken;
            prefs.edit().putInt(KEY_DAEMON_PORT, nextPort).putString(KEY_DAEMON_TOKEN, nextToken).apply();

            long deadline = System.currentTimeMillis() + 4500L;
            while (System.currentTimeMillis() < deadline) {
                if (isDaemonAlive()) {
                    return status();
                }
                try { Thread.sleep(200); } catch (InterruptedException ignored) {}
            }
            String log = "";
            try { log = client.execShell("cat /data/local/tmp/polaris_daemon.log", 2000).trim(); } catch (Exception ignored) {}
            String errMsg = "守护进程未能在 4.5s 内就绪" + (log.isEmpty() ? "" : ("：" + log));
            lastError = errMsg;
            throw new IllegalStateException(errMsg);
        } catch (Exception e) {
            lastError = e.getMessage();
            throw e;
        }
    }

    /** 一键本机环境自检诊断（无需反复猜错，手机上一步看清全部就绪项） */
    JSONObject diagnose() throws Exception {
        JSONArray checks = new JSONArray();
        boolean apiOk = Build.VERSION.SDK_INT >= Build.VERSION_CODES.R;
        checks.put(new JSONObject()
                .put("name", "Android 版本")
                .put("ok", apiOk)
                .put("detail", "Android " + Build.VERSION.RELEASE + " (API " + Build.VERSION.SDK_INT + ")" + (apiOk ? " ✓ 支持无线调试" : " ✕ 需 Android 11+")));

        boolean tlsExporterOk = Build.VERSION.SDK_INT >= 34;
        if (!tlsExporterOk) {
            try {
                android.net.ssl.SSLSockets.class.getMethod("exportKeyingMaterial", javax.net.ssl.SSLSocket.class, String.class, byte[].class, int.class);
                tlsExporterOk = true;
            } catch (Throwable ignored) {}
        }
        checks.put(new JSONObject()
                .put("name", "TLS 配对密钥导出")
                .put("ok", tlsExporterOk)
                .put("detail", tlsExporterOk ? "官方 SSLSockets.exportKeyingMaterial 可用 ✓" : "Android 11–13 可能受隐藏 API 限制（将尝试反射或可用 Shizuku 兼容）"));

        boolean keyOk = false;
        String keyDetail;
        try {
            AdbKeyStore ks = AdbKeyStore.loadOrCreate(context);
            ks.getCertificate().verify(ks.getCertificate().getPublicKey());
            keyOk = true;
            keyDetail = "RSA-2048 密钥与 X.509 自签证书验签通过 ✓";
        } catch (Exception e) {
            keyDetail = "密钥初始化异常：" + e.getMessage();
        }
        checks.put(new JSONObject().put("name", "本机配对证书").put("ok", keyOk).put("detail", keyDetail));

        mdns.start();
        checks.put(new JSONObject()
                .put("name", "无线调试 mDNS 发现")
                .put("ok", mdns.getLastPairingPort() > 0 || mdns.getLastConnectPort() > 0)
                .put("detail", "配对端口=" + (mdns.getLastPairingPort() > 0 ? (mdns.getLastPairingHost() + ":" + mdns.getLastPairingPort()) : "未发现")
                        + " · 连接端口=" + (mdns.getLastConnectPort() > 0 ? (mdns.getLastConnectHost() + ":" + mdns.getLastConnectPort()) : "未发现")));

        boolean alive = isDaemonAlive();
        checks.put(new JSONObject()
                .put("name", "常驻守护进程 (uid=2000)")
                .put("ok", alive)
                .put("detail", alive ? ("运行中 UID=" + daemonUid + " PID=" + daemonPid + " 端口=" + daemonPort + " ✓") : "未运行"));

        return new JSONObject()
                .put("ok", apiOk && keyOk)
                .put("checks", checks)
                .put("romTip", romSpecificTip())
                .put("lastError", lastError);
    }

    private static String[] candidateHosts(String discovered) {
        if (discovered != null && !discovered.isEmpty() && !"127.0.0.1".equals(discovered)) {
            return new String[]{discovered, "127.0.0.1"};
        }
        return new String[]{"127.0.0.1"};
    }

    ExecResult exec(String... argv) throws Exception {
        if (!isDaemonAlive()) {
            throw new IllegalStateException("内置提权守护进程未运行，请先点「一键重连」或完成无线配对");
        }
        JSONArray arr = new JSONArray();
        for (String a : argv) arr.put(a);
        JSONObject r = daemonRequest("POST", "/exec", new JSONObject().put("argv", arr), 12000);
        return new ExecResult(
                r.optBoolean("ok", false),
                r.optInt("exitCode", -1),
                r.optString("stdout", ""),
                r.optString("stderr", ""));
    }

    JSONObject dumpVirtualTree(int displayId) throws Exception {
        if (!isDaemonAlive()) {
            throw new IllegalStateException("内置提权守护进程未运行");
        }
        return daemonRequest("POST", "/vd-tree", new JSONObject().put("displayId", displayId), 12000);
    }

    JSONObject daemonCreateVirtualDisplay(int width, int height, int dpi) throws Exception {
        if (!isDaemonAlive()) throw new IllegalStateException("内置提权守护进程未运行");
        return daemonRequest("POST", "/vd-create",
                new JSONObject().put("width", width).put("height", height).put("dpi", dpi), 8000);
    }

    JSONObject daemonDestroyVirtualDisplay() throws Exception {
        if (!isDaemonAlive()) return new JSONObject().put("ok", true);
        return daemonRequest("POST", "/vd-destroy", new JSONObject(), 4000);
    }

    JSONObject daemonScreenshotVirtualDisplay(int maxEdge, int quality) throws Exception {
        if (!isDaemonAlive()) throw new IllegalStateException("内置提权守护进程未运行");
        return daemonRequest("POST", "/vd-screenshot",
                new JSONObject().put("maxEdge", maxEdge).put("quality", quality), 10000);
    }

    /** 附带福利：用 uid=2000 自动为 Polaris 自身开启无障碍服务（无需翻系统深层设置） */
    JSONObject grantSelfAccessibility() throws Exception {
        String comp = context.getPackageName() + "/" + PolarisAccessibilityService.class.getName();
        ExecResult cur = exec("settings", "get", "secure", "enabled_accessibility_services");
        String existing = cur.stdout == null ? "" : cur.stdout.trim();
        String next;
        if (existing.isEmpty() || "null".equals(existing)) next = comp;
        else if (existing.contains(comp)) next = existing;
        else next = existing + ":" + comp;
        ExecResult r1 = exec("settings", "put", "secure", "enabled_accessibility_services", next);
        ExecResult r2 = exec("settings", "put", "secure", "accessibility_enabled", "1");
        return new JSONObject()
                .put("ok", r1.ok && r2.ok)
                .put("component", comp)
                .put("message", (r1.ok && r2.ok) ? "已通过内置提权引擎自动开启无障碍服务！" : (r1.stderr + " " + r2.stderr).trim());
    }

    synchronized void stopDaemon() {
        if (daemonPort > 0 && daemonToken.length() >= 16) {
            try { daemonRequest("POST", "/shutdown", new JSONObject(), 1200); } catch (Exception ignored) {}
        }
        daemonPort = 0;
        daemonToken = "";
        daemonUid = -1;
        daemonPid = -1;
        prefs.edit().remove(KEY_DAEMON_PORT).remove(KEY_DAEMON_TOKEN).apply();
    }

    JSONObject status() throws Exception {
        boolean supported = Build.VERSION.SDK_INT >= Build.VERSION_CODES.R;
        boolean paired = isPaired();
        boolean daemonAlive = isDaemonAlive();
        if (supported && !daemonAlive) mdns.start();

        String state;
        String hint;
        if (!supported) {
            state = "unsupported";
            hint = "当前系统低于 Android 11，免电脑无线调试需 Android 11+（仍可继续使用无障碍自动让路模式）";
        } else if (daemonAlive) {
            state = "active";
            hint = "Polaris 内置提权守护运行中（UID " + daemonUid + " · 免 Shizuku），关闭无线调试后仍持续生效直到重启";
        } else if (paired) {
            state = "paired";
            hint = "已完成首次配对！打开系统「无线调试」开关后点「一键重连」即可秒级激活后台虚拟副屏";
        } else {
            state = "unpaired";
            hint = "无需安装 Shizuku：点「开始无线配对」，在系统无线调试页下拉通知栏输一次 6 位码即可永久配对";
        }

        return new JSONObject()
                .put("supported", supported)
                .put("sdkInt", Build.VERSION.SDK_INT)
                .put("paired", paired)
                .put("daemonAlive", daemonAlive)
                .put("daemonPort", daemonAlive ? daemonPort : 0)
                .put("daemonUid", daemonAlive ? daemonUid : -1)
                .put("daemonPid", daemonAlive ? daemonPid : -1)
                .put("pairingPort", mdns.getLastPairingPort())
                .put("connectPort", mdns.getLastConnectPort())
                .put("state", state)
                .put("hint", hint)
                .put("romTip", romSpecificTip())
                .put("lastError", lastError);
    }

    static String romSpecificTip() {
        String brand = (Build.BRAND + " " + Build.MANUFACTURER).toLowerCase(Locale.ROOT);
        if (brand.contains("xiaomi") || brand.contains("redmi") || brand.contains("poco")) {
            return "小米/HyperOS 提示：除「无线调试」外，请同时打开开发者选项中的「USB 调试（安全设置）」，否则系统会拦截虚拟副屏触控注入。";
        }
        if (brand.contains("oppo") || brand.contains("oneplus") || brand.contains("realme")) {
            return "OPPO/一加/realme 提示：建议打开开发者选项底部的「禁止权限监控」，可避免后台提权或注入被系统拦截。";
        }
        if (brand.contains("vivo") || brand.contains("iqoo")) {
            return "vivo/iQOO 提示：请确认开发者选项中「USB 调试（安全设置）」已开启。";
        }
        if (brand.contains("huawei") || brand.contains("honor")) {
            return "华为/荣耀提示：如发现无法后台拉起，请在开发者选项开启「仅充电模式下允许 ADB 调试」。";
        }
        return "在系统「开发者选项 → 无线调试」开启即可免电脑、免 Shizuku 激活后台虚拟副屏。";
    }

    private int waitForPort(boolean pairing, long timeoutMs) {
        long deadline = System.currentTimeMillis() + timeoutMs;
        while (System.currentTimeMillis() < deadline) {
            int p = pairing ? mdns.getLastPairingPort() : mdns.getLastConnectPort();
            if (p > 0) return p;
            try { Thread.sleep(180); } catch (InterruptedException ignored) {}
        }
        return pairing ? mdns.getLastPairingPort() : mdns.getLastConnectPort();
    }

    private JSONObject daemonRequest(String method, String path, JSONObject body, int timeoutMs) throws Exception {
        URL url = new URL("http://127.0.0.1:" + daemonPort + path);
        HttpURLConnection conn = (HttpURLConnection) url.openConnection();
        conn.setRequestMethod(method);
        conn.setConnectTimeout(timeoutMs);
        conn.setReadTimeout(timeoutMs);
        conn.setRequestProperty("X-Polaris-Token", daemonToken);
        if (body != null) {
            byte[] data = body.toString().getBytes(StandardCharsets.UTF_8);
            conn.setDoOutput(true);
            conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
            conn.setFixedLengthStreamingMode(data.length);
            try (OutputStream os = conn.getOutputStream()) {
                os.write(data);
            }
        }
        int code = conn.getResponseCode();
        InputStream in = (code >= 200 && code < 400) ? conn.getInputStream() : conn.getErrorStream();
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        if (in != null) {
            try (InputStream s = in) {
                byte[] buf = new byte[4096];
                int n;
                while ((n = s.read(buf)) > 0) bos.write(buf, 0, n);
            }
        }
        conn.disconnect();
        String txt = bos.toString(StandardCharsets.UTF_8.name()).trim();
        return txt.startsWith("{") ? new JSONObject(txt) : new JSONObject().put("ok", code >= 200 && code < 300).put("raw", txt);
    }

    private static String randomHexToken(int byteLen) {
        byte[] b = new byte[byteLen];
        new SecureRandom().nextBytes(b);
        StringBuilder sb = new StringBuilder(byteLen * 2);
        for (byte x : b) sb.append(String.format(Locale.ROOT, "%02x", x & 0xFF));
        return sb.toString();
    }
}
