package phone.polaris.app;

import android.Manifest;
import android.app.Activity;
import android.app.PendingIntent;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.net.Uri;
import android.nfc.NdefMessage;
import android.nfc.NdefRecord;
import android.nfc.NfcAdapter;
import android.nfc.Tag;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.Parcelable;
import android.os.SystemClock;
import android.util.Log;
import android.util.SparseArray;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.view.Choreographer;
import android.webkit.ConsoleMessage;
import android.webkit.CookieManager;
import android.webkit.MimeTypeMap;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.File;
import java.io.IOException;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.function.BiConsumer;

/**
 * 整个应用就是一块 WebView：界面、对话、会话存储都在页面里（与桌面开发时是同一份代码）。
 * 这个壳负责四件事：
 *   1. 起一个只听 127.0.0.1 的本地服务，页面从它那里加载（同源，网络经它中继，原生能力是它的端点）；
 *   2. 把系统的输入交给页面：返回键、分享进来的内容、配对链接、选中的文件、拍的照片；
 *   3. 系统栏留白、深浅色跟随系统；
 *   4. 兜住页面加载失败、网页进程崩溃这类情况，不让应用白屏。
 */
public class MainActivity extends Activity implements NativeActions.Host, Events.Listener {
    private static final String TAG = "PolarisApp";
    private static final String SCHEME = "polaris-phone";
    private static final int FIRST_REQUEST = 1000;

    private final Handler main = new Handler(Looper.getMainLooper());
    /** 等待「另一个应用返回结果」的回调，按请求码索引 */
    private final SparseArray<BiConsumer<Integer, Intent>> resultWaiters = new SparseArray<>();
    /** 等待「权限申请结果」的回调 */
    private final SparseArray<NativeActions.BooleanCallback> permissionWaiters = new SparseArray<>();

    private WebView web;
    private View statusFill;
    private ViewGroup root;
    private FrameLayout fullscreenLayer;
    private BrowserEngine browserEngine;
    private NativeActions nativeActions;
    private LocalServer server;
    private Events events;
    private ShareFiles files;
    private Speaker speaker;
    private ValueCallback<Uri[]> fileCallback;
    /** 本应用页面的来源，例如 http://127.0.0.1:23456/ —— 只有它能在 WebView 里打开 */
    private String origin;
    private boolean retried;
    /** 默认沉浸真全屏（隐藏状态栏与底部导航栏，边缘滑动临时呼出后自动收回） */
    private boolean fullscreenEnabled = true;

    // ------------------------------------------------------------ 诊断探针（第 0 批 0B，可选）
    // 默认完全关闭；只在页面通过 diag.on/off 动作打开时才挂监听。只测主线程帧间隔，
    // 不采集触摸坐标、文本或其它内容。见 docs/phone-experience-repair-plan.md §3。
    private boolean diagFrameProbeOn = false;
    private Choreographer.FrameCallback diagFrameProbe;
    private long diagLastFrameAt = 0;
    private long diagLastReportAt = 0;
    /** 超过这个间隔（毫秒）记一次「忙帧」：正常 60Hz 屏一帧约 16ms，阈值远高于正常抖动 */
    private static final long DIAG_JANK_FRAME_MS = 500;
    /** 报告给页面的节流：连续卡顿时最多每 2 秒报一次，避免探针本身刷事件 */
    private static final long DIAG_REPORT_THROTTLE_MS = 2000;

    // ------------------------------------------------------------ 生命周期

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        events = new Events();
        PolarisNotificationListener.attachEvents(events);
        PolarisOverlayService.attachEvents(events);
        PolarisKeepAliveService.attachEvents(events);
        PolarisScreenRecordService.attachEvents(events);
        PolarisAccessibilityService.attachEvents(events);
        ProactiveAlarmReceiver.attachEvents(events);
        files = new ShareFiles(this);
        files.reset();
        cleanDir(new File(getCacheDir(), "camera"));
        speaker = new Speaker(this, events);

        FrameLayout outer = new FrameLayout(this);
        fullscreenLayer = new FrameLayout(this);
        fullscreenLayer.setBackgroundColor(android.graphics.Color.BLACK);
        fullscreenLayer.setVisibility(View.GONE);

