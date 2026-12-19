package phone.polaris.app;

import android.content.AttributionSource;
import android.content.Context;
import android.content.ContextWrapper;
import android.graphics.Bitmap;
import android.graphics.PixelFormat;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.Image;
import android.media.ImageReader;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.Looper;
import android.os.Process;
import android.util.Base64;
import android.view.Display;
import android.view.Surface;

import org.json.JSONArray;
import org.json.JSONObject;
import org.xmlpull.v1.XmlPullParser;
import org.xmlpull.v1.XmlPullParserFactory;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.StringReader;
import java.lang.reflect.Constructor;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Polaris 常驻提权守护进程（通过 `CLASSPATH=<apk> app_process / phone.polaris.app.PolarisShellDaemon` 以 uid=2000 shell 启动）：
 * - 关闭系统「无线调试」后依然常驻后台存活，直到手机重启；
 * - 仅监听 127.0.0.1 随机端口 + 一次性强随机 Token 鉴权；
 * - 持有 uid=2000 shell 权限：直接创建真正离屏隐形的 PUBLIC + TRUSTED VirtualDisplay + ImageReader（对标 scrcpy --new-display），
 *   主屏零小窗、零抢焦，支持第三方 App 后台启动（am start --display）、零闪屏截屏（ImageReader）与 FLAG_SECURE 黑屏检测。
 */
public final class PolarisShellDaemon {
    private static final Pattern BOUNDS_RE = Pattern.compile("\\[(-?\\d+),(-?\\d+)\\]\\[(-?\\d+),(-?\\d+)\\]");
    private static volatile boolean alive = true;

    // 守护进程持有的离屏系统级 VirtualDisplay + ImageReader（uid=2000 创建，完全支持第三方 App 后台启动）
    private static final Object vdLock = new Object();
    private static VirtualDisplay activeVd = null;
    private static ImageReader activeReader = null;
    private static HandlerThread frameThread = null;
    private static Handler frameHandler = null;
    private static int activeDisplayId = Display.INVALID_DISPLAY;
    private static int activeW = 0;
    private static int activeH = 0;
    private static int activeDpi = 0;
    private static final Object frameLock = new Object();
    private static Bitmap latestFrame = null;
    private static long latestFrameAt = 0L;

    /**
     * 完整对齐 scrcpy FakeContext：以 ActivityThread.systemMain().getSystemContext() 为基底，
     * 并在 Android 12+ 提供合法的 AttributionSource(SHELL_UID, "com.android.shell")，
     * 彻底解决小米 HyperOS / Android 12–16 校验 AttributionSource 拒建离屏虚拟屏的问题。
     */
    private static volatile Context cachedSystemContext = null;

    private static final class ShellFakeContext extends ContextWrapper {
        ShellFakeContext() {
            super(cachedSystemContext != null ? cachedSystemContext : obtainSystemContext());
        }
        @Override public String getPackageName() { return "com.android.shell"; }
        @Override public String getOpPackageName() { return "com.android.shell"; }
        @Override public String getAttributionTag() { return null; }
        @Override public Context getApplicationContext() { return this; }
        @Override
        public AttributionSource getAttributionSource() {
            if (Build.VERSION.SDK_INT >= 31) {
                return new AttributionSource.Builder(Process.SHELL_UID)
                        .setPackageName("com.android.shell")
                        .build();
            }
            return super.getAttributionSource();
        }
        @Override
        public int getDeviceId() {
            return 0;
        }
    }

    private static Context obtainSystemContext() {
        try {
            Class<?> atCls = Class.forName("android.app.ActivityThread");
            Object at = atCls.getMethod("systemMain").invoke(null);
            if (at != null) {
                Object ctx = atCls.getMethod("getSystemContext").invoke(at);
                if (ctx instanceof Context) return (Context) ctx;
            }
        } catch (Throwable ignored) {
        }
        return null;
    }

    public static void main(String[] args) {
        int port = 28917;
        String token = "";
        for (int i = 0; i < args.length; i++) {
            if ("--port".equals(args[i]) && i + 1 < args.length) {
                try { port = Integer.parseInt(args[++i]); } catch (Exception ignored) {}
            } else if ("--token".equals(args[i]) && i + 1 < args.length) {
                token = args[++i];
            }
        }
        if (token.length() < 16) {
            System.err.println("PolarisShellDaemon: missing or weak token");
            System.exit(2);
            return;
        }
        try {
            Looper.prepareMainLooper();
        } catch (Throwable ignored) {}
        cachedSystemContext = obtainSystemContext();

        final int bindPort = port;
        final String expectedToken = token;
        Thread serverThread = new Thread(() -> runHttpServer(bindPort, expectedToken), "PolarisDaemonHttp");
        serverThread.start();
        try {
            Looper.loop();
        } catch (Throwable ignored) {}
    }

