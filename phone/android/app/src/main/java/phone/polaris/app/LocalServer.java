package phone.polaris.app;

import android.content.Context;
import android.content.SharedPreferences;
import android.util.Base64;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FilterOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ProtocolException;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

/**
 * 应用内的本地服务：只监听 127.0.0.1，页面由它提供，所以页面与它是同源的。
 *
 *   GET  /、/assets/*            页面（打包进 APK 的网页构建产物）
 *   GET  /~boot?k=密钥           启动入口：核对密钥后种下会话 Cookie，跳到首页
 *   POST /~relay                 把页面的网络请求转发给上游，响应原样流式送回（页面自己不发跨域请求）
 *   POST /~native/<能力>          原生能力
 *   GET  /~events?since=n        原生侧的事件（分享进来的内容、配对链接）
 *   GET  /~file/<编号>            分享进来或拍下来的文件
 *
 * 除 /~boot 外都要求带会话 Cookie。Cookie 是 HttpOnly（页面脚本读不到），别的应用也不与本应用
 * 共用 Cookie 罐，所以只有本应用的页面能调用这些接口。每次启动密钥都会换。
 *
 * 端口是固定的：浏览器存储按「协议 + 主机 + 端口」隔离，端口一变上一次保存的会话就找不到了。
 * 只有固定端口被别的程序占用时才临时换一个，并明确告知页面「这次用不上以前保存的数据」。
 */
final class LocalServer {
    private static final String TAG = "PolarisServer";
    private static final String COOKIE = "ps";

    /** 页面只信任自己这一个来源：模型输出即使被当成内容渲染，也带不走数据、跑不了外部脚本。
     *  img-src 额外放行 https:：地图卡片要加载 OSM/Esri 的公开瓦片（只是图片，不执行代码）。 */
    private static final String CSP =
            "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; "
                    + "media-src 'self' blob: data:; font-src 'self' data:; connect-src 'self'; object-src 'none'; frame-src 'self' blob:; "
                    + "base-uri 'none'; form-action 'none'; frame-ancestors 'self'";

    /** 沙箱隔离策略：用于插件 HTML 与实时 HTML 预览。opaque origin 无法碰宿主 Cookie/存储，同时允许单页内联脚本与样式。 */
    private static final String SANDBOX_CSP =
            "sandbox allow-scripts allow-forms allow-pointer-lock; default-src 'self' 'unsafe-inline' data: blob: https:; "
                    + "connect-src 'none'; object-src 'none'; base-uri 'none'";

    private static final int CONNECT_TIMEOUT_MS = 15_000;
    private static final int IDLE_TIMEOUT_MS = 75_000;
    private static final int MAX_ASSET_BYTES = 8 * 1024 * 1024;
    private static final String USER_AGENT = "PolarisPhone/3.0.0 (Android)";
    private static final Set<String> RELAY_METHODS = new HashSet<>(Arrays.asList("GET", "HEAD", "POST", "PUT", "DELETE", "OPTIONS", "PATCH"));
    /** 由连接自己管理的请求头，以及只跟请求体有关的头（改成 GET 时要去掉） */
    private static final Set<String> SKIP_REQUEST_HEADERS =
            new HashSet<>(Arrays.asList("host", "connection", "content-length", "transfer-encoding", "keep-alive", "upgrade", "te", "trailer", "proxy-connection", "expect"));
    private static final Set<String> BODY_HEADERS = new HashSet<>(Arrays.asList("content-length", "content-type", "content-encoding", "content-language", "content-location", "digest"));
    /** 不往回送的响应头：长度与连接方式由这里重新决定，Cookie 属于上游 */
    private static final Set<String> DROP_RESPONSE_HEADERS =
            new HashSet<>(Arrays.asList("content-length", "transfer-encoding", "connection", "keep-alive", "set-cookie", "alt-svc", "strict-transport-security"));

    private static final SecureRandom RANDOM = new SecureRandom();

    private final Context context;
    private final Events events;
    private final ShareFiles files;
    private final NativeActions actions;
    private final String secret;
    private ServerSocket socket;
    private ExecutorService pool;
    private volatile boolean running;
    private volatile String hostHeader = "";
    private volatile boolean stablePort = true;
    private volatile byte[] indexHtml;
    /** 同源沙箱预览文档暂存表（64 条 LRU），独立响应 SANDBOX_CSP，避免 blob/srcdoc 继承主页面 script-src 'self' 导致白屏 */
    private final Map<String, byte[]> stagedPreviews = Collections.synchronizedMap(new LinkedHashMap<String, byte[]>(64, 0.75f, true) {
        @Override
        protected boolean removeEldestEntry(Map.Entry<String, byte[]> eldest) {
            return size() > 64;
        }
    });

