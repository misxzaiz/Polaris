package com.polarislite.app;

import android.app.DownloadManager;
import android.Manifest;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.net.Uri;
import android.os.Environment;
import android.view.Window;
import android.webkit.GeolocationPermissions;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.util.ArrayDeque;
import java.util.Deque;
import androidx.activity.OnBackPressedCallback;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebViewClient;

/**
 * polaris-lite Android 壳（Capacitor）。
 *
 * 连接模型（docs/mobile-plan.md §5/§10）：
 * - APK 内嵌 dist 是「壳资产」，lite 的会话/AI/工具全在**电脑服务端**；
 * - 首启由用户输入电脑地址，原生存 SharedPreferences(plite.server.url) 并把 WebView
 *   切到该地址——页面以电脑为源，同源 cookie/fetch 全部正确；
 * - 时序关键：Bridge 的构造（load()）内部会 loadWebView() 加载 https://localhost，
 *   此时才启动 localServer。**不得在 onCreate 抢跑 loadUrl**——那会打到尚未监听的
 *   localServer 上（ERR_CONNECTION_REFUSED）。切源在 onResume（bridge 就绪后）执行。
 * - 引导页 = 内嵌 index.html 的引导层（仅 https://localhost 源渲染），用户提交经
 *   plite://set-server?u=<addr> 由下方 WebViewClient 拦截回原生侧。
 *
 * 外链纪律（2026-11-23 外链/返回修复）：
 * - capacitor.config.json 的 server.allowNavigation 已白名单化（localhost/127.0.0.1）。
 *   但页面实际源是「用户输入的电脑地址」，Bridge.appUrl 固定是 https://localhost，
 *   launchIntent 的同源判定对不上；且 setServerBasePath 只换本地服务器目录、不更新
 *   appUrl，不能拿来切源。因此这里用**自判定 client**：以当前 serverUrl 为同源基准，
 *   同源(或 plite:/data:/blob:)交 WebView 正常加载，跨源 http/https 抛系统浏览器——
 *   语义与 Bridge.launchIntent 一致，只是同源基准改为动态 serverUrl。
 * - 资源拦截不能丢：shouldInterceptRequest 委托回 BridgeWebViewClient（本地服务器
 *   资产 + JS 注入 + CapacitorHttp 代理都挂在它上面）。
 *
 * 返回键：OnBackPressedDispatcher 里先给 WebView 回退机会（SPA 内 history），
 * 不可回退才走默认退出。
 *
 * 状态栏：沉浸式全屏（2026-12-02 复刻 Polaris 方案重启）——四件套：
 * setDecorFitsSystemWindows(false) + 透明系统栏 + insetsController.hide(systemBars)
 * + BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE（下拉临时显示、松手自动收起）。
 * 兜底：onWindowFocusChanged 每次重申（旧版三通道在国产 ROM 上被窗口焦点周期
 * 重置后回退；这次钩子挂在焦点回调上对症，且补上 Polaris 特有的 SWIPE 行为与
 * edge-to-edge，见 docs/apk-release-guide.md 坑#7 的历史教训）。
 */
public class MainActivity extends BridgeActivity {

    public static final String PREFS = "plite.server";
    public static final String KEY_URL = "url";
    /** 标记本次进程已挂引导拦截（防 onResume 多次重复 setWebViewClient） */
    private boolean bootstrapHooked = false;
    /** 标记本次进程已挂返回键拦截（onCreate 一次） */
    private boolean backHooked = false;
    /** 标记定位 ChromeClient 已包挂（onResume 一次） */
    private boolean geoChromeHooked = false;
    /** 定位运行时权限申请器（onCreate 注册一次；0.4.3） */
    private ActivityResultLauncher<String[]> locationPermissionLauncher = null;
    /** 待授权的 WebView 定位回调（onGeolocationPermissionsShowPrompt 暂存，授权结果回来后调用；0.4.3） */
    private GeolocationPermissions.Callback pendingGeoCallback = null;
    private String pendingGeoOrigin = null;
    /** 当前电脑源（连接档），作为外链同源判定基准；null = 引导档（localhost 内嵌页） */
    private volatile String currentServerUrl = null;
    /** 原生能力桥（剪贴板代读等）；须在页面加载前挂到 WebView 上 */
    private PolarisNative nativeBridge = null;