    private static void runHttpServer(int port, String expectedToken) {
        final ExecutorService pool = Executors.newFixedThreadPool(4);
        try (ServerSocket server = new ServerSocket(port, 16, InetAddress.getByName("127.0.0.1"))) {
            try (FileOutputStream fos = new FileOutputStream("/data/local/tmp/polaris_daemon.pid")) {
                fos.write(String.valueOf(Process.myPid()).getBytes(StandardCharsets.US_ASCII));
            } catch (Exception ignored) {}
            System.out.println("POLARIS_DAEMON_READY port=" + server.getLocalPort() + " uid=" + Process.myUid() + " pid=" + Process.myPid());
            System.out.flush();
            while (alive) {
                Socket client = server.accept();
                pool.execute(() -> handleClient(client, expectedToken, server));
            }
        } catch (Throwable t) {
            System.err.println("PolarisShellDaemon fatal: " + t.getMessage());
            System.exit(1);
        } finally {
            destroyVirtualDisplay();
            pool.shutdownNow();
            System.exit(0);
        }
    }

    private static void handleClient(Socket sock, String expectedToken, ServerSocket server) {
        try {
            sock.setSoTimeout(15000);
            InputStream rawIn = new BufferedInputStream(sock.getInputStream());
            String headerBlock = readHeaderBlock(rawIn);
            if (headerBlock.isEmpty()) return;
            String[] lines = headerBlock.split("\r\n");
            if (lines.length == 0) return;
            String[] reqLine = lines[0].split(" ");
            if (reqLine.length < 2) return;
            String method = reqLine[0].toUpperCase(Locale.ROOT);
            String path = reqLine[1];
            int qIdx = path.indexOf('?');
            if (qIdx >= 0) path = path.substring(0, qIdx);

            String gotToken = "";
            int contentLen = 0;
            for (int i = 1; i < lines.length; i++) {
                int colon = lines[i].indexOf(':');
                if (colon <= 0) continue;
                String k = lines[i].substring(0, colon).trim().toLowerCase(Locale.ROOT);
                String v = lines[i].substring(colon + 1).trim();
                if ("x-polaris-token".equals(k)) gotToken = v;
                else if ("content-length".equals(k)) {
                    try { contentLen = Math.max(0, Math.min(2 * 1024 * 1024, Integer.parseInt(v))); } catch (Exception ignored) {}
                }
            }
            if (!constantTimeEquals(expectedToken, gotToken)) {
                sendJson(sock.getOutputStream(), 401, new JSONObject().put("ok", false).put("error", "unauthorized"));
                return;
            }

            byte[] bodyBytes = new byte[contentLen];
            int off = 0;
            while (off < contentLen) {
                int n = rawIn.read(bodyBytes, off, contentLen - off);
                if (n < 0) break;
                off += n;
            }
            String bodyStr = new String(bodyBytes, 0, off, StandardCharsets.UTF_8).trim();
            JSONObject reqJson = bodyStr.startsWith("{") ? new JSONObject(bodyStr) : new JSONObject();

            if ("GET".equals(method) && "/ping".equals(path)) {
                sendJson(sock.getOutputStream(), 200, new JSONObject()
                        .put("ok", true)
                        .put("uid", Process.myUid())
                        .put("pid", Process.myPid())
                        .put("vdDisplayId", activeDisplayId)
                        .put("version", 2));
                return;
            }
            if ("POST".equals(method) && "/shutdown".equals(path)) {
                destroyVirtualDisplay();
                alive = false;
                sendJson(sock.getOutputStream(), 200, new JSONObject().put("ok", true));
                try { server.close(); } catch (Exception ignored) {}
                return;
            }
            if ("POST".equals(method) && "/exec".equals(path)) {
                sendJson(sock.getOutputStream(), 200, handleExec(reqJson));
                return;
            }
            if ("POST".equals(method) && "/vd-create".equals(path)) {
                sendJson(sock.getOutputStream(), 200, handleVdCreate(reqJson));
                return;
            }
            if ("POST".equals(method) && "/vd-destroy".equals(path)) {
                destroyVirtualDisplay();
                sendJson(sock.getOutputStream(), 200, new JSONObject().put("ok", true).put("destroyed", true));
                return;
            }
            if ("POST".equals(method) && "/vd-screenshot".equals(path)) {
                sendJson(sock.getOutputStream(), 200, handleVdScreenshot(reqJson));
                return;
            }
            if ("POST".equals(method) && "/vd-tree".equals(path)) {
                sendJson(sock.getOutputStream(), 200, handleDumpTree(reqJson));
                return;
            }
            sendJson(sock.getOutputStream(), 404, new JSONObject().put("ok", false).put("error", "not_found"));
        } catch (Throwable t) {
            try {
                sendJson(sock.getOutputStream(), 500, new JSONObject().put("ok", false).put("error", String.valueOf(t.getMessage())));
            } catch (Exception ignored) {}
        } finally {
            try { sock.close(); } catch (Exception ignored) {}
        }
    }