    LocalServer(Context context, Events events, ShareFiles files, NativeActions actions) {
        this.context = context.getApplicationContext();
        this.events = events;
        this.files = files;
        this.actions = actions;
        byte[] raw = new byte[32];
        RANDOM.nextBytes(raw);
        StringBuilder sb = new StringBuilder(64);
        for (byte b : raw) sb.append(String.format(Locale.ROOT, "%02x", b & 0xff));
        this.secret = sb.toString();
    }

    /** 启动入口的地址（只有本应用自己的 WebView 会加载它）。 */
    String bootUrl() {
        return "http://" + hostHeader + "/~boot?k=" + secret;
    }

    /** 主机与端口，例如 127.0.0.1:23456。 */
    String hostHeader() {
        return hostHeader;
    }

    /** 端口是否与以往一致；false 表示这次用不上以前保存的数据。 */
    boolean isStablePort() {
        return stablePort;
    }

    int start() throws IOException {
        SharedPreferences prefs = context.getSharedPreferences("local-server", Context.MODE_PRIVATE);
        int wanted = prefs.getInt("port", 0);
        if (wanted > 0) {
            // 应对 recreate() 或前一个进程刚退出时的短暂端口释放窗口：重试 3 次再判定冲突
            for (int attempt = 0; attempt < 3 && socket == null; attempt++) {
                try {
                    socket = bind(wanted);
                } catch (IOException e) {
                    if (attempt < 2) {
                        try {
                            Thread.sleep(150);
                        } catch (InterruptedException ie) {
                            Thread.currentThread().interrupt();
                            break;
                        }
                    } else {
                        Log.w(TAG, "固定端口 " + wanted + " 连续 3 次绑定失败，本次改用临时端口", e);
                    }
                }
            }
        }
        if (socket == null) {
            // 在 20000–29999 里挑：避开系统的临时端口段，也避开常见开发端口所在的低位区
            for (int i = 0; i < 40 && socket == null; i++) {
                int candidate = 20_000 + RANDOM.nextInt(10_000);
                if (candidate == wanted) continue;
                try {
                    socket = bind(candidate);
                } catch (IOException ignored) {
                    // 被占用，换下一个
                }
            }
            if (socket == null) socket = bind(0);
            // 只在第一次启动时同步落盘端口（用 commit 防首启即被杀丢失端口号）；固定端口被占用时不覆盖
            if (wanted == 0) prefs.edit().putInt("port", socket.getLocalPort()).commit();
        }
        stablePort = wanted == 0 || wanted == socket.getLocalPort();
        hostHeader = "127.0.0.1:" + socket.getLocalPort();
        pool = Executors.newCachedThreadPool();
        running = true;
        Thread acceptor = new Thread(this::acceptLoop, "polaris-local-server");
        acceptor.setDaemon(true);
        acceptor.start();
        Log.i(TAG, "本地服务已启动：" + hostHeader + (stablePort ? "" : "（临时端口）"));
        return socket.getLocalPort();
    }

    private static ServerSocket bind(int port) throws IOException {
        ServerSocket s = new ServerSocket();
        try {
            s.setReuseAddress(true);
            s.bind(new InetSocketAddress(InetAddress.getByAddress(new byte[]{127, 0, 0, 1}), port), 16);
            return s;
        } catch (IOException e) {
            s.close();
            throw e;
        }
    }

    void stop() {
        running = false;
        if (socket != null) {
            try {
                socket.close();
            } catch (IOException ignored) {
                // 正在关闭
            }
        }
        if (pool != null) pool.shutdownNow();
    }

    private void acceptLoop() {
        while (running) {
            final Socket client;
            try {
                client = socket.accept();
            } catch (IOException e) {
                if (running) Log.w(TAG, "接受连接失败", e);
                return;
            }
            try {
                pool.execute(() -> serve(client));
            } catch (RuntimeException e) {
                // 线程池已经关了
                try {
                    client.close();
                } catch (IOException ignored) {
                    // 已关闭
                }
                return;
            }
        }
    }

    private void serve(Socket client) {
        try (Socket s = client) {
            s.setTcpNoDelay(true);
            InputStream in = s.getInputStream();
            TapOutputStream out = new TapOutputStream(s.getOutputStream());
            while (running) {
                s.setSoTimeout(IDLE_TIMEOUT_MS);
                Http.Request req;
                try {
                    req = Http.readRequest(in);
                } catch (IOException e) {
                    return; // 空闲到点、对端断开、请求不完整：都直接收工
                }
                // 连上了却一个字节都没发就断了：页面预先建好的空闲连接被回收时就是这样，不是请求
                if (req == null) return;
                boolean again;
                try {
                    again = handle(req, out);
                } catch (IOException e) {
                    again = false; // 页面那边断开了（比如点了停止）
                } catch (RuntimeException e) {
                    // 处理请求时出了意料之外的错：记下来、断开这一条连接，应用照常运行
                    again = false;
                    Log.e(TAG, "处理请求出错：" + req.method + " " + req.path, e);
                }
                if (!again || !req.keepAlive()) return;
            }
        } catch (IOException | RuntimeException e) {
            Log.w(TAG, "连接异常", e);
        }
    }