        statusFill = new View(this);
        LinearLayout dockRoot = new LinearLayout(this);
        dockRoot.setOrientation(LinearLayout.VERTICAL);
        root = dockRoot;
        dockRoot.addView(statusFill, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0));
        web = new WebView(this);
        dockRoot.addView(web, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        outer.addView(dockRoot, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        outer.addView(fullscreenLayer, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        // BrowserEngine 全部在 outer 锚定于应用顶栏(.pp-topbar)下方，绝不压下应用顶栏
        browserEngine = new BrowserEngine(this, outer, fullscreenLayer, events, web);
        nativeActions = new NativeActions(this, this, files, speaker, events, browserEngine);
        server = new LocalServer(this, events, files, nativeActions);
        setContentView(outer);
        applyBars();
        applyColors();
        configureWebView();

        events.setListener(this);
        try {
            server.start();
        } catch (IOException e) {
            Log.e(TAG, "本地服务启动失败", e);
            showFatal("应用内的本地服务没能启动（" + e.getMessage() + "）。请关掉本应用后重新打开。");
            return;
        }
        origin = "http://" + server.hostHeader() + "/";
        if (!server.isStablePort()) {
            events.emit(Events.NOTICE, json("text",
                    "应用固定本地端口当前被其他程序占用，已临时切换到隔离端口（" + server.hostHeader() + "）。"
                            + "原有会话、桌宠和设置完好保存在原端口，但本次在临时端口写入的新内容回到原端口后不可见。"
                            + "建议关闭占用端口的应用或重启手机后再打开。"));
        }
        // 系统回收后重建时不重复处理启动意图：那时内容早已交给页面了
        if (state == null) handleIntent(getIntent());
        web.loadUrl(server.bootUrl());
    }

    @Override
    protected void onResume() {
        super.onResume();
        applyFullscreenMode();
        if (web != null) {
            web.onResume();
            web.resumeTimers();
        }
        try {
            NfcAdapter nfc = NfcAdapter.getDefaultAdapter(this);
            if (nfc != null && nfc.isEnabled()) {
                Intent i = new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
                PendingIntent pi = PendingIntent.getActivity(this, 88, i, PendingIntent.FLAG_MUTABLE);
                nfc.enableForegroundDispatch(this, pi, null, null);
            }
        } catch (Exception ignored) {
        }
    }

    @Override
    protected void onPause() {
        try {
            NfcAdapter nfc = NfcAdapter.getDefaultAdapter(this);
            if (nfc != null) nfc.disableForegroundDispatch(this);
        } catch (Exception ignored) {
        }
        // 支持后台继续运行：绝不暂停 WebView JS 定时器，切后台时流式对话与自动化继续推进
        super.onPause();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        handleIntent(intent);
    }

    @Override
    public void onBackPressed() {
        // 先让内置浏览器处理全屏视频退出或浏览器后退，再交给宿主页面
        if (browserEngine != null && browserEngine.handleBackPressed()) {
            return;
        }
        // 页面用历史记录管理抽屉和设置页，返回键先交给它；它退无可退时才是离开应用
        if (web != null && web.canGoBack()) {
            web.goBack();
            return;
        }
        super.onBackPressed();
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) applyFullscreenMode();
    }

    @Override
    public void onConfigurationChanged(Configuration config) {
        super.onConfigurationChanged(config);
        applyColors();
        applyFullscreenMode();
        if (browserEngine != null && config != null) {
            browserEngine.onOrientationChanged(config.orientation == Configuration.ORIENTATION_LANDSCAPE);
        }
    }

    @Override
    protected void onDestroy() {
        main.removeCallbacksAndMessages(null);
        diagFrameProbeSet(false);
        ProactiveAlarmReceiver.attachEvents(null);
        PolarisKeepAliveService.attachEvents(null);
        if (events != null) events.setListener(null);
        if (browserEngine != null) {
            browserEngine.destroy();
            browserEngine = null;
        }
        if (nativeActions != null) {
            nativeActions.destroy();
            nativeActions = null;
        }
        if (web != null) {
            web.destroy();
            web = null;
        }
        if (server != null) server.stop();
        if (speaker != null) speaker.destroy();
        super.onDestroy();
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        BiConsumer<Integer, Intent> cb = resultWaiters.get(requestCode);
        if (cb == null) return;
        resultWaiters.remove(requestCode);
        cb.accept(resultCode, data);
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        NativeActions.BooleanCallback cb = permissionWaiters.get(requestCode);
        if (cb == null) return;
        permissionWaiters.remove(requestCode);
        boolean all = grantResults.length > 0;
        for (int r : grantResults) all &= r == PackageManager.PERMISSION_GRANTED;
        cb.accept(all);
    }

    // ------------------------------------------------------------ NativeActions.Host

    @Override
    public void onMain(Runnable r) {
        if (Looper.myLooper() == Looper.getMainLooper()) r.run();
        else main.post(r);
    }

    @Override
    public void startForResult(Intent intent, BiConsumer<Integer, Intent> onDone) {
        int code = nextCode();
        resultWaiters.put(code, onDone);
        try {
            startActivityForResult(intent, code);
        } catch (ActivityNotFoundException e) {
            resultWaiters.remove(code);
            onDone.accept(RESULT_CANCELED, null);
        }
    }

    @Override
    public void askPermissions(String[] permissions, NativeActions.BooleanCallback onDone) {
        int code = nextCode();
        permissionWaiters.put(code, onDone);
        requestPermissions(permissions, code);
    }

    @Override
    public boolean hasPermission(String permission) {
        return checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED;
    }

    @Override
    public void setFullscreen(boolean enabled) {
        onMain(() -> {
            fullscreenEnabled = enabled;
            applyFullscreenMode();
            if (root != null) root.requestApplyInsets();
        });
    }

    @Override
    public void setDiagFrameProbe(boolean on) {
        // 仅开/关主线程帧间隔探针，不改动其它行为（体验修复计划第 0 批 0B）
        diagFrameProbeSet(on);
    }

    private int nextCode() {
        int code = FIRST_REQUEST;
        while (resultWaiters.indexOfKey(code) >= 0 || permissionWaiters.indexOfKey(code) >= 0) code++;
        return code;
    }

    // ------------------------------------------------------------ Events.Listener

    @Override
    public void onEvent() {
        main.post(() -> {
            // 让页面立刻来领事件，而不是等它的下一次轮询
            if (web != null) web.evaluateJavascript("window.dispatchEvent(new Event('polaris:host'))", null);
        });
    }

    @Override
    public void dispatchVoiceLevel(float level, boolean speaking) {
        final float clamped = Math.max(0f, Math.min(1f, level));
        main.post(() -> {
            if (web != null) {
                String js = String.format(Locale.US,
                        "window.dispatchEvent(new CustomEvent('polaris:voice-level',{detail:{level:%.3f,speaking:%s}}))",
                        clamped, speaking ? "true" : "false");
                web.evaluateJavascript(js, null);
            }
        });
    }

    // ------------------------------------------------------------ 系统入口：分享、选中文字、配对链接

    private void handleIntent(Intent intent) {
        if (intent == null) return;
        String route = intent.getStringExtra("polaris_route");
        if (route != null && !route.trim().isEmpty()) {
            events.emit(Events.NAVIGATE, json("route", route.trim()));
            intent.removeExtra("polaris_route");
            return;
        }
        String action = intent.getAction();
        if (NfcAdapter.ACTION_TAG_DISCOVERED.equals(action)
                || NfcAdapter.ACTION_NDEF_DISCOVERED.equals(action)
                || NfcAdapter.ACTION_TECH_DISCOVERED.equals(action)) {
            handleNfcIntent(intent);
            return;
        }
        if (Intent.ACTION_SEND.equals(action) || Intent.ACTION_SEND_MULTIPLE.equals(action)) {
            collectShare(intent);
            return;
        }
        if (Intent.ACTION_PROCESS_TEXT.equals(action)) {
            CharSequence selected = intent.getCharSequenceExtra(Intent.EXTRA_PROCESS_TEXT);
            String text = selected == null ? "" : selected.toString().trim();
            if (!text.isEmpty()) {
                boolean isTranslate = intent.getComponent() != null
                        && intent.getComponent().getClassName().endsWith(".TranslateProcessTextAlias");
                events.emit(Events.SHARE, isTranslate ? json("text", text, "mode", "translate") : json("text", text));
            }
            return;
        }
        Uri data = intent.getData();
        if (Intent.ACTION_VIEW.equals(action) && data != null && SCHEME.equals(data.getScheme())) {
            if (!"computer".equals(data.getHost())) {
                toast("不认识的链接");
                return;
            }
            String host = data.getQueryParameter("h");
            String code = data.getQueryParameter("code");
            String token = data.getQueryParameter("t");
            String hostType = data.getQueryParameter("type");
            boolean hasHost = host != null && !host.trim().isEmpty();
            boolean hasCode = code != null && !code.trim().isEmpty();
            boolean hasToken = token != null && !token.trim().isEmpty();
            if (!hasHost || (!hasCode && !hasToken)) {
                toast("配对链接不完整，请在电脑上重新生成");
                return;
            }
            if (hasCode) {
                events.emit(Events.COMPUTER_PAIR, json(
                        "host", host.trim(),
                        "code", code.trim(),
                        "type", hostType != null ? hostType.trim() : ""
                ));
            } else {
                events.emit(Events.COMPUTER_PAIR, json("host", host.trim(), "token", token.trim()));
            }
        }
    }

    private void handleNfcIntent(Intent intent) {
        try {
            Tag tag = parcelable(intent, NfcAdapter.EXTRA_TAG, Tag.class);
            StringBuilder uid = new StringBuilder();
            if (tag != null && tag.getId() != null) {
                for (byte b : tag.getId()) uid.append(String.format(Locale.ROOT, "%02X", b & 0xff));
            }
            StringBuilder text = new StringBuilder();
            Parcelable[] rawMsgs = intent.getParcelableArrayExtra(NfcAdapter.EXTRA_NDEF_MESSAGES);
            if (rawMsgs != null) {
                for (Parcelable p : rawMsgs) {
                    if (!(p instanceof NdefMessage)) continue;
                    for (NdefRecord r : ((NdefMessage) p).getRecords()) {
                        byte[] payload = r.getPayload();
                        if (payload == null || payload.length == 0) continue;
                        if (r.getTnf() == NdefRecord.TNF_WELL_KNOWN && java.util.Arrays.equals(r.getType(), NdefRecord.RTD_TEXT)) {
                            int langLen = payload[0] & 0x3f;
                            if (payload.length > 1 + langLen) {
                                if (text.length() > 0) text.append('\n');
                                text.append(new String(payload, 1 + langLen, payload.length - 1 - langLen, java.nio.charset.StandardCharsets.UTF_8));
                            }
                        } else {
                            if (text.length() > 0) text.append('\n');
                            text.append(new String(payload, java.nio.charset.StandardCharsets.UTF_8));
                        }
                    }
                }
            }
            JSONObject obj = new JSONObject();
            obj.put("uid", uid.toString());
            obj.put("text", text.toString().trim());
            obj.put("at", System.currentTimeMillis());
            PhoneControlActions.lastNfcTag = obj;
            events.emit(Events.NFC, obj);
        } catch (Exception ignored) {
        }
    }

    /** 分享进来的内容：文字直接带走；文件必须马上复制进私有缓存，对方给的读取权限只在这一次有效。 */
    private void collectShare(Intent intent) {
        String text = nz(intent.getStringExtra(Intent.EXTRA_TEXT));
        String subject = nz(intent.getStringExtra(Intent.EXTRA_SUBJECT)).trim();
        ArrayList<Uri> uris = new ArrayList<>();
        if (Intent.ACTION_SEND.equals(intent.getAction())) {
            Uri one = parcelable(intent, Intent.EXTRA_STREAM, Uri.class);
            if (one != null) uris.add(one);
        } else {
            ArrayList<Uri> many = parcelableList(intent, Intent.EXTRA_STREAM, Uri.class);
            if (many != null) uris.addAll(many);
        }
        String body = text.trim();
        // 从浏览器分享时：标题在 SUBJECT 里，正文是网址。标题已经在正文里的就不重复带
        final String merged = body.isEmpty() ? subject : subject.isEmpty() || body.contains(subject) ? body : subject + "\n" + body;

        new Thread(() -> {
            files.reset();
            JSONArray list = new JSONArray();
            for (Uri uri : uris) {
                JSONObject entry = files.copy(uri);
                if (entry != null) list.put(entry);
            }
            JSONObject data = new JSONObject();
            try {
                if (!merged.isEmpty()) data.put("text", merged);
                if (list.length() > 0) data.put("files", list);
            } catch (JSONException ignored) {
                // 不会发生
            }
            if (data.length() == 0) {
                main.post(() -> toast("没有收到可以转交的内容（对方没有给读取权限，或者内容是空的）"));
            } else {
                events.emit(Events.SHARE, data);
            }
        }, "polaris-share-in").start();
    }

    // ------------------------------------------------------------ 窗口与系统栏

    private void applyBars() {
        if (Build.VERSION.SDK_INT >= 30) {
            // 内容铺满全屏，留白与软键盘避让由下方监听精确控制
            getWindow().setDecorFitsSystemWindows(false);
        } else {
            getWindow().setStatusBarColor(getColor(R.color.top_bar));
            getWindow().setNavigationBarColor(getColor(R.color.window_bg));
        }
        applyFullscreenMode();
        root.setOnApplyWindowInsetsListener((v, insets) -> {
            if (Build.VERSION.SDK_INT < 30) return insets;
            int top;
            int left;
            int right;
            int bottom;
            if (fullscreenEnabled) {
                // 全屏全隐藏模式：顶栏与底栏 0 留白，仅保留软键盘（IME）避让，防止弹出键盘时遮住输入框
                android.graphics.Insets ime = insets.getInsets(WindowInsets.Type.ime());
                top = 0;
                left = 0;
                right = 0;
                bottom = ime.bottom;
            } else {
                android.graphics.Insets i = insets.getInsets(
                        WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
                top = i.top;
                left = i.left;
                right = i.right;
                bottom = i.bottom;
            }
            ViewGroup.LayoutParams lp = statusFill.getLayoutParams();
            if (lp.height != top) {
                lp.height = top;
                statusFill.setLayoutParams(lp);
            }
            v.setPadding(left, 0, right, bottom);
            if (browserEngine != null) browserEngine.updateSafeInsets(top, bottom);
            return WindowInsets.CONSUMED;
        });
    }

    /** 粘性沉浸全屏：隐藏状态栏与底部导航栏，铺满挖孔区无黑边；顶/底边缘滑动临时显现系统栏并自动收回。 */
    @SuppressWarnings("deprecation")
    private void applyFullscreenMode() {
        if (Build.VERSION.SDK_INT >= 28) {
            WindowManager.LayoutParams wlp = getWindow().getAttributes();
            int cutoutMode = fullscreenEnabled
                    ? (Build.VERSION.SDK_INT >= 30
                        ? WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS
                        : WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES)
                    : WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_DEFAULT;
            if (wlp.layoutInDisplayCutoutMode != cutoutMode) {
                wlp.layoutInDisplayCutoutMode = cutoutMode;
                getWindow().setAttributes(wlp);
            }
        }
        if (Build.VERSION.SDK_INT >= 30) {
            WindowInsetsController ctrl = getWindow().getInsetsController();
            if (ctrl != null) {
                if (fullscreenEnabled) {
                    ctrl.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
                    ctrl.hide(WindowInsets.Type.systemBars());
                } else {
                    ctrl.show(WindowInsets.Type.systemBars());
                }
            }
        } else {
            View decor = getWindow().getDecorView();
            if (fullscreenEnabled) {
                decor.setSystemUiVisibility(
                        View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                                | View.SYSTEM_UI_FLAG_FULLSCREEN
                                | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                                | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                                | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                                | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION);
            } else {
                decor.setSystemUiVisibility(View.SYSTEM_UI_FLAG_VISIBLE);
            }
        }
    }

    private void applyColors() {
        statusFill.setBackgroundColor(getColor(R.color.top_bar));
        root.setBackgroundColor(getColor(R.color.window_bg));
        web.setBackgroundColor(getColor(R.color.window_bg));
    }

    private int dp(int n) {
        return Math.round(TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, n, getResources().getDisplayMetrics()));
    }

    // ------------------------------------------------------------ 诊断探针（可选）

    /**
     * 开/关主线程帧间隔探针（体验修复计划第 0 批 0B）。默认关。
     * 打开后用 Choreographer 量相邻帧间隔，超过 500ms 且过了节流窗口才向页面报一次
     * 「主线程忙帧」；页面把它记进 diag 时间线（native.frame 类别）。除间隔毫秒外不上报任何内容。
     */
    private void diagFrameProbeSet(boolean on) {
        if (on == diagFrameProbeOn) return;
        diagFrameProbeOn = on;
        if (on) {
            diagLastFrameAt = 0;
            diagLastReportAt = 0;
            diagFrameProbe = new Choreographer.FrameCallback() {
                @Override
                public void doFrame(long frameTimeNanos) {
                    long now = SystemClock.uptimeMillis();
                    if (diagLastFrameAt > 0) {
                        long gap = now - diagLastFrameAt;
                        if (gap > DIAG_JANK_FRAME_MS && now - diagLastReportAt >= DIAG_REPORT_THROTTLE_MS) {
                            diagLastReportAt = now;
                            reportDiagFrameGap(gap);
                        }
                    }
                    diagLastFrameAt = now;
                    Choreographer choreographer = diagChoreographer;
                    if (choreographer != null) choreographer.postFrameCallback(this);
                }
            };
            // setDiagFrameProbe 可能从非主线程调进来（NativeActions 的 io 线程），Choreographer 只认主线程
            main.post(() -> {
                try {
                    diagChoreographer = Choreographer.getInstance();
                } catch (Exception e) {
                    Log.w(TAG, "帧探针初始化失败", e);
                    diagChoreographer = null;
                    return;
                }
                if (diagFrameProbe != null) diagChoreographer.postFrameCallback(diagFrameProbe);
            });
        } else {
            final Choreographer choreographer = diagChoreographer;
            final Choreographer.FrameCallback probe = diagFrameProbe;
            if (choreographer != null && probe != null) main.post(() -> choreographer.removeFrameCallback(probe));
            diagFrameProbe = null;
            diagChoreographer = null;
            diagLastFrameAt = 0;
        }
    }

    /** 探针在用的 Choreographer（仅主线程触碰）；探针关闭时置空 */
    private Choreographer diagChoreographer;

    /** 把一次忙帧间隔报给页面（仅毫秒数；页面端默认关闭时会把这条事件丢弃） */
    private void reportDiagFrameGap(long gapMs) {
        main.post(() -> {
            if (web != null && diagFrameProbeOn) {
                String js = String.format(Locale.US,
                        "window.dispatchEvent(new CustomEvent('polaris:diag',{detail:{category:'native.frame',ms:%d}}))",
                        Math.max(0L, gapMs));
                web.evaluateJavascript(js, null);
            }
        });
    }

    // ------------------------------------------------------------ WebView

    private void configureWebView() {
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true); // 会话存在 IndexedDB 里
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setGeolocationEnabled(false); // 定位走原生能力，不用 WebView 自己的弹窗
        s.setCacheMode(WebSettings.LOAD_DEFAULT);
        s.setTextZoom(Math.min(115, s.getTextZoom())); // 跟随系统的字体大小，但放大得太多会把版面挤坏
        s.setMediaPlaybackRequiresUserGesture(false);
        CookieManager.getInstance().setAcceptCookie(true);
        CookieManager.getInstance().setAcceptThirdPartyCookies(web, false);
        web.setOverScrollMode(View.OVER_SCROLL_NEVER);
        web.setVerticalScrollBarEnabled(false);
        web.setHorizontalScrollBarEnabled(false);
        // 调试包里打开调试口：adb forward 之后可以用与桌面端相同的驱动在真机/模拟器上做端到端验证
        if ((getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0) {
            WebView.setWebContentsDebuggingEnabled(true);
        }
        web.setWebViewClient(new Bridge());
        web.setWebChromeClient(new Chrome());
        clearWebCacheIfAppUpdated();
    }

    /**
     * 覆盖安装新版本 APK 时主动清空 WebView HTTP 磁盘缓存（不影响 IndexedDB / localStorage 数据），
     * 防止旧版 index.html 或静态资源缓存导致升级后界面仍停留在旧版本。
     */
    @SuppressWarnings("deprecation")
    private void clearWebCacheIfAppUpdated() {
        try {
            PackageInfo info = getPackageManager().getPackageInfo(getPackageName(), 0);
            long verCode = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
                    ? info.getLongVersionCode()
                    : info.versionCode;
            String stamp = verCode + ":" + info.lastUpdateTime;
            SharedPreferences prefs = getSharedPreferences("webview-cache", Context.MODE_PRIVATE);
            if (!stamp.equals(prefs.getString("stamp", null))) {
                web.clearCache(true);
                prefs.edit().putString("stamp", stamp).apply();
            }
        } catch (Exception e) {
            Log.w(TAG, "检查应用版本清理 WebView 缓存失败", e);
        }
    }

    private final class Bridge extends WebViewClient {
        /** 只放行本应用自己的页面；其它链接一律交给系统，而且必须有点击动作才交。返回 true 表示拦下。 */
        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            Uri uri = request.getUrl();
            String url = uri.toString();
            String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
            if ((origin != null && url.startsWith(origin)) || "about".equals(scheme)) return false;
            if (!request.isForMainFrame() && ("blob".equals(scheme) || "data".equals(scheme))) return false;
            // geo: 是地图卡片「在地图 App 打开」按钮的跳转协议，与 http/mailto/tel 同样交系统处理
            if ((scheme.equals("http") || scheme.equals("https") || scheme.equals("mailto") || scheme.equals("tel") || scheme.equals("geo")) && request.hasGesture()) {
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, uri));
                } catch (ActivityNotFoundException e) {
                    toast("没有应用能打开这个链接");
                }
            }
            return true;
        }

        // 只看主页面本身。子资源出错不算数：用户点「停止」时被取消的那条请求也会走到这里，
        // 当成首页失败去重载的话，整页会白闪一下，草稿和刚收到的分享都会丢
        @Override
        public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
            if (request.isForMainFrame()) pageFailed(String.valueOf(error.getDescription()));
        }

        @Override
        public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse response) {
            if (request.isForMainFrame()) pageFailed("HTTP " + response.getStatusCode());
        }

        @Override
        public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
            // 网页进程没了，这块 WebView 不能再用：整个界面重来一次（对话存在页面之外的存储里，不受影响）
            Log.e(TAG, "网页进程退出（crashed=" + detail.didCrash() + "），重建界面");
            main.post(this::rebuild);
            return true;
        }

        private void rebuild() {
            if (web == null) return;
            web.destroy();
            web = null;
            recreate();
        }
    }

    /** 首屏打不开：先自动重试一次，还不行就给出说明和重试按钮。 */
    private void pageFailed(String why) {
        if (web == null) return;
        if (!retried) {
            retried = true;
            Log.w(TAG, "首页加载失败（" + why + "），重试一次");
            main.postDelayed(() -> {
                if (web != null) web.loadUrl(server.bootUrl());
            }, 400);
            return;
        }
        Log.e(TAG, "首页加载失败：" + why);
        showFatal("页面没能加载出来（" + why + "）。请重试；反复出现的话请清除本应用的缓存后再打开。");
    }

    private final class Chrome extends WebChromeClient {
        /** 页面里的 <input type=file>：交给系统的文件选择器。 */
        @Override
        public boolean onShowFileChooser(WebView webView, ValueCallback<Uri[]> callback, FileChooserParams params) {
            if (fileCallback != null) fileCallback.onReceiveValue(null);
            fileCallback = callback;
            Intent intent = new Intent(Intent.ACTION_GET_CONTENT);
            intent.addCategory(Intent.CATEGORY_OPENABLE);
            List<String> mimes = new ArrayList<>();
            for (String type : params.getAcceptTypes()) {
                String t = type == null ? "" : type.trim().toLowerCase(Locale.ROOT);
                if (t.startsWith(".")) {
                    String mapped = MimeTypeMap.getSingleton().getMimeTypeFromExtension(t.substring(1));
                    if (mapped == null) continue;
                    t = mapped;
                }
                if (t.matches("[a-z0-9.+-]+/[a-z0-9.*+-]+")) mimes.add(t);
            }
            if (mimes.size() == 1) intent.setType(mimes.get(0));
            else intent.setType("*/*");
            if (mimes.size() > 1) intent.putExtra(Intent.EXTRA_MIME_TYPES, mimes.toArray(new String[0]));
            if (params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE) intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
            startForResult(intent, (code, data) -> {
                ValueCallback<Uri[]> cb = fileCallback;
                fileCallback = null;
                if (cb != null) cb.onReceiveValue(pickedUris(code, data));
            });
            return true;
        }

        @Override
        public boolean onConsoleMessage(ConsoleMessage m) {
            Log.d("PolarisWeb", m.messageLevel() + " " + m.message() + "  @" + m.lineNumber());
            return true;
        }
    }

    private static Uri[] pickedUris(int code, Intent data) {
        if (code != RESULT_OK || data == null) return null;
        ClipData clip = data.getClipData();
        if (clip != null && clip.getItemCount() > 0) {
            Uri[] out = new Uri[clip.getItemCount()];
            for (int i = 0; i < out.length; i++) out[i] = clip.getItemAt(i).getUri();
            return out;
        }
        Uri single = data.getData();
        return single == null ? null : new Uri[]{single};
    }

    // ------------------------------------------------------------ 小工具

    private void showFatal(String message) {
        if (web != null) {
            web.destroy();
            web = null;
        }
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER);
        int pad = dp(32);
        box.setPadding(pad, pad, pad, pad);
        box.setBackgroundColor(getColor(R.color.window_bg));
        TextView text = new TextView(this);
        text.setText("Polaris 没能打开\n\n" + message);
        text.setGravity(Gravity.CENTER);
        text.setTextSize(15);
        Button retry = new Button(this);
        retry.setText("重试");
        retry.setOnClickListener(v -> recreate());
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(24);
        box.addView(text);
        box.addView(retry, lp);
        setContentView(box);
    }

    private void toast(String message) {
        main.post(() -> Toast.makeText(this, message, Toast.LENGTH_LONG).show());
    }

    private static JSONObject json(String... kv) {
        JSONObject o = new JSONObject();
        try {
            for (int i = 0; i + 1 < kv.length; i += 2) o.put(kv[i], kv[i + 1]);
        } catch (JSONException ignored) {
            // 键值都是成对给出的字面量，不会发生
        }
        return o;
    }

    private static String nz(String s) {
        return s == null ? "" : s;
    }

    private static void cleanDir(File dir) {
        File[] list = dir.listFiles();
        if (list == null) return;
        for (File f : list) {
            if (!f.delete()) Log.w(TAG, "删不掉临时文件：" + f);
        }
    }

    @SuppressWarnings("deprecation")
    private static <T extends Parcelable> T parcelable(Intent intent, String extra, Class<T> type) {
        if (Build.VERSION.SDK_INT >= 33) return intent.getParcelableExtra(extra, type);
        return intent.getParcelableExtra(extra);
    }

    @SuppressWarnings("deprecation")
    private static <T extends Parcelable> ArrayList<T> parcelableList(Intent intent, String extra, Class<T> type) {
        if (Build.VERSION.SDK_INT >= 33) return intent.getParcelableArrayListExtra(extra, type);
        return intent.getParcelableArrayListExtra(extra);
    }
}