    /** 以 uid=2000 创建真正离屏隐形的 PUBLIC + TRUSTED VirtualDisplay + ImageReader（零主屏小窗） */
    private static JSONObject handleVdCreate(JSONObject req) throws Exception {
        synchronized (vdLock) {
            if (activeVd != null && activeDisplayId != Display.INVALID_DISPLAY) {
                return new JSONObject()
                        .put("ok", true)
                        .put("displayId", activeDisplayId)
                        .put("width", activeW)
                        .put("height", activeH)
                        .put("dpi", activeDpi);
            }
            int w = Math.max(360, Math.min(1440, req.optInt("width", 720)));
            int h = Math.max(640, Math.min(2800, req.optInt("height", 1600)));
            int dpi = Math.max(160, Math.min(560, req.optInt("dpi", 280)));
            w = (w / 16) * 16;
            h = (h / 16) * 16;

            frameThread = new HandlerThread("PolarisDaemonVDFrame");
            frameThread.start();
            frameHandler = new Handler(frameThread.getLooper());
            activeReader = ImageReader.newInstance(w, h, PixelFormat.RGBA_8888, 2);
            final int capW = w;
            final int capH = h;
            activeReader.setOnImageAvailableListener(reader -> {
                Image img = null;
                try {
                    img = reader.acquireLatestImage();
                    if (img == null) return;
                    Bitmap bmp = imageToBitmap(img, capW, capH);
                    if (bmp != null) {
                        Bitmap old;
                        synchronized (frameLock) {
                            old = latestFrame;
                            latestFrame = bmp;
                            latestFrameAt = System.currentTimeMillis();
                        }
                        if (old != null && !old.isRecycled()) old.recycle();
                    }
                } catch (Throwable ignored) {
                } finally {
                    if (img != null) {
                        try { img.close(); } catch (Exception ignored) {}
                    }
                }
            }, frameHandler);

            Constructor<DisplayManager> ctor = DisplayManager.class.getDeclaredConstructor(Context.class);
            ctor.setAccessible(true);
            DisplayManager dm = ctor.newInstance(new ShellFakeContext());

            // 完整对齐 scrcpy NewDisplayCapture 阶梯 flags：先试最高权限完整标志，再逐步降级兼容各类 ROM
            int scrcpyFlags = DisplayManager.VIRTUAL_DISPLAY_FLAG_PUBLIC
                    | DisplayManager.VIRTUAL_DISPLAY_FLAG_PRESENTATION
                    | DisplayManager.VIRTUAL_DISPLAY_FLAG_OWN_CONTENT_ONLY
                    | (1 << 6)   // SUPPORTS_TOUCH
                    | (1 << 7)   // ROTATES_WITH_CONTENT
                    | (1 << 8);  // DESTROY_CONTENT_ON_REMOVAL
            if (Build.VERSION.SDK_INT >= 33) {
                scrcpyFlags |= (1 << 10) | (1 << 11) | (1 << 12) | (1 << 13); // TRUSTED | OWN_DISPLAY_GROUP | ALWAYS_UNLOCKED | TOUCH_FEEDBACK_DISABLED
            }
            if (Build.VERSION.SDK_INT >= 34) {
                scrcpyFlags |= (1 << 14) | (1 << 15); // OWN_FOCUS | DEVICE_DISPLAY_GROUP
            }
            int midFlags = DisplayManager.VIRTUAL_DISPLAY_FLAG_PUBLIC
                    | DisplayManager.VIRTUAL_DISPLAY_FLAG_OWN_CONTENT_ONLY
                    | (1 << 6) | (1 << 7) | (1 << 8) | (1 << 10);
            int basicFlags = DisplayManager.VIRTUAL_DISPLAY_FLAG_PUBLIC
                    | DisplayManager.VIRTUAL_DISPLAY_FLAG_OWN_CONTENT_ONLY;

            VirtualDisplay vd = null;
            Throwable lastErr = null;
            for (int f : new int[]{scrcpyFlags, midFlags, basicFlags}) {
                try {
                    vd = dm.createVirtualDisplay("PolarisVirtualScreen", w, h, dpi, activeReader.getSurface(), f);
                    if (vd != null && vd.getDisplay() != null) break;
                } catch (Throwable t) {
                    lastErr = t;
                }
            }
            if (vd == null || vd.getDisplay() == null) {
                destroyVirtualDisplay();
                String reason = lastErr != null ? (lastErr.getClass().getSimpleName() + ": " + lastErr.getMessage()) : "unknown";
                return new JSONObject().put("ok", false).put("error", "uid=2000 创建离屏虚拟副屏失败：" + reason);
            }
            activeVd = vd;
            activeDisplayId = vd.getDisplay().getDisplayId();
            activeW = w;
            activeH = h;
            activeDpi = dpi;
            return new JSONObject()
                    .put("ok", true)
                    .put("displayId", activeDisplayId)
                    .put("width", activeW)
                    .put("height", activeH)
                    .put("dpi", activeDpi);
        }
    }