    private boolean handle(Http.Request req, OutputStream out) throws IOException {
        if (!hostHeader.equals(req.header("host"))) return reject(out, 403, "禁止访问");
        String path = req.path;
        if (path.equals("/~boot")) return boot(req, out);
        if (path.startsWith("/~")) {
            if (!MessageDigest.isEqual(secret.getBytes(StandardCharsets.UTF_8), String.valueOf(req.cookie(COOKIE)).getBytes(StandardCharsets.UTF_8))) {
                return reject(out, 403, "缺少会话凭证");
            }
            if (path.equals("/~relay")) return relay(req, out);
            if (path.equals("/~events")) return listEvents(req, out);
            if (path.startsWith("/~native/")) return nativeCall(req, out);
            if (path.startsWith("/~file/")) return file(req, out);
            if (path.startsWith("/~recording/")) return serveRecording(req, out);
            if (path.startsWith("/~plugins/")) return servePluginAsset(req, out);
            if (path.equals("/~preview/stream.html")) return serveStreamBootstrap(req, out);
            if (path.equals("/~preview/stage")) return stagePreviewDoc(req, out);
            if (path.startsWith("/~preview/doc/")) return serveStagedPreview(req, out);
            return reject(out, 404, "没有这个接口");
        }
        return serveStatic(req, out);
    }

    private boolean boot(Http.Request req, OutputStream out) throws IOException {
        String key = req.param("k");
        boolean good = req.is("GET") && key != null
                && MessageDigest.isEqual(key.getBytes(StandardCharsets.UTF_8), secret.getBytes(StandardCharsets.UTF_8));
        if (!good) return reject(out, 403, "禁止访问");
        Http.Response r = new Http.Response()
                .status(302)
                .header("Location", "/")
                .header("Set-Cookie", COOKIE + "=" + secret + "; Path=/; HttpOnly; SameSite=Strict")
                .header("Cache-Control", "no-store")
                .header("Content-Type", "text/plain; charset=utf-8");
        Http.write(out, r, false);
        return true;
    }

    // ------------------------------------------------------------ 静态资源

    private boolean serveStatic(Http.Request req, OutputStream out) throws IOException {
        if (!(req.is("GET") || req.is("HEAD"))) return reject(out, 405, "只接受 GET");
        String rel = req.path.substring(1);
        for (String seg : rel.split("/")) {
            if (seg.equals("..") || seg.equals(".")) return reject(out, 404, "没有这个文件");
        }
        if (rel.isEmpty()) {
            rel = "index.html";
        } else if (!rel.substring(rel.lastIndexOf('/') + 1).contains(".")) {
            rel = "index.html"; // 单页应用：没有扩展名的路径一律回到首页
        }
        byte[] data;
        if (rel.equals("index.html")) {
            data = indexHtml;
            if (data == null) {
                data = readAsset("www/index.html");
                if (data == null) return reject(out, 500, "安装包里缺少页面文件");
                indexHtml = data;
            }
        } else {
            data = readAsset("www/" + rel);
            if (data == null) return reject(out, 404, "没有这个文件");
        }
        boolean hashedAsset = rel.startsWith("assets/");
        Http.Response r = new Http.Response()
                .header("Content-Type", mimeOf(rel))
                // 仅 Vite 内容哈希产物（assets/*）允许长缓存；入口页与非哈希资源（如 boot-theme.js、pet/*）
                // 禁止 HTTP 缓存，避免覆盖安装新版本 APK 后 WebView 继续加载旧版页面
                .header("Cache-Control", hashedAsset ? "public, max-age=31536000, immutable" : "no-store, no-cache, must-revalidate")
                .header("X-Content-Type-Options", "nosniff")
                .header("Referrer-Policy", "no-referrer")
                .body(data);
        if (!hashedAsset) r.header("Pragma", "no-cache");
        if (rel.endsWith(".html")) r.header("Content-Security-Policy", CSP);
        Http.write(out, r, req.is("HEAD"));
        return true;
    }