    @Override
    public void onCreate(android.os.Bundle savedInstanceState) {
        // 沉浸式全屏①：edge-to-edge（内容绘制到系统栏后面）+ 透明系统栏。
        // 必须在 super.onCreate 前设 decorFitsSystemWindows（Polaris 同款顺序）。
        Window window = getWindow();
        WindowCompat.setDecorFitsSystemWindows(window, false);
        window.setStatusBarColor(Color.TRANSPARENT);
        window.setNavigationBarColor(Color.TRANSPARENT);
        super.onCreate(savedInstanceState);
        // 沉浸式全屏②：默认隐藏系统栏，下拉临时显示、松手自动收起（SWIPE 行为）
        applyImmersive(window);
        // 原生能力桥（2026-12-06）：必须在**页面加载之前**挂上——addJavascriptInterface
        // 只对「之后加载的页面」生效。super.onCreate 返回时 Bridge 已建好 WebView，
        // 而切到电脑源的 loadUrl 发生在其后的 onResume，顺序正好。
        // 背景与安全模型见 PolarisNative（安卓 WebView 的网页剪贴板读取恒被拒，只能原生代读）。
        if (getBridge() != null && getBridge().getWebView() != null) {
            nativeBridge = new PolarisNative(this);
            getBridge().getWebView().addJavascriptInterface(nativeBridge, PolarisNative.JS_NAME);
        }
        // 定位权限（0.4.3）：注册申请器 + 启动即申请（原生桥直读用）。
        // 背景：WebView 的 Geolocation 授权会丢且不再弹窗（2026-12-06 实测），
        // 壳侧持权限 + 原生 LocationManager 直读才是稳定链路。
        locationPermissionLauncher = registerForActivityResult(
            new ActivityResultContracts.RequestMultiplePermissions(), result -> {
                boolean granted = Boolean.TRUE.equals(result.get(Manifest.permission.ACCESS_FINE_LOCATION))
                    || Boolean.TRUE.equals(result.get(Manifest.permission.ACCESS_COARSE_LOCATION));
                // 若有挂起的 WebView 定位回调（网页 API 链路），一并转达
                GeolocationPermissions.Callback cb = pendingGeoCallback;
                pendingGeoCallback = null;
                if (cb != null) cb.invoke(pendingGeoOrigin != null ? pendingGeoOrigin : "", granted, false);
            });
        if (nativeBridge == null || !nativeBridge.hasLocationPermission()) {
            try {
                locationPermissionLauncher.launch(new String[]{
                    Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION});
            } catch (Exception ignored) { /* 极早期注册未就绪等，onResume 兜底再试 */ }
        }
        if (!backHooked) {
            backHooked = true;
            // 硬件返回键：WebView 能回退（SPA 内部 history）就先回退页面，
            // 否则交还系统默认（退出 Activity）。浮层关闭由 JS 侧 history 防御承接。
            getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
                @Override
                public void handleOnBackPressed() {
                    WebView webView = getBridge() != null ? getBridge().getWebView() : null;
                    if (webView != null && webView.canGoBack()) {
                        webView.goBack();
                    } else {
                        setEnabled(false);
                        getOnBackPressedDispatcher().onBackPressed();
                        setEnabled(true);
                    }
                }
            });
        }
    }

    @Override
    public void onResume() {
        super.onResume();
        // 沉浸式全屏③：onResume 重申（切后台回来系统栏会复显，Polaris 同款）
        applyImmersive(getWindow());
        if (getBridge() == null) return; // bridge 未就绪（极早生命周期），下次 onResume 再试

        SharedPreferences prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        String serverUrl = prefs.getString(KEY_URL, "");
        WebView webView = getBridge().getWebView();

        if (serverUrl != null && !serverUrl.isEmpty()) {
            // 已配置：经壳内 127.0.0.1 反代进电脑源（localhost = 安全上下文，剪贴板/定位解锁）。
            // 代理失败（极端）回退直连。每次 onResume 幂等——已在目标源则不重复加载
            currentServerUrl = serverUrl;
            String target = proxiedUrl(webView, serverUrl);
            String current = webView.getUrl();
            if (current == null || !current.startsWith(target)) {
                webView.loadUrl(target, java.util.Collections.emptyMap());
            }
            hookClientOnce(webView);
            hookGeoChromeClientOnce(webView);
        } else if (!bootstrapHooked) {
            // 未配置：落在内嵌引导页（https://localhost），同样挂统一 client 拦 plite://
            hookClientOnce(webView);
        }
    }

    /**
     * 定位授权转发（0.4.3，只挂一次）：Bridge.onCreate 尾部会 setWebChromeClient
     * (BridgeWebChromeClient)，故必须在 onResume（Bridge 就绪后）包一层而非 onCreate 抢挂。
     * 已持系统权限直接放行；无权限则申请、结果回来再答复网页。原生桥直读不依赖此链路，
     * 这条只服务网页 navigator.geolocation 兜底链。
     */
    private void hookGeoChromeClientOnce(WebView webView) {
        if (geoChromeHooked) return;
        geoChromeHooked = true;
        android.webkit.WebChromeClient current = webView.getWebChromeClient();
        webView.setWebChromeClient(new android.webkit.WebChromeClient() {
            @Override
            public void onGeolocationPermissionsShowPrompt(String origin, GeolocationPermissions.Callback callback) {
                if (nativeBridge != null && nativeBridge.hasLocationPermission()) {
                    callback.invoke(origin, true, false); // 壳已持权限，网页定位直接放行
                    return;
                }
                pendingGeoCallback = callback;
                pendingGeoOrigin = origin;
                try {
                    locationPermissionLauncher.launch(new String[]{
                        Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION});
                } catch (Exception e) {
                    pendingGeoCallback = null;
                    callback.invoke(origin, false, false);
                }
            }
            // 其余（文件选择/相机/全屏等）委托回原 Capacitor client，防能力退化
            @Override
            public boolean onShowFileChooser(WebView view, android.webkit.ValueCallback<Uri[]> cb,
                                             android.webkit.WebChromeClient.FileChooserParams params) {
                return current != null && current.onShowFileChooser(view, cb, params);
            }

            // app-doctor 二期（2026-12-07）：控制台错误镜像进排障管道。
            // 只收数转发给 JS 层（window.__appDoctorPush），原生不直接发 HTTP——
            // 上报策略改在网页插件里，壳不需要重打包。ERROR/WARN 级才收，debug/info 太吵。
            @Override
            public boolean onConsoleMessage(android.webkit.ConsoleMessage cm) {
                if (nativeBridge != null && cm != null) {
                    nativeBridge.forwardConsole(cm.message(), cm.messageLevel());
                }
                return current != null && current.onConsoleMessage(cm);
            }
        });
    }

    /** 沉浸式全屏统一入口：hide 系统栏 + SWIPE 临时显示行为。幂等可重申。 */
    private void applyImmersive(Window window) {
        if (window == null) return;
        WindowInsetsControllerCompat controller = new WindowInsetsControllerCompat(window, window.getDecorView());
        controller.setSystemBarsBehavior(WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
        controller.hide(WindowInsetsCompat.Type.systemBars());
    }

    /**
     * 沉浸式全屏④兜底：窗口焦点回调重申。
     * 国产 ROM 上焦点周期切换（WebView focus 变更/对话框等）会重置系统栏可见性，
     * 旧版（2026-11）只重申 onResume 抗不住，在这里逐次对症重申。
     */
    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) applyImmersive(getWindow());
    }

    /** 统一 client：plite:// 引导协议 + 同源/跨源判定 + 资源拦截委托。只挂一次。 */
    private void hookClientOnce(WebView webView) {
        if (bootstrapHooked) return;
        bootstrapHooked = true;
        // WebView 默认不处理 <a download>：不设 DownloadListener 时点击毫无反应。
        // 统一交给系统 DownloadManager（通知栏可见、落公共 Download/ 目录）。
        webView.setDownloadListener((url, userAgent, contentDisposition, mimeType, contentLength) -> {
            String name = suggestDownloadName(url, contentDisposition);
            try {
                DownloadManager.Request req = new DownloadManager.Request(Uri.parse(url));
                req.setMimeType(mimeType);
                String cookie = android.webkit.CookieManager.getInstance().getCookie(url);
                if (cookie != null) req.addRequestHeader("cookie", cookie);
                req.setTitle(name);
                req.setDescription("polaris-lite 下载");
                req.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
                req.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name);
                getSystemService(DownloadManager.class).enqueue(req);
            } catch (Exception e) {
                // 2026-12-06 教训：静默吞异常=用户点了没反应。至少留痕（filename* 的 '*' 曾让
                // DownloadManager FAT 校验抛异常，界面零反馈）。
                android.util.Log.w("plite-download", "enqueue failed, name=" + name, e);
                android.widget.Toast.makeText(this, "下载失败：" + name, android.widget.Toast.LENGTH_SHORT).show();
            }
        });
        final BridgeWebViewClient capClient = getBridge().getWebViewClient();
        webView.setWebViewClient(new BridgeWebViewClient(getBridge()) {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return decideNavigation(view, request.getUrl());
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                return decideNavigation(view, Uri.parse(url));
            }

            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                // 本地服务器资产/JS 注入/CapacitorHttp 代理都挂在 Capacitor client 上，必须委托
                return capClient.shouldInterceptRequest(view, request);
            }

            // 主文档（仅主框架）生命周期 → 原生桥换令牌 / 注入令牌。子框架不触发这两个回调。
            @Override
            public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
                super.onPageStarted(view, url, favicon);
                if (nativeBridge != null) nativeBridge.onPageStarted(url);
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                if (nativeBridge != null) nativeBridge.onPageFinished(view);
            }
        });
    }

    /**
     * 当前页面应处的源（主文档 URL 前缀），供原生桥做页面源白名单；null = 引导档。
     * 走反代时是 http://127.0.0.1:port/，直连（https 上游或代理失败回退）时是电脑源本身。
     */
    String pageOrigin() {
        if (currentServerUrl == null) return null;
        if (proxyPort > 0 && currentServerUrl.startsWith("http://")) {
            return "http://127.0.0.1:" + proxyPort + "/";
        }
        return currentServerUrl;
    }

    /**
     * 导航判定：true = 原生已处理（外链抛浏览器/引导协议），false = WebView 正常加载。
     * 同源基准 = currentServerUrl（连接档）或 https://localhost（引导档）。
     */
    private boolean decideNavigation(WebView view, Uri url) {
        String s = url != null ? url.toString() : null;
        if (s != null && s.startsWith("plite://set-server")) {
            return handleMaybePliteUrl(view, s);
        }
        String scheme = url != null ? url.getScheme() : null;
        if ("data".equals(scheme) || "blob".equals(scheme) || "plite".equals(scheme)) {
            return false; // 交 WebView（与 Bridge.launchIntent 的 data/blob 口径一致）
        }
        if ("http".equals(scheme) || "https".equals(scheme)) {
            // 走反代时页面 origin 是 127.0.0.1:port，同源判定要认它（而不是上游域名）
            String baseStr;
            if (proxyPort > 0 && "http".equals(Uri.parse(currentServerUrl != null ? currentServerUrl : "https://localhost/").getScheme())
                    && currentServerUrl != null) {
                baseStr = "http://127.0.0.1:" + proxyPort + "/";
            } else {
                baseStr = currentServerUrl != null ? currentServerUrl : "https://localhost/";
            }
            Uri base = Uri.parse(baseStr);
            String baseHost = base.getHost();
            String urlHost = url.getHost();
            boolean sameOrigin = baseHost != null && baseHost.equals(urlHost) && base.getScheme().equals(scheme)
                    && (base.getPort() < 0 || base.getPort() == url.getPort());
            if (!sameOrigin) {
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, url));
                } catch (ActivityNotFoundException ignored) { }
                return true;
            }
        }
        return false;
    }

    /**
     * 从 Content-Disposition / URL 推断下载文件名。
     * 2026-12-06 修复：旧实现 indexOf("filename=") 会把 RFC5987 的 filename*=UTF-8''...
     * 整段拼进文件名，'*' 等字符导致 DownloadManager 入队抛异常（被吞 → 点击无反应）。
     * 优先级：filename*（需 URL 解码）> filename > URL 路径尾段 > plite-download。
     */
    private static String suggestDownloadName(String url, String contentDisposition) {
        String name = null;
        if (contentDisposition != null) {
            java.util.regex.Matcher m = java.util.regex.Pattern
                    .compile("filename\\*=(?:UTF-8|utf-8)''([^;]+)").matcher(contentDisposition);
            if (m.find()) {
                try {
                    name = java.net.URLDecoder.decode(m.group(1).trim(), "UTF-8");
                } catch (Exception ignored) { }
            }
            if (name == null || name.length() == 0) {
                m = java.util.regex.Pattern.compile("filename=\"?([^\";]+)\"?").matcher(contentDisposition);
                if (m.find()) name = m.group(1).trim();
            }
        }
        if (name == null || name.length() == 0) {
            try {
                String last = Uri.parse(url).getLastPathSegment();
                if (last != null && last.length() > 0) name = last;
            } catch (Exception ignored) { }
        }
        if (name == null || name.length() == 0) name = "plite-download";
        // FAT/exFAT 非法字符兜底清洗（DownloadManager 对非法名会抛异常 → 静默失败）
        name = name.replaceAll("[\\\\/:*?\"<>|]", "_").trim();
        if (name.length() == 0) name = "plite-download";
        return name;
    }

    /** 引导页提交：plite://set-server?u=<encoded url> → 原生存址并经代理切源 */
    private boolean handleMaybePliteUrl(WebView view, String url) {
        try {
            String u = Uri.parse(url).getQueryParameter("u");
            if (u != null && u.startsWith("http")) {
                if (!u.endsWith("/")) u = u + "/";
                getSharedPreferences(PREFS, MODE_PRIVATE).edit().putString(KEY_URL, u).apply();
                currentServerUrl = u;
                view.loadUrl(proxiedUrl(view, u), java.util.Collections.emptyMap());
                return true;
            }
        } catch (Exception ignored) { }
        return false;
    }

    /** 取 WebView 应加载的地址：上游是 http 时走 127.0.0.1 反代（安全上下文），否则直连 */
    private String proxiedUrl(WebView view, String upstreamUrl) {
        if (upstreamUrl.startsWith("https://")) return upstreamUrl; // https 本身就是安全上下文
        String local = startProxy(upstreamUrl);
        return local != null ? local : upstreamUrl; // 代理失败回退直连（旧行为）
    }

    // ==================== 127.0.0.1 反代（安全上下文解锁） ====================
    // 背景：navigator.clipboard / geolocation 等原生 web API 要求「安全上下文」
    // （HTTPS 或 localhost）。用户的电脑地址是 http://内网穿透域名 → WebView 直连
    // 时这些 API 全被禁。解法：壳内起 127.0.0.1 反代，WebView 走
    // http://127.0.0.1:PORT/（localhost 天然算安全上下文），代理转发到真实上游。
    // SSE：透明转发（读到 EOF 即回写，不缓冲）。

    private volatile int proxyPort = 0;
    private volatile String proxyUpstreamBase = null; // e.g. "http://xxx.example.com"

    /** 反代固定端口：origin 稳定（http://127.0.0.1:8730）→ WebView localStorage
     * （主题/会话缓存/登录态）不因端口漂移而被清空。占用时按候选序列探测。 */
    private static final int[] PROXY_PORTS = {8730, 8731, 8732, 8733};

    /** 启动反代（幂等）：返回 WebView 应加载的本地代理 URL，失败返回 null（回退直连） */
    private synchronized String startProxy(String upstreamUrl) {
        if (proxyPort > 0 && proxyUpstreamBase != null) {
            return proxyUpstreamBase.equals(hostOf(upstreamUrl)) ? "http://127.0.0.1:" + proxyPort + "/" : restartProxy(upstreamUrl);
        }
        try {
            String host = hostOf(upstreamUrl);
            ServerSocket bound = null;
            for (int p : PROXY_PORTS) {
                try { bound = new ServerSocket(p, 8, InetAddress.getByName("127.0.0.1")); proxyPort = p; break; }
                catch (Exception busy) { /* 端口被占，试下一个候选 */ }
            }
            if (bound == null) {
                // 全部候选端口被占 → 回退直连（无安全上下文，剪贴板/定位会退化），必留痕
                proxyPort = 0;
                if (nativeBridge != null) nativeBridge.pushDoctorLog("net.proxy", "warn", "代理端口全被占，回退直连 " + upstreamUrl);
                return null;
            }
            final ServerSocket server = bound;
            proxyUpstreamBase = host;
            Thread t = new Thread(() -> {
                while (!server.isClosed()) {
                    try {
                        Socket client = server.accept();
                        Thread w = new Thread(() -> pipe(client, host));
                        w.setDaemon(true);
                        w.start();
                    } catch (Exception e) {
                        if (server.isClosed()) return;
                    }
                }
            }, "plite-proxy");
            t.setDaemon(true);
            t.start();
            return "http://127.0.0.1:" + proxyPort + "/";
        } catch (Exception e) {
            proxyPort = 0;
            if (nativeBridge != null) nativeBridge.pushDoctorLog("net.proxy", "error", "代理启动失败，回退直连: " + e.getClass().getSimpleName());
            return null;
        }
    }

    private String restartProxy(String upstreamUrl) {
        proxyPort = 0;
        proxyUpstreamBase = null;
        return startProxy(upstreamUrl);
    }

    /** "http://host:port/path/" → "http://host:port"（去路径，保留 scheme+authority） */
    private static String hostOf(String url) {
        int schemeEnd = url.indexOf("://");
        if (schemeEnd < 0) return url;
        int pathStart = url.indexOf('/', schemeEnd + 3);
        return pathStart < 0 ? url : url.substring(0, pathStart);
    }

    /** 单连接双向管道：逐字节精确解析请求头（不预读吞体）→ 重写 Host/Connection → 转发上游 → 流式回写响应。
     *  2026-12-06 修三处缺陷：①旧 BufferedReader.readLine 的预读缓冲会把紧跟请求头的
     *  POST 请求体吞进内部缓冲，而转发从原始流读 → 请求体丢失（Java 实验复现：34B 体剩 0）；
     *  ②HTTP keep-alive 复用连接时后续请求的 Host 不再重写——强制 Connection: close 每请求
     *  独立连接，一并根除；③随机端口 → origin 漂移 → localStorage 清零（见 PROXY_PORTS）。
     *
     *  注意：①是真实缺陷，但**不是**手机端 401 的原因——审计日志显示 568/573 次 401
     *  发生在本反代引入（0.3.1）之前，最早 12/3。401 的根因是前端 startChannel() 的
     *  `started` 守卫使登录成功后不重握手（见 plugins/phone-agent/index.tsx auth-changed）。
     *  别再把 401 归到反代上——这条注释曾经就是这么写的，导致排查反复跑偏。 */
    private void pipe(Socket client, String upstreamHost) {
        final long t0 = System.currentTimeMillis();
        try {
            java.net.URL up = new java.net.URL(upstreamHost);
            int upPort = up.getPort() < 0 ? (up.getProtocol().equals("https") ? 443 : 80) : up.getPort();
            Socket serverSock;
            try {
                serverSock = new Socket();
                // 连接超时 5s：上游不可达时快速失败并留痕，不再无限挂起（挂起=页面转圈不可用）
                serverSock.connect(new java.net.InetSocketAddress(up.getHost(), upPort), 5000);
            } catch (Exception ce) {
                proxyLog("net.upstream", "error", "上游连接失败: " + ce.getClass().getSimpleName() + " " + upstreamHost, t0);
                try { client.close(); } catch (Exception ignored) { }
                return;
            }
            serverSock.setTcpNoDelay(true);
            java.io.InputStream clientRaw = client.getInputStream();
            java.io.OutputStream upOut = serverSock.getOutputStream();
            // 请求头逐字节解析到 \r\n\r\n（字节精确，绝不预读请求体）
            java.io.ByteArrayOutputStream headBuf = new java.io.ByteArrayOutputStream();
            int matched = 0, b;
            final int[] pat = {'\r', '\n', '\r', '\n'};
            while ((b = clientRaw.read()) >= 0) {
                headBuf.write(b);
                if (b == pat[matched]) { matched++; if (matched == 4) break; }
                else matched = (b == pat[0]) ? 1 : 0;
            }
            String head = new String(headBuf.toByteArray(), "ISO-8859-1");
            String hostHeader = up.getHost() + (up.getPort() > 0 && up.getPort() != 80 && up.getPort() != 443 ? ":" + up.getPort() : "");
            StringBuilder out = new StringBuilder();
            for (String line : head.split("\r\n")) {
                if (line.isEmpty()) continue;
                String low = line.toLowerCase();
                if (low.startsWith("host:")) out.append("Host: ").append(hostHeader).append("\r\n");
                else if (low.startsWith("connection:")) out.append("Connection: close\r\n"); // 每请求独立连接：Host 重写永远生效
                else out.append(line).append("\r\n");
            }
            if (!head.toLowerCase().contains("connection:")) out.append("Connection: close\r\n");
            out.append("\r\n");
            upOut.write(out.toString().getBytes("ISO-8859-1"));
            upOut.flush();
            // 剩余字节（请求体）原样直通上游
            final InputStream clientIn = clientRaw;
            final java.io.OutputStream serverOut = serverSock.getOutputStream();
            Thread up1 = new Thread(() -> { try { copy(clientIn, serverOut); } catch (Exception ignored) { } });
            up1.setDaemon(true);
            up1.start();
            // 下行（上游→客户端，响应头+体；SSE 逐字节直通）
            copy(serverSock.getInputStream(), client.getOutputStream());
            // 成功链路低频采样（1/20）：错误必记，成功抽样控量，耗时分布回答「代理慢不慢」
            if (java.util.concurrent.ThreadLocalRandom.current().nextInt(20) == 0) {
                proxyLog("net.proxy", "debug", "ok " + upstreamHost, t0);
            }
        } catch (Exception e) {
            proxyLog("net.proxy", "warn", "pipe 异常: " + e.getClass().getSimpleName(), t0);
        } finally {
            try { client.close(); } catch (Exception ignored) { }
        }
    }

    /** 反代可观测性（app-doctor 三期）：关键事件经 PolarisNative.pushDoctorLog 推进
     *  app-doctor 环形缓冲（原生不发 HTTP）。错误必记，成功按 1/20 抽样。 */
    private void proxyLog(String kind, String level, String msg, long t0) {
        try {
            long ms = System.currentTimeMillis() - t0;
            if (nativeBridge != null) nativeBridge.pushDoctorLog(kind, level, msg + " (" + ms + "ms)");
        } catch (Exception ignored) { }
    }

    private static void copy(InputStream in, OutputStream out) throws java.io.IOException {
        byte[] buf = new byte[8192];
        try {
            int n;
            while ((n = in.read(buf)) >= 0) {
                out.write(buf, 0, n);
                out.flush();
            }
        } catch (Exception ignored) { }
        try { out.close(); } catch (Exception ignored) { }
    }
}