    private static void destroyVirtualDisplay() {
        synchronized (vdLock) {
            activeDisplayId = Display.INVALID_DISPLAY;
            activeW = 0;
            activeH = 0;
            activeDpi = 0;
            if (activeVd != null) {
                try { activeVd.release(); } catch (Exception ignored) {}
                activeVd = null;
            }
            if (activeReader != null) {
                try { activeReader.close(); } catch (Exception ignored) {}
                activeReader = null;
            }
            if (frameThread != null) {
                try { frameThread.quitSafely(); } catch (Exception ignored) {}
                frameThread = null;
                frameHandler = null;
            }
            synchronized (frameLock) {
                if (latestFrame != null && !latestFrame.isRecycled()) latestFrame.recycle();
                latestFrame = null;
                latestFrameAt = 0L;
            }
        }
    }

    private static JSONObject handleVdScreenshot(JSONObject req) throws Exception {
        if (activeVd == null || activeDisplayId == Display.INVALID_DISPLAY) {
            return new JSONObject().put("ok", false).put("error", "守护进程尚未创建虚拟副屏");
        }
        int maxEdge = Math.max(320, Math.min(1080, req.optInt("maxEdge", 720)));
        int quality = Math.max(40, Math.min(92, req.optInt("quality", 68)));

        // 等待最多 1200ms 确保首帧已落盘到 ImageReader
        Bitmap copy = null;
        long deadline = System.currentTimeMillis() + 1200L;
        while (copy == null && System.currentTimeMillis() < deadline) {
            synchronized (frameLock) {
                if (latestFrame != null && !latestFrame.isRecycled()) {
                    copy = latestFrame.copy(Bitmap.Config.ARGB_8888, false);
                }
            }
            if (copy == null) {
                try { Thread.sleep(100); } catch (InterruptedException ignored) {}
            }
        }
        if (copy == null) {
            return new JSONObject().put("ok", false).put("error", "虚拟副屏尚未收到渲染帧（请先在副屏启动一个应用）");
        }
        boolean blackFrame = isMostlyBlack(copy);
        try {
            int w = copy.getWidth();
            int h = copy.getHeight();
            Bitmap scaled = copy;
            int maxDim = Math.max(w, h);
            if (maxDim > maxEdge) {
                float ratio = maxEdge / (float) maxDim;
                scaled = Bitmap.createScaledBitmap(copy, Math.max(1, Math.round(w * ratio)), Math.max(1, Math.round(h * ratio)), true);
            }
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            scaled.compress(Bitmap.CompressFormat.JPEG, quality, bos);
            String b64 = Base64.encodeToString(bos.toByteArray(), Base64.NO_WRAP);
            int sw = scaled.getWidth();
            int sh = scaled.getHeight();
            if (scaled != copy) scaled.recycle();
            return new JSONObject()
                    .put("ok", true)
                    .put("mime", "image/jpeg")
                    .put("data", b64)
                    .put("width", sw)
                    .put("height", sh)
                    .put("screenW", activeW)
                    .put("screenH", activeH)
                    .put("displayId", activeDisplayId)
                    .put("secureBlackFrame", blackFrame)
                    .put("frameAgeMs", Math.max(0L, System.currentTimeMillis() - latestFrameAt));
        } finally {
            copy.recycle();
        }
    }