    private byte[] readAsset(String name) {
        try (InputStream in = context.getAssets().open(name)) {
            ByteArrayOutputStream buf = new ByteArrayOutputStream();
            byte[] tmp = new byte[16 * 1024];
            int n;
            while ((n = in.read(tmp)) >= 0) {
                if (buf.size() + n > MAX_ASSET_BYTES) return null;
                buf.write(tmp, 0, n);
            }
            return buf.toByteArray();
        } catch (IOException e) {
            return null;
        }
    }

    /** 托管 App 私有目录下的同源外部插件静态文件（files/plugins/<id>/<file>），严防路径穿越。 */
    private boolean servePluginAsset(Http.Request req, OutputStream out) throws IOException {
        if (!(req.is("GET") || req.is("HEAD"))) return reject(out, 405, "只接受 GET");
        String rel = req.path.substring("/~plugins/".length());
        if (rel.isEmpty() || rel.contains("..") || rel.contains("\\") || rel.startsWith("/")) {
            return reject(out, 400, "非法插件路径");
        }
        File root = new File(context.getFilesDir(), "plugins").getCanonicalFile();
        File target = new File(root, rel).getCanonicalFile();
        if (!target.getPath().startsWith(root.getPath() + File.separator) || !target.isFile()) {
            return reject(out, 404, "插件资源不存在");
        }
        if (target.length() > MAX_ASSET_BYTES) return reject(out, 413, "插件资源过大");
        ByteArrayOutputStream buf = new ByteArrayOutputStream();
        try (FileInputStream in = new FileInputStream(target)) {
            byte[] tmp = new byte[16 * 1024];
            int n;
            while ((n = in.read(tmp)) >= 0) buf.write(tmp, 0, n);
        }
        Http.Response r = new Http.Response()
                .header("Content-Type", mimeOf(target.getName()))
                .header("X-Content-Type-Options", "nosniff")
                .header("Referrer-Policy", "no-referrer")
                .body(buf.toByteArray());
        if (target.getName().endsWith(".html")) r.header("Content-Security-Policy", SANDBOX_CSP);
        Http.write(out, r, req.is("HEAD"));
        return true;
    }

    /** 流式 HTML 实时预览的沙箱引导页（DOMParser 全文 morph + MessageChannel 合帧 + ready 握手）。 */
    private boolean serveStreamBootstrap(Http.Request req, OutputStream out) throws IOException {
        if (!(req.is("GET") || req.is("HEAD"))) return reject(out, 405, "只接受 GET");
        String html = "<!doctype html><html><head><meta charset='utf-8'><meta name='viewport' content='width=device-width,initial-scale=1'>"
                + "<style>html,body{margin:0;padding:0;font-family:system-ui,-apple-system,sans-serif;}</style></head><body>"
                + "<script>(function(){"
                + "var full='',lastHead='',lastBody='',scheduled=false,follow=true,takeOverUntil=0;"
                + "var ch=new MessageChannel();"
                + "ch.port1.onmessage=function(){scheduled=false;render();};"
                + "function schedule(){if(!scheduled){scheduled=true;ch.port2.postMessage(0);}}"
                + "function render(){try{var doc=new DOMParser().parseFromString(full,'text/html');"
                + "var nh=doc.head?doc.head.innerHTML:'';if(nh!==lastHead){lastHead=nh;document.head.innerHTML=nh;}"
                + "var nb=doc.body?doc.body.innerHTML:'';if(nb!==lastBody){lastBody=nb;document.body.innerHTML=nb;}"
                + "var h=Math.max(document.documentElement.scrollHeight,document.body?document.body.scrollHeight:0);"
                + "parent.postMessage({type:'pp:stream-height',h:h},'*');"
                + "if(follow&&Date.now()>takeOverUntil)window.scrollTo(0,document.documentElement.scrollHeight);"
                + "}catch(e){}}"
                + "function pause(){takeOverUntil=Date.now()+600;if(follow){follow=false;parent.postMessage({type:'pp:stream-follow',on:false},'*');}}"
                + "window.addEventListener('wheel',pause,{passive:true});"
                + "window.addEventListener('touchstart',pause,{passive:true});"
                + "window.addEventListener('message',function(e){var d=e.data;if(!d||typeof d!=='object')return;"
                + "if(d.type==='pp:stream-set'){full=String(d.html||'');schedule();}"
                + "else if(d.type==='pp:stream-chunk'){full+=String(d.html||'');schedule();}"
                + "else if(d.type==='pp:stream-follow-bottom'){follow=true;takeOverUntil=0;window.scrollTo(0,document.documentElement.scrollHeight);parent.postMessage({type:'pp:stream-follow',on:true},'*');}"
                + "});"
                + "parent.postMessage({type:'pp:stream-ready'},'*');"
                + "})();</script></body></html>";
        Http.Response r = new Http.Response()
                .header("Content-Type", "text/html; charset=utf-8")
                .header("Content-Security-Policy", SANDBOX_CSP)
                .header("Cache-Control", "no-store")
                .body(html.getBytes(StandardCharsets.UTF_8));
        Http.write(out, r, req.is("HEAD"));
        return true;
    }

    /** 暂存沙箱 HTML 文档并返回同源 URL，供终态 HTML 预览与插件面板独立下发 SANDBOX_CSP，彻底杜绝 blob/srcdoc 继承主页面 CSP 白屏 */
    private boolean stagePreviewDoc(Http.Request req, OutputStream out) throws IOException {
        if (!req.is("POST")) return reject(out, 405, "只接受 POST");
        byte[] body = req.body;
        if (body == null || body.length == 0) return reject(out, 400, "内容为空");
        if (body.length > 4 * 1024 * 1024) return reject(out, 413, "预览内容过大");
        byte[] rand = new byte[12];
        RANDOM.nextBytes(rand);
        StringBuilder sb = new StringBuilder(24);
        for (byte b : rand) sb.append(String.format(Locale.ROOT, "%02x", b & 0xff));
        String id = sb.toString();
        stagedPreviews.put(id, body);
        try {
            JSONObject resp = new JSONObject();
            resp.put("ok", true);
            resp.put("id", id);
            resp.put("url", "/~preview/doc/" + id);
            Http.write(out, Http.Response.json(200, resp.toString()), false);
        } catch (JSONException e) {
            return reject(out, 500, "JSON 编码失败");
        }
        return true;
    }

    private boolean serveStagedPreview(Http.Request req, OutputStream out) throws IOException {
        if (!(req.is("GET") || req.is("HEAD"))) return reject(out, 405, "只接受 GET");
        String id = req.path.substring("/~preview/doc/".length());
        byte[] body = stagedPreviews.get(id);
        if (body == null) return reject(out, 404, "预览文档不存在或已过期");
        Http.Response r = new Http.Response()
                .header("Content-Type", "text/html; charset=utf-8")
                .header("Content-Security-Policy", SANDBOX_CSP)
                .header("X-Content-Type-Options", "nosniff")
                .header("Referrer-Policy", "no-referrer")
                .header("Cache-Control", "no-store")
                .body(body);
        Http.write(out, r, req.is("HEAD"));
        return true;
    }

    private static String mimeOf(String name) {
        String ext = name.substring(name.lastIndexOf('.') + 1).toLowerCase(Locale.ROOT);
        switch (ext) {
            case "html": return "text/html; charset=utf-8";
            case "js":
            case "mjs": return "text/javascript; charset=utf-8";
            case "css": return "text/css; charset=utf-8";
            case "json":
            case "map": return "application/json; charset=utf-8";
            case "svg": return "image/svg+xml";
            case "png": return "image/png";
            case "jpg":
            case "jpeg": return "image/jpeg";
            case "webp": return "image/webp";
            case "gif": return "image/gif";
            case "ico": return "image/x-icon";
            case "woff": return "font/woff";
            case "woff2": return "font/woff2";
            case "txt": return "text/plain; charset=utf-8";
            default: return "application/octet-stream";
        }
    }

    // ------------------------------------------------------------ 事件与文件

    private boolean listEvents(Http.Request req, OutputStream out) throws IOException {
        if (!(req.is("GET") || req.is("HEAD"))) return reject(out, 405, "只接受 GET");
        int since = 0;
        String s = req.param("since");
        if (s != null) {
            try {
                since = Integer.parseInt(s.trim());
            } catch (NumberFormatException ignored) {
                since = 0;
            }
        }
        // 页面记得的纪元和这次不一样：原生服务重启过，号数从头算，从头给
        if (!events.epoch.equals(req.param("epoch"))) since = 0;
        Http.write(out, Http.Response.ok(events.since(since).toString()), req.is("HEAD"));
        return true;
    }

    private boolean file(Http.Request req, OutputStream out) throws IOException {
        File f = files.get(req.path.substring("/~file/".length()));
        if (f == null || !f.isFile()) return reject(out, 404, "文件不存在（可能已被系统清理）");
        Http.Response r = new Http.Response()
                .header("Content-Type", "application/octet-stream")
                .header("Cache-Control", "no-store")
                .stream(new FileInputStream(f), f.length());
        Http.write(out, r, req.is("HEAD"));
        return true;
    }