    private static Bitmap imageToBitmap(Image image, int width, int height) {
        Image.Plane[] planes = image.getPlanes();
        if (planes == null || planes.length == 0) return null;
        ByteBuffer buffer = planes[0].getBuffer();
        int pixelStride = planes[0].getPixelStride();
        int rowStride = planes[0].getRowStride();
        int rowPadding = rowStride - pixelStride * width;
        Bitmap padded = Bitmap.createBitmap(width + rowPadding / Math.max(1, pixelStride), height, Bitmap.Config.ARGB_8888);
        padded.copyPixelsFromBuffer(buffer);
        if (padded.getWidth() == width && padded.getHeight() == height) return padded;
        Bitmap cropped = Bitmap.createBitmap(padded, 0, 0, width, height);
        padded.recycle();
        return cropped;
    }

    private static boolean isMostlyBlack(Bitmap bmp) {
        int w = bmp.getWidth();
        int h = bmp.getHeight();
        if (w < 16 || h < 16) return true;
        int samples = 0, dark = 0;
        int stepX = Math.max(1, w / 12);
        int stepY = Math.max(1, h / 12);
        for (int y = stepY; y < h - stepY; y += stepY) {
            for (int x = stepX; x < w - stepX; x += stepX) {
                int c = bmp.getPixel(x, y);
                int r = (c >> 16) & 0xff, g = (c >> 8) & 0xff, b = c & 0xff;
                samples++;
                if (r < 8 && g < 8 && b < 8) dark++;
            }
        }
        return samples > 0 && (dark * 100 / samples) >= 96;
    }

    private static JSONObject handleExec(JSONObject req) throws Exception {
        List<String> argv = new ArrayList<>();
        JSONArray arr = req.optJSONArray("argv");
        if (arr != null && arr.length() > 0) {
            for (int i = 0; i < arr.length(); i++) argv.add(arr.optString(i, ""));
        } else {
            String cmd = req.optString("cmd", "").trim();
            if (cmd.isEmpty()) return new JSONObject().put("ok", false).put("error", "missing cmd/argv");
            argv.add("/system/bin/sh");
            argv.add("-c");
            argv.add(cmd);
        }
        ProcessBuilder pb = new ProcessBuilder(argv);
        java.lang.Process p = pb.start();
        byte[] out = readLimited(p.getInputStream(), 2 * 1024 * 1024);
        byte[] err = readLimited(p.getErrorStream(), 256 * 1024);
        boolean finished = p.waitFor(12, TimeUnit.SECONDS);
        if (!finished) {
            p.destroyForcibly();
            return new JSONObject().put("ok", false).put("exitCode", -1).put("stdout", "").put("stderr", "命令执行超时(12s)");
        }
        int code = p.exitValue();
        return new JSONObject()
                .put("ok", code == 0)
                .put("exitCode", code)
                .put("stdout", new String(out, StandardCharsets.UTF_8).trim())
                .put("stderr", new String(err, StandardCharsets.UTF_8).trim());
    }

    private static JSONObject handleDumpTree(JSONObject req) throws Exception {
        File tmp = new File("/data/local/tmp/polaris_vd_tree.xml");
        if (tmp.exists()) tmp.delete();
        ProcessBuilder pb = new ProcessBuilder("uiautomator", "dump", "--compressed", tmp.getAbsolutePath());
        java.lang.Process p = pb.start();
        readLimited(p.getInputStream(), 32 * 1024);
        byte[] err = readLimited(p.getErrorStream(), 32 * 1024);
        boolean finished = p.waitFor(12, TimeUnit.SECONDS);
        if (!finished) {
            p.destroyForcibly();
            return new JSONObject().put("ok", false).put("error", "uiautomator dump 超时(12s)");
        }
        int code = p.exitValue();
        if (code != 0 || !tmp.isFile()) {
            return new JSONObject()
                    .put("ok", false)
                    .put("error", "uiautomator dump 失败：" + new String(err, StandardCharsets.UTF_8).trim());
        }
        byte[] xmlBytes;
        try (FileInputStream fis = new FileInputStream(tmp)) {
            xmlBytes = readLimited(fis, 1024 * 1024);
        }
        tmp.delete();
        return parseUiDumpXml(new String(xmlBytes, StandardCharsets.UTF_8));
    }