    /** 录屏作品流式回放（支持 HTTP Range 206 进度条拖拽）与 SRT 字幕直出 */
    private boolean serveRecording(Http.Request req, OutputStream out) throws IOException {
        if (!(req.is("GET") || req.is("HEAD"))) return reject(out, 405, "只接受 GET");
        String rest = req.path.substring("/~recording/".length());
        if (rest.endsWith("/srt")) {
            String id = rest.substring(0, rest.length() - 4);
            if (!PolarisScreenRecordService.isSafeId(id)) return reject(out, 400, "非法录屏编号");
            String srt = PolarisScreenRecordService.buildSrtText(context, id);
            byte[] bytes = srt.getBytes(StandardCharsets.UTF_8);
            Http.Response r = new Http.Response()
                    .header("Content-Type", "text/plain; charset=utf-8")
                    .header("Content-Disposition", "attachment; filename=\"" + id + ".srt\"")
                    .header("Cache-Control", "no-store")
                    .body(bytes);
            Http.write(out, r, req.is("HEAD"));
            return true;
        }

        File mp4 = PolarisScreenRecordService.findVideoFile(context, rest);
        if (mp4 == null || !mp4.isFile()) return reject(out, 404, "录屏文件不存在");
        long total = mp4.length();
        String rangeHeader = req.header("range");
        long start = 0L;
        long end = total - 1L;
        boolean partial = false;

        if (rangeHeader != null && rangeHeader.startsWith("bytes=")) {
            String spec = rangeHeader.substring(6).split(",")[0].trim();
            int dash = spec.indexOf('-');
            try {
                if (dash == 0) {
                    long suffix = Long.parseLong(spec.substring(1));
                    start = Math.max(0L, total - suffix);
                } else if (dash > 0) {
                    start = Long.parseLong(spec.substring(0, dash));
                    if (dash + 1 < spec.length()) {
                        end = Long.parseLong(spec.substring(dash + 1));
                    }
                }
                if (start < 0 || start >= total || end < start) {
                    Http.Response r416 = new Http.Response()
                            .status(416)
                            .header("Content-Range", "bytes */" + total)
                            .header("Content-Type", "text/plain; charset=utf-8")
                            .body("Range Not Satisfiable".getBytes(StandardCharsets.UTF_8));
                    Http.write(out, r416, req.is("HEAD"));
                    return true;
                }
                end = Math.min(end, total - 1L);
                partial = true;
            } catch (NumberFormatException ignored) {
                start = 0L;
                end = total - 1L;
                partial = false;
            }
        }

        long contentLen = Math.max(0L, end - start + 1L);
        FileInputStream fis = new FileInputStream(mp4);
        if (start > 0) {
            long toSkip = start;
            while (toSkip > 0) {
                long skipped = fis.skip(toSkip);
                if (skipped <= 0) break;
                toSkip -= skipped;
            }
        }
        InputStream bounded = new BoundedInputStream(fis, contentLen);
        Http.Response r = new Http.Response()
                .status(partial ? 206 : 200)
                .header("Content-Type", "video/mp4")
                .header("Accept-Ranges", "bytes")
                .header("Cache-Control", "no-store")
                .stream(bounded, contentLen);
        if (partial) {
            r.header("Content-Range", "bytes " + start + "-" + end + "/" + total);
        }
        Http.write(out, r, req.is("HEAD"));
        return true;
    }

    private static final class BoundedInputStream extends InputStream {
        private final InputStream in;
        private long remaining;

        BoundedInputStream(InputStream in, long limit) {
            this.in = in;
            this.remaining = Math.max(0L, limit);
        }

        @Override
        public int read() throws IOException {
            if (remaining <= 0) return -1;
            int b = in.read();
            if (b >= 0) remaining--;
            return b;
        }

        @Override
        public int read(byte[] b, int off, int len) throws IOException {
            if (remaining <= 0) return -1;
            int toRead = (int) Math.min(len, remaining);
            int n = in.read(b, off, toRead);
            if (n > 0) remaining -= n;
            return n;
        }

        @Override
        public void close() throws IOException {
            in.close();
        }
    }

    // ------------------------------------------------------------ 原生能力

    private boolean nativeCall(Http.Request req, final OutputStream out) throws IOException {
        if (!req.is("POST")) return reject(out, 405, "只接受 POST");
        final String action = req.path.substring("/~native/".length());
        JSONObject args;
        try {
            args = new JSONObject(new String(req.body, StandardCharsets.UTF_8));
        } catch (JSONException e) {
            args = new JSONObject(); // 空请求体或不是对象：按无参数处理
        }
        final CountDownLatch done = new CountDownLatch(1);
        try {
            actions.handle(action, args, new NativeActions.Callback() {
                @Override
                public void ok(JSONObject data) {
                    reply(out, done, Http.Response.ok(data == null ? "null" : data.toString()));
                }

                @Override
                public void fail(String code, String message) {
                    reply(out, done, Http.Response.fail(code, message));
                }
            });
        } catch (RuntimeException e) {
            // 能力自己抛出了没接住的异常：如实告诉页面，不让应用崩溃
            Log.e(TAG, "原生能力出错：" + action, e);
            reply(out, done, Http.Response.fail(NativeActions.FAILED, "操作失败：" + e.getMessage()));
        }
        try {
            // 等能力执行完（有的要等用户操作，比如说话、拍照），这期间本连接不做别的事
            if (done.await(15, TimeUnit.MINUTES)) return true;
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return false;
        }
        reply(out, done, Http.Response.fail("timeout", "操作等待太久，已放弃"));
        return true;
    }

    /**
     * 把原生能力的回复写回连接，只认第一次。
     * 一律换到后台线程再写：界面相关的动作是在主线程回调的，而主线程上不允许做网络读写。
     */
    private void reply(final OutputStream out, final CountDownLatch done, final Http.Response r) {
        try {
            pool.execute(
                    () -> {
                        synchronized (out) {
                            if (done.getCount() == 0) return;
                            done.countDown();
                            try {
                                Http.write(out, r, false);
                            } catch (IOException ignored) {
                                // 页面已经不要这个结果了
                            }
                        }
                    });
        } catch (RuntimeException e) {
            done.countDown(); // 服务正在关闭
        }
    }

    // ------------------------------------------------------------ 网络中继

    private boolean relay(Http.Request req, OutputStream out) throws IOException {
        if (!req.is("POST")) return reject(out, 405, "只接受 POST");
        JSONObject j;
        try {
            j = new JSONObject(new String(req.body, StandardCharsets.UTF_8));
        } catch (JSONException e) {
            return reject(out, 400, "中继请求不是合法的 JSON");
        }
        String url = j.optString("url", "");
        String method = j.optString("method", "GET").toUpperCase(Locale.ROOT);
        String body = j.isNull("body") ? null : j.optString("body", null);
        String bodyBase64 = j.isNull("bodyBase64") ? null : j.optString("bodyBase64", null);
        JSONObject headers = j.optJSONObject("headers");
        // timeoutMs <= 0 表示不限制读取超时（适配本地小模型长推理与生图）；> 0 时按用户设置生效
        int rawTimeout = j.optInt("timeoutMs", 0);
        int timeoutMs = rawTimeout <= 0 ? 0 : Math.max(1_000, rawTimeout);
        if (!(url.startsWith("http://") || url.startsWith("https://"))) return reject(out, 400, "只支持 http 和 https 地址");
        if (!RELAY_METHODS.contains(method)) return reject(out, 400, "不支持这种请求方法");

        byte[] reqBytes = null;
        if (bodyBase64 != null && !bodyBase64.isEmpty()) {
            try {
                reqBytes = Base64.decode(bodyBase64, Base64.DEFAULT);
            } catch (IllegalArgumentException e) {
                return reject(out, 400, "bodyBase64 格式无效");
            }
        } else if (body != null) {
            reqBytes = body.getBytes(StandardCharsets.UTF_8);
        }

        HttpURLConnection c = null;
        try {
            c = send(new URL(url), method, headers, reqBytes, timeoutMs);
            Http.Response r = new Http.Response().status(c.getResponseCode());
            for (Map.Entry<String, List<String>> h : c.getHeaderFields().entrySet()) {
                String name = h.getKey();
                if (name == null || DROP_RESPONSE_HEADERS.contains(name.toLowerCase(Locale.ROOT))) continue;
                for (String v : h.getValue()) {
                    if (v != null) r.header(name, v);
                }
            }
            r.stream(c.getResponseCode() >= 400 ? c.getErrorStream() : c.getInputStream(), c.getContentLengthLong());
            Http.write(out, r, false);
            c.disconnect();
            return !r.isChunked();
        } catch (IOException e) {
            if (c != null) c.disconnect();
            if (sent(out)) {
                // 页面那边断开了（用户点了停止），或者上游中途断掉：剩下的内容不读了，直接断开。
                // 这是正常会发生的事（尤其点停止时），不是故障，所以只记一条普通日志
                Log.i(TAG, "中继中断：" + e);
                return false;
            }
            return relayError(out, describeNetworkError(e));
        } catch (IllegalArgumentException e) {
            if (c != null) c.disconnect();
            return relayError(out, "请求头不合法（检查一下 API Key 等设置里有没有多余的字符）：" + e.getMessage());
        }
    }

    /** 已经有内容真正写进连接了（出错时不能再改口换成一条错误响应）。 */
    private static boolean sent(OutputStream out) {
        return out instanceof TapOutputStream && ((TapOutputStream) out).touched;
    }