    private static JSONObject parseUiDumpXml(String xml) throws Exception {
        XmlPullParserFactory factory = XmlPullParserFactory.newInstance();
        XmlPullParser xp = factory.newPullParser();
        xp.setInput(new StringReader(xml));
        JSONArray nodes = new JSONArray();
        String pkg = "";
        int ev = xp.getEventType();
        while (ev != XmlPullParser.END_DOCUMENT && nodes.length() < 90) {
            if (ev == XmlPullParser.START_TAG && "node".equals(xp.getName())) {
                String p = safeAttr(xp, "package");
                if (pkg.isEmpty() && !p.isEmpty()) pkg = p;
                String text = safeAttr(xp, "text").trim();
                String desc = safeAttr(xp, "content-desc").trim();
                String resId = safeAttr(xp, "resource-id").trim();
                int slash = resId.indexOf('/');
                if (slash >= 0) resId = resId.substring(slash + 1);
                boolean clickable = "true".equals(safeAttr(xp, "clickable"));
                boolean editable = "true".equals(safeAttr(xp, "focusable")) && safeAttr(xp, "class").contains("EditText");
                boolean scrollable = "true".equals(safeAttr(xp, "scrollable"));
                String bounds = safeAttr(xp, "bounds");
                if (!text.isEmpty() || !desc.isEmpty() || editable || (clickable && !resId.isEmpty())) {
                    Matcher m = BOUNDS_RE.matcher(bounds);
                    if (m.find()) {
                        int l = Integer.parseInt(m.group(1));
                        int t = Integer.parseInt(m.group(2));
                        int r = Integer.parseInt(m.group(3));
                        int b = Integer.parseInt(m.group(4));
                        if (r - l > 2 && b - t > 2) {
                            JSONObject o = new JSONObject();
                            o.put("ref", nodes.length() + 1);
                            if (!text.isEmpty()) o.put("text", text.length() > 80 ? text.substring(0, 80) : text);
                            if (!desc.isEmpty()) o.put("desc", desc.length() > 80 ? desc.substring(0, 80) : desc);
                            if (!resId.isEmpty()) o.put("id", resId);
                            if (clickable) o.put("clickable", true);
                            if (editable) o.put("editable", true);
                            if (scrollable) o.put("scrollable", true);
                            o.put("cx", (l + r) / 2);
                            o.put("cy", (t + b) / 2);
                            o.put("w", r - l);
                            o.put("h", b - t);
                            nodes.put(o);
                        }
                    }
                }
            }
            ev = xp.next();
        }
        return new JSONObject()
                .put("ok", true)
                .put("package", pkg)
                .put("count", nodes.length())
                .put("nodes", nodes);
    }

    private static String safeAttr(XmlPullParser xp, String name) {
        String v = xp.getAttributeValue(null, name);
        return v == null ? "" : v;
    }

    private static String readHeaderBlock(InputStream in) throws Exception {
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        int prev3 = 0, prev2 = 0, prev1 = 0, cur;
        while ((cur = in.read()) != -1) {
            bos.write(cur);
            if (prev3 == '\r' && prev2 == '\n' && prev1 == '\r' && cur == '\n') break;
            if (bos.size() > 16384) break;
            prev3 = prev2;
            prev2 = prev1;
            prev1 = cur;
        }
        return bos.toString(StandardCharsets.ISO_8859_1.name());
    }

    private static byte[] readLimited(InputStream in, int maxBytes) throws Exception {
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        byte[] buf = new byte[4096];
        int n, total = 0;
        while ((n = in.read(buf)) > 0 && total < maxBytes) {
            bos.write(buf, 0, Math.min(n, maxBytes - total));
            total += n;
        }
        return bos.toByteArray();
    }

    private static void sendJson(OutputStream out, int code, JSONObject body) throws Exception {
        byte[] payload = body.toString().getBytes(StandardCharsets.UTF_8);
        String hdr = "HTTP/1.1 " + code + " OK\r\n"
                + "Content-Type: application/json; charset=utf-8\r\n"
                + "Content-Length: " + payload.length + "\r\n"
                + "Connection: close\r\n\r\n";
        out.write(hdr.getBytes(StandardCharsets.US_ASCII));
        out.write(payload);
        out.flush();
    }

    private static boolean constantTimeEquals(String a, String b) {
        if (a == null || b == null || a.length() != b.length()) return false;
        int diff = 0;
        for (int i = 0; i < a.length(); i++) diff |= (a.charAt(i) ^ b.charAt(i));
        return diff == 0;
    }
}