    private HttpURLConnection send(URL target, String method, JSONObject headers, byte[] body, int timeoutMs) throws IOException {
        for (int hop = 0; ; hop++) {
            HttpURLConnection c = (HttpURLConnection) target.openConnection();
            boolean keep = false;
            try {
                c.setInstanceFollowRedirects(false);
                c.setConnectTimeout(CONNECT_TIMEOUT_MS);
                c.setReadTimeout(timeoutMs);
                try {
                    c.setRequestMethod(method);
                } catch (ProtocolException e) {
                    throw new IOException("不支持这种请求方法：" + method);
                }
                applyHeaders(c, headers);
                if (body != null) {
                    c.setDoOutput(true);
                    c.setFixedLengthStreamingMode(body.length);
                    try (OutputStream os = c.getOutputStream()) {
                        os.write(body);
                    }
                }
                int code = c.getResponseCode();
                String location = c.getHeaderField("Location");
                // 自己处理跳转：底层实现不跟「http → https」这种跨协议跳转
                if (code < 300 || code >= 400 || location == null || hop >= 5) {
                    keep = true;
                    return c;
                }
                target = new URL(target, location);
                // 浏览器的规矩：303，以及带请求体的请求遇到 301/302，改成不带请求体的 GET
                if (code == 303 || ((code == 301 || code == 302) && !method.equals("GET") && !method.equals("HEAD"))) {
                    method = "GET";
                    body = null;
                    headers = withoutBodyHeaders(headers);
                }
            } finally {
                if (!keep) c.disconnect();
            }
        }
    }

    private static void applyHeaders(HttpURLConnection c, JSONObject headers) {
        boolean hasUa = false;
        boolean hasEncoding = false;
        Iterator<String> keys = headers == null ? Collections.<String>emptyIterator() : headers.keys();
        while (keys.hasNext()) {
            String k = keys.next();
            if (k.isEmpty() || headers.isNull(k)) continue;
            String v = headers.optString(k, null);
            if (v == null) continue;
            String lk = k.toLowerCase(Locale.ROOT);
            if (SKIP_REQUEST_HEADERS.contains(lk)) continue;
            if (lk.equals("user-agent")) hasUa = true;
            else if (lk.equals("accept-encoding")) hasEncoding = true;
            c.setRequestProperty(k, v);
        }
        if (!hasUa) c.setRequestProperty("User-Agent", USER_AGENT);
        // 不让底层偷偷协商压缩又偷偷解压：字节原样中继，头部才对得上
        if (!hasEncoding) c.setRequestProperty("Accept-Encoding", "identity");
    }

    private static JSONObject withoutBodyHeaders(JSONObject headers) {
        JSONObject out = new JSONObject();
        if (headers == null) return out;
        try {
            Iterator<String> keys = headers.keys();
            while (keys.hasNext()) {
                String k = keys.next();
                if (!BODY_HEADERS.contains(k.toLowerCase(Locale.ROOT))) out.put(k, headers.opt(k));
            }
        } catch (JSONException e) {
            return null; // 只可能是无法编码的数值：那就不带请求头了
        }
        return out;
    }

    private static String describeNetworkError(IOException e) {
        String msg = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
        if (e instanceof SocketTimeoutException) return "请求超时：对方在限定时间内没有响应完。";
        if (e instanceof java.net.UnknownHostException) return "域名解析失败（" + msg + "）。检查一下地址有没有写错，或者手机是不是没联网。";
        if (e instanceof java.net.ConnectException) return "连不上对方（" + msg + "）。确认地址和端口是否正确、对方是否开着，以及手机和它是否在同一个网络。";
        if (e instanceof javax.net.ssl.SSLException) return "安全连接失败：" + msg;
        return "网络请求失败：" + msg;
    }

    // ------------------------------------------------------------ 小工具

    private static boolean reject(OutputStream out, int status, String message) throws IOException {
        Http.write(out, Http.Response.error(status, message), false);
        return true;
    }

    /** 中继自己出事时用这个状态码，避开上游可能返回的常规状态码；页面按约定识别它。 */
    private static boolean relayError(OutputStream out, String message) throws IOException {
        Http.write(out, Http.Response.json(580, "{\"error\":" + Http.quote(message) + "}"), false);
        return true;
    }

    /** 记录「有没有真的往连接里写过东西」，用来判断出错时还能不能改回一条错误响应。 */
    private static final class TapOutputStream extends FilterOutputStream {
        volatile boolean touched;

        TapOutputStream(OutputStream o) {
            super(o);
        }

        @Override
        public void write(int b) throws IOException {
            touched = true;
            out.write(b);
        }

        @Override
        public void write(byte[] b, int off, int len) throws IOException {
            touched = true;
            out.write(b, off, len);
        }
    }
}
