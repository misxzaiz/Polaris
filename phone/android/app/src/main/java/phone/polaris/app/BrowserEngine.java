package phone.polaris.app;

import android.app.Activity;
import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.ActivityInfo;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Rect;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.Message;
import android.os.SystemClock;
import android.text.TextUtils;
import android.util.Base64;
import android.util.DisplayMetrics;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.PixelCopy;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.ConsoleMessage;
import android.webkit.CookieManager;
import android.webkit.JsPromptResult;
import android.webkit.JsResult;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.PopupMenu;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * 内置独立轻量浏览器引擎（v3.7 PC 桌面模式 + 离屏折叠渲染 + 多标签 + 任意操作）：
 * 1. 永远不盖住应用顶栏：所有形态统一挂在 overlayParent，精确锚定 topAnchor = statusBar + 52dp；
 * 2. 默认 PC 桌面模式：现代 Chrome 桌面 UA（去 ; wv)）+ 1280px 桌面视口缩放，支持一键切换手机版；
 * 3. 离屏折叠容器：collapsed 态将活跃 WebView 无损迁至 1280x800 离屏容器，不压成 1px，懒加载/SPA/后台截屏均正常；
 * 4. 多标签与弹窗托管：支持 target="_blank" / window.open 自动新开标签、拦截 JS alert/confirm/prompt 防卡死、渲染崩溃自动恢复；
 * 5. AI 任意操作：递归 Shadow DOM + 同源 iframe、可见性剪枝、真实指针事件链、原生坐标 MotionEvent、batch 连招、find/extract/wait_for、PixelCopy 高清截图。
 */
final class BrowserEngine {
    static final List<String> ACTIONS = Arrays.asList(
            "browser.open", "browser.mode", "browser.nav", "browser.inspect", "browser.viewport",
            "browser.act", "browser.video", "browser.screenshot", "browser.status", "browser.tabs",
            "browser.translate"
    );

    private static final int MAX_TABS = 6;
    private static final int OFFSCREEN_W = 1280;
    private static final int OFFSCREEN_H = 800;

    private static final String DESKTOP_UA =
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36";

    private static final String DESKTOP_VIEWPORT_JS =
            "(function(isDesk){try{" +
                    "var m=document.querySelector('meta[name=viewport]');" +
                    "if(!m){m=document.createElement('meta');m.name='viewport';(document.head||document.documentElement).appendChild(m);}" +
                    "if(isDesk){m.setAttribute('content','width=1280, initial-scale=1.0, user-scalable=yes');}" +
                    "else{m.setAttribute('content','width=device-width, initial-scale=1.0, user-scalable=yes');}" +
                    "var css='.m-open-app,.open-app-btn,.launch-app-btn,.bpx-player-toast-wrap .bpx-player-toast-item[data-type=app]{display:none!important}';" +
                    "var st=document.getElementById('__polaris_clean');if(!st){st=document.createElement('style');st.id='__polaris_clean';st.textContent=css;(document.head||document.documentElement).appendChild(st);}" +
                    "}catch(e){}})";

    /** 递归 Shadow DOM + 同源 iframe + 可见性剪枝 + 视口内优先的语义观察脚本 */
    private static final String INSPECT_JS_FN =
            "(function(OPT){try{" +
                    "OPT=OPT||{};" +
                    "var q=String(OPT.query||'').trim().toLowerCase();" +
                    "var offset=Math.max(0,Number(OPT.offset)||0);" +
                    "var maxItems=Math.min(120,Math.max(20,Number(OPT.limit)||80));" +
                    "var vw=window.innerWidth||1280, vh=window.innerHeight||800;" +
                    "var all=[], seen=new Set();" +
                    "function walk(root,depth){" +
                    "  if(!root||depth>5||all.length>1500)return;" +
                    "  var list=root.querySelectorAll('a,button,input,textarea,select,[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[role=radio],[contenteditable=true],[onclick],video');" +
                    "  for(var i=0;i<list.length&&all.length<1500;i++)all.push(list[i]);" +
                    "  var nodes=root.querySelectorAll('*');" +
                    "  for(var j=0;j<nodes.length&&all.length<1500;j++){" +
                    "    var n=nodes[j];" +
                    "    if(n.shadowRoot)walk(n.shadowRoot,depth+1);" +
                    "    if(n.tagName==='IFRAME'){try{if(n.contentDocument)walk(n.contentDocument,depth+1);}catch(_){}}" +
                    "  }" +
                    "}" +
                    "walk(document,0);" +
                    "var inView=[], outView=[], vids=[];" +
                    "for(var k=0;k<all.length;k++){" +
                    "  var el=all[k]; if(seen.has(el))continue; seen.add(el);" +
                    "  if(el.tagName==='VIDEO'){" +
                    "    vids.push({index:vids.length,paused:el.paused,currentTime:Math.round(el.currentTime||0),duration:Math.round(el.duration||0),rate:el.playbackRate||1,muted:el.muted});" +
                    "    continue;" +
                    "  }" +
                    "  var r=el.getBoundingClientRect();" +
                    "  if(!r||r.width<2||r.height<2)continue;" +
                    "  var cs=null; try{cs=(el.ownerDocument.defaultView||window).getComputedStyle(el);}catch(_){}" +
                    "  if(cs&&(cs.display==='none'||cs.visibility==='hidden'||parseFloat(cs.opacity||'1')<=0.02))continue;" +
                    "  var tag=el.tagName.toLowerCase();" +
                    "  var role=el.getAttribute('role')||'';" +
                    "  var t=(el.innerText||el.getAttribute('aria-label')||el.getAttribute('title')||el.placeholder||(tag==='input'||tag==='textarea'?el.value:'')||'').replace(/\\s+/g,' ').trim();" +
                    "  var isEdit=tag==='input'||tag==='textarea'||tag==='select'||el.isContentEditable;" +
                    "  if(!t&&!isEdit)continue;" +
                    "  if(/^(下载App|打开App|App内打开)$/.test(t))continue;" +
                    "  if(q&&t.toLowerCase().indexOf(q)<0&&String(el.href||'').toLowerCase().indexOf(q)<0&&String(el.placeholder||'').toLowerCase().indexOf(q)<0)continue;" +
                    "  var visibleNow=r.bottom>=0&&r.top<=vh&&r.right>=0&&r.left<=vw;" +
                    "  var entry={el:el,tag:tag,role:role,text:t.slice(0,68),cx:Math.round(r.left+r.width/2),cy:Math.round(r.top+r.height/2),inView:visibleNow};" +
                    "  if(tag==='a'&&el.href&&el.href.indexOf('http')===0)entry.href=el.href.slice(0,130);" +
                    "  if(tag==='input'){entry.type=(el.type||'text').toLowerCase(); if(el.type==='checkbox'||el.type==='radio')entry.checked=!!el.checked; else if(el.value&&el.type!=='password')entry.val=String(el.value).slice(0,50);}" +
                    "  if(tag==='textarea'&&el.value)entry.val=String(el.value).slice(0,50);" +
                    "  if(tag==='select'){var opt=el.options&&el.options[el.selectedIndex]; entry.val=opt?(opt.text||opt.value).slice(0,40):'';}" +
                    "  if(visibleNow)inView.push(entry); else outView.push(entry);" +
                    "}" +
                    "var ordered=inView.concat(outView);" +
                    "var items=[];" +
                    "for(var m=0;m<ordered.length;m++){" +
                    "  var refId=m+1;" +
                    "  try{ordered[m].el.setAttribute('data-pb-ref',String(refId));}catch(_){}" +
                    "  if(m>=offset&&items.length<maxItems){" +
                    "    var o=ordered[m];" +
                    "    var item={ref:refId,tag:o.tag,text:o.text,cx:o.cx,cy:o.cy,inView:o.inView};" +
                    "    if(o.role)item.role=o.role;" +
                    "    if(o.type)item.type=o.type;" +
                    "    if(o.val)item.val=o.val;" +
                    "    if(o.checked!==undefined)item.checked=o.checked;" +
                    "    if(o.href)item.href=o.href;" +
                    "    items.push(item);" +
                    "  }" +
                    "}" +
                    "var body=(document.body?document.body.innerText:'').replace(/\\s+/g,' ').trim().slice(0,2600);" +
                    "var docH=Math.max(document.documentElement?document.documentElement.scrollHeight:0, document.body?document.body.scrollHeight:0);" +
                    "var scrollPct=docH>vh?Math.min(100,Math.round((window.scrollY+vh)/docH*100)):100;" +
                    "return JSON.stringify({url:location.href,title:document.title,text:body,items:items,totalItems:ordered.length,offset:offset,videos:vids,viewport:{w:vw,h:vh,scrollY:Math.round(window.scrollY||0),scrollHeight:docH,scrollPct:scrollPct}});" +
                    "}catch(e){return JSON.stringify({error:String(e)});}})";

    private static final class TabEntry {
        final int id;
        WebView web;
        String title = "";
        String url = "";
        volatile boolean loading = false;
        String lastError = "";
        /** 1C-1 网页 confirm/prompt 未决结果；切页/销毁时按取消各结算一次，绝不自动确认。 */
        JsResult pendingDialog;
        boolean pendingDialogIsPrompt;
        String pendingDialogDefault;
        android.app.AlertDialog dialogUi;
        /** 1C-2 后台标签就绪回调：独立于前台活跃标签的 pageReadyCallback。 */
        Runnable readyCallback;

        TabEntry(int id, WebView web) {
            this.id = id;
            this.web = web;
        }
    }

    private final Activity activity;
    private final FrameLayout overlayParent;
    private final WebView appWeb;
    private final android.graphics.RectF workspaceRect = new android.graphics.RectF();
    private long viewportSeq;
    private final FrameLayout fullscreenLayer;
    private final Events events;
    private final FrameLayout shell;
    private final FrameLayout collapsedOrb;
    private final TextView orbBadgeView;
    private final FrameLayout offscreenHost;
    /** 1C-2 后台巡检专用离屏容器：只挂 backgroundTab 临时标签，不与折叠态活跃页互抢。 */
    private final FrameLayout backgroundHost;
    private final LinearLayout inner;
    private final LinearLayout bar;
    private final LinearLayout moreBar;
    private final FrameLayout webHolder;
    private final TextView titleView;
    private final TextView translateBtn;
    private final TextView foldBtn;
    private final TextView moreBtn;
    private final TextView dockItemBtn;
    private final TextView uaItemBtn;
    private final TextView tabItemBtn;
    private final TextView landItemBtn;
    private final TextView fullItemBtn;
    private final TextView trModeBtn;
    private final TextView zoomItemBtn;
    private final TextView zoomOutBtn;
    private final View resizeCorner;
    private final View topSplitter;
    private final String mobileUa;
    private final Handler main = new Handler(Looper.getMainLooper());

    private final List<TabEntry> tabs = new ArrayList<>();
    private final List<String> recentDialogs = new ArrayList<>();
    private final List<String> recentConsole = new ArrayList<>();
    /** 第 5 批热点：截图缩放/JPEG/Base64 编码专用后台线程（避免占用主线程）。 */
    private final java.util.concurrent.ExecutorService encodeExecutor =
            java.util.concurrent.Executors.newSingleThreadExecutor(r -> {
                Thread t = new Thread(r, "polaris-browser-encode");
                t.setDaemon(true);
                return t;
            });
    private int tabSeq = 1;
    private int activeTabIndex = 0;

    private String mode = "hide"; // hide | floating | top | full | collapsed
    private String lastExpandedMode = "floating";
    private String modeBeforeLandscape = null;
    private boolean manualLandscape = false;
    private boolean isLandscape = false;
    private boolean moreOpen = false;
    private boolean desktopUa = true; // 默认 PC 电脑模式
    // v4 文字缩放：WebSettings.setTextZoom 跨 reload 原生保持，无需额外持久化
    private int textZoom = 100;
    private boolean translateActive = false;
    private boolean translateBusy = false;
    private String translateMode = "bilingual"; // bilingual | replace
    private int statusBarPx = 0;
    private int bottomInsetPx = 0;
    private int floatX = -1;
    private int floatY = -1;
    private int orbX = -1;
    private int orbY = -1;
    private int floatW = 0;
    private int floatH = 0;
    private int topBodyH = 0;
    // 悬浮窗几何持久化：进程重启后恢复用户上次拖出的窗口大小与位置（参照 MainActivity webview-cache 的用法）
    private static final String PREF_GEOM = "browser-geometry";
    private final SharedPreferences geomPrefs;
    // v4 标签会话持久化：重启后恢复上次打开的标签页（url/title 列表 + 活跃索引 + UA 模式）
    private static final String PREF_SESSION = "browser-session";
    private final SharedPreferences sessionPrefs;
    private Runnable pageReadyCallback = null;
    private View customVideoView;
    private WebChromeClient.CustomViewCallback customVideoCallback;

    BrowserEngine(Activity activity, FrameLayout overlayParent, FrameLayout fullscreenLayer, Events events, WebView appWeb) {
        this.appWeb = appWeb;
        appWeb.addOnLayoutChangeListener((v, l, t, r, b, ol, ot, or, ob) -> layoutWorkspace());
        this.activity = activity;
        this.overlayParent = overlayParent;
        this.fullscreenLayer = fullscreenLayer;
        this.events = events;
        this.geomPrefs = activity.getSharedPreferences(PREF_GEOM, Context.MODE_PRIVATE);
        this.sessionPrefs = activity.getSharedPreferences(PREF_SESSION, Context.MODE_PRIVATE);
        restoreFloatGeometry();

        // 离屏 1280x800 渲染容器（折叠后台态下把活跃 WebView 移到这里，懒加载与截图完全正常）
        offscreenHost = new FrameLayout(activity);
        offscreenHost.setTranslationX(-4000f);
        offscreenHost.setAlpha(0.01f);
        offscreenHost.setClickable(false);
        offscreenHost.setFocusable(false);

        // 1C-2 后台巡检专用离屏容器（browser_watch 临时标签，用完即关）
        backgroundHost = new FrameLayout(activity);
        backgroundHost.setTranslationX(-4000f);
        backgroundHost.setAlpha(0.01f);
        backgroundHost.setClickable(false);
        backgroundHost.setFocusable(false);

        shell = new FrameLayout(activity);
        shell.setVisibility(View.GONE);
        shell.setClipToOutline(true);

        inner = new LinearLayout(activity);
        inner.setOrientation(LinearLayout.VERTICAL);

        bar = new LinearLayout(activity);
        bar.setOrientation(LinearLayout.HORIZONTAL);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setBackgroundColor(Color.parseColor("#181B22"));
        bar.setPadding(dp(10), 0, dp(4), 0);

        titleView = new TextView(activity);
        titleView.setTextColor(Color.parseColor("#E8EBF2"));
        titleView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        titleView.setSingleLine(true);
        titleView.setEllipsize(TextUtils.TruncateAt.END);
        titleView.setText("轻浏览器 (PC)");
        titleView.setPadding(0, dp(6), dp(6), dp(6));

        translateBtn = makeBarBtn("译", v -> onTranslateBtnClick());
        foldBtn = makeBarBtn("折叠", v -> {
            setMoreOpen(false);
            applyMode("collapsed".equals(mode) ? lastExpandedMode : "collapsed");
        });
        moreBtn = makeBarBtn("⋯", v -> setMoreOpen(!moreOpen));
        TextView closeBtn = makeBarBtn("✕", v -> {
            setMoreOpen(false);
            releaseManualLandscape();
            applyMode("hide");
        });

        bar.addView(titleView, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        bar.addView(translateBtn);
        bar.addView(foldBtn);
        bar.addView(moreBtn);
        bar.addView(closeBtn);

        moreBar = new LinearLayout(activity);
        moreBar.setOrientation(LinearLayout.HORIZONTAL);
        moreBar.setGravity(Gravity.CENTER_VERTICAL);
        moreBar.setBackgroundColor(Color.parseColor("#1E222B"));
        moreBar.setPadding(dp(6), dp(3), dp(6), dp(3));
        moreBar.setVisibility(View.GONE);

        TextView backBtn = makeChipBtn("←", v -> {
            WebView w = activeWeb();
            if (w != null && w.canGoBack()) w.goBack();
        });
        TextView reloadBtn = makeChipBtn("刷新", v -> {
            WebView w = activeWeb();
            if (w != null) w.reload();
        });
        dockItemBtn = makeChipBtn("置顶", v -> {
            setMoreOpen(false);
            applyMode("floating".equals(mode) ? "top" : "floating");
        });
        fullItemBtn = makeChipBtn("全屏", v -> {
            setMoreOpen(false);
            applyMode("full".equals(mode) ? lastExpandedMode : "full");
        });
        landItemBtn = makeChipBtn("横屏", v -> {
            setMoreOpen(false);
            toggleManualLandscape();
        });
        uaItemBtn = makeChipBtn("手机版", v -> {
            setMoreOpen(false);
            setUserAgent(!desktopUa);
        });
        tabItemBtn = makeChipBtn("1页", v -> {
            if (tabs.size() > 1) {
                switchToTab((activeTabIndex + 1) % tabs.size());
            }
        });
        trModeBtn = makeChipBtn("双语", v -> {
            translateMode = "bilingual".equals(translateMode) ? "replace" : "bilingual";
            ((TextView) v).setText("bilingual".equals(translateMode) ? "双语" : "替换");
            try {
                events.emit(Events.BROWSER_TRANSLATE, new JSONObject().put("kind", "mode").put("mode", translateMode));
            } catch (Exception ignored) {}
            if (translateActive) {
                clearWebTranslation(null);
            }
        });
        // v4 收藏：无 payload 信令，页面侧读 store 当前页写入个人空间书签
        TextView bookmarkBtn = makeChipBtn("收藏", v -> {
            setMoreOpen(false);
            try {
                events.emit(Events.BROWSER_BOOKMARK, new JSONObject());
            } catch (Exception ignored) {}
        });
        // v4 缩放：文字缩放 50~200，跨 reload 由 WebSettings 原生保持
        zoomItemBtn = makeChipBtn("字+", v -> {
            int next = Math.min(200, textZoom + 10);
            applyTextZoom(next);
        });
        zoomOutBtn = makeChipBtn("字-", v -> {
            int next = Math.max(50, textZoom - 10);
            applyTextZoom(next);
        });

        moreBar.addView(backBtn);
        moreBar.addView(reloadBtn);
        moreBar.addView(dockItemBtn);
        moreBar.addView(fullItemBtn);
        moreBar.addView(landItemBtn);
        moreBar.addView(uaItemBtn);
        moreBar.addView(tabItemBtn);
        moreBar.addView(trModeBtn);
        moreBar.addView(bookmarkBtn);
        moreBar.addView(zoomOutBtn);
        moreBar.addView(zoomItemBtn);

        webHolder = new FrameLayout(activity);
        webHolder.setBackgroundColor(Color.BLACK);

        // 读取并清洗系统默认移动 UA（剥离 ; wv) 标记避免反爬与登录拦截）
        WebView probeWeb = new WebView(activity);
        String rawMobile = probeWeb.getSettings().getUserAgentString();
        mobileUa = (rawMobile == null ? DESKTOP_UA : rawMobile)
                .replace("; wv)", ")")
                .replace("Version/4.0 ", "");

        TabEntry firstTab = new TabEntry(tabSeq++, probeWeb);
        configureTabWebView(firstTab);
        tabs.add(firstTab);
        activeTabIndex = 0;
        webHolder.addView(probeWeb, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        TextView grip = new TextView(activity);
        grip.setText("◢");
        grip.setTextColor(Color.parseColor("#B8C4DC"));
        grip.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f);
        grip.setGravity(Gravity.BOTTOM | Gravity.END);
        grip.setPadding(0, 0, dp(3), dp(1));
        GradientDrawable gripBg = new GradientDrawable();
        gripBg.setColor(Color.parseColor("#55111318"));
        gripBg.setCornerRadius(dp(6));
        grip.setBackground(gripBg);
        webHolder.addView(grip, new FrameLayout.LayoutParams(dp(26), dp(26), Gravity.BOTTOM | Gravity.END));
        resizeCorner = grip;

        FrameLayout splitBar = new FrameLayout(activity);
        splitBar.setBackgroundColor(Color.parseColor("#181B22"));
        View pill = new View(activity);
        GradientDrawable pillBg = new GradientDrawable();
        pillBg.setColor(Color.parseColor("#4B5568"));
        pillBg.setCornerRadius(dp(2));
        pill.setBackground(pillBg);
        splitBar.addView(pill, new FrameLayout.LayoutParams(dp(36), dp(4), Gravity.CENTER));
        topSplitter = splitBar;

        inner.addView(bar, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(36)));
        inner.addView(moreBar, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        inner.addView(webHolder, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));
        inner.addView(topSplitter, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(14)));

        shell.addView(inner, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        // 折叠态 46dp 圆形悬浮球（零占行、可拖拽贴边、单击展开、长按菜单）
        collapsedOrb = new FrameLayout(activity);
        collapsedOrb.setVisibility(View.GONE);
        GradientDrawable orbBg = new GradientDrawable();
        orbBg.setShape(GradientDrawable.OVAL);
        orbBg.setColor(Color.parseColor("#E8181B22"));
        orbBg.setStroke(dp(1), Color.parseColor("#667B86FF"));
        collapsedOrb.setBackground(orbBg);
        collapsedOrb.setElevation(dp(8));

        TextView orbIcon = new TextView(activity);
        orbIcon.setText("🌐");
        orbIcon.setTextSize(TypedValue.COMPLEX_UNIT_SP, 17f);
        orbIcon.setGravity(Gravity.CENTER);
        collapsedOrb.addView(orbIcon, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        orbBadgeView = new TextView(activity);
        orbBadgeView.setTextColor(Color.WHITE);
        orbBadgeView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 9.5f);
        orbBadgeView.setGravity(Gravity.CENTER);
        GradientDrawable badgeBg = new GradientDrawable();
        badgeBg.setColor(Color.parseColor("#4F5BFF"));
        badgeBg.setCornerRadius(dp(8));
        orbBadgeView.setBackground(badgeBg);
        orbBadgeView.setPadding(dp(4), 0, dp(4), 0);
        orbBadgeView.setVisibility(View.GONE);
        FrameLayout.LayoutParams badgeLp = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, dp(15), Gravity.TOP | Gravity.END);
        collapsedOrb.addView(orbBadgeView, badgeLp);

        setupFloatingDrag();
        setupCornerResize();
        setupTopSplitterDrag();
        setupCollapsedOrbTouch();

        int idx = Math.max(0, overlayParent.indexOfChild(fullscreenLayer));
        overlayParent.addView(offscreenHost, idx, new FrameLayout.LayoutParams(OFFSCREEN_W, OFFSCREEN_H));
        overlayParent.addView(backgroundHost, idx, new FrameLayout.LayoutParams(OFFSCREEN_W, OFFSCREEN_H));
        overlayParent.addView(shell, idx + 1, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(36)));
        overlayParent.addView(collapsedOrb, idx + 2, new FrameLayout.LayoutParams(dp(46), dp(46)));

        // v4 标签会话恢复：所有 UI 与首标签就绪后回放上次快照（mode 保持 hide 不弹窗）
        restoreSessionSnapshot();
    }

    private TabEntry activeTab() {
        if (tabs.isEmpty()) return null;
        if (activeTabIndex < 0 || activeTabIndex >= tabs.size()) activeTabIndex = 0;
        return tabs.get(activeTabIndex);
    }

    private WebView activeWeb() {
        TabEntry t = activeTab();
        return t != null ? t.web : null;
    }

    private void configureTabWebView(TabEntry tab) {
        WebView w = tab.web;
        w.setBackgroundColor(Color.BLACK);
        WebSettings s = w.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setLoadWithOverviewMode(true);
        s.setUseWideViewPort(true);
        s.setBuiltInZoomControls(true);
        s.setDisplayZoomControls(false);
        s.setSupportMultipleWindows(true);
        s.setJavaScriptCanOpenWindowsAutomatically(true);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setUserAgentString(desktopUa ? DESKTOP_UA : mobileUa);

        CookieManager cm = CookieManager.getInstance();
        cm.setAcceptCookie(true);
        cm.setAcceptThirdPartyCookies(w, true);

        w.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri u = request.getUrl();
                if (u == null) return true;
                String scheme = u.getScheme() == null ? "" : u.getScheme().toLowerCase(Locale.ROOT);
                String host = u.getHost() == null ? "" : u.getHost().toLowerCase(Locale.ROOT);
                if (isLoopbackHost(host)) return true;
                if (!"http".equals(scheme) && !"https".equals(scheme) && !"about".equals(scheme)) return true;
                return false;
            }

            @Override
            public void onPageStarted(WebView view, String url, Bitmap favicon) {
                tab.loading = true;
                tab.lastError = "";
                if (url != null) tab.url = url;
                if (tab == activeTab()) {
                    view.evaluateJavascript(DESKTOP_VIEWPORT_JS + "(" + desktopUa + ");", null);
                }
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                tab.loading = false;
                if (url != null) tab.url = url;
                String t = view.getTitle();
                if (t != null && !t.trim().isEmpty()) tab.title = t.trim();
                else if (url != null) tab.title = url;
                if (tab == activeTab()) {
                    translateActive = false;
                    translateBusy = false;
                    updateTranslateBtnUi();
                    refreshBarTitle();
                    if ("workspace".equals(mode)) emitLayoutReserve(0);
                }
                view.evaluateJavascript(DESKTOP_VIEWPORT_JS + "(" + desktopUa + ");", null);
                // v4 标签会话快照：url/title 在此最终确定，逐标签触发即逐次落盘
                saveSessionSnapshot();
                // 1C-2 后台巡检标签就绪：非活跃标签自己的 readyCallback（每标签独立结算一次）
                if (tab != activeTab() && tab.readyCallback != null) {
                    Runnable tabReady = tab.readyCallback;
                    tab.readyCallback = null;
                    main.postDelayed(tabReady, 260);
                }
                if (tab == activeTab()) {
                    Runnable cb = pageReadyCallback;
                    if (cb != null) {
                        pageReadyCallback = null;
                        main.postDelayed(cb, 260);
                    }
                }
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request != null && request.isForMainFrame() && error != null) {
                    tab.lastError = String.valueOf(error.getDescription());
                }
            }

            @Override
            public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                main.post(() -> recoverCrashedTab(tab));
                return true;
            }
        });

        w.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onReceivedTitle(WebView view, String title) {
                if (title != null && !title.trim().isEmpty()) {
                    tab.title = title.trim();
                    if (tab == activeTab()) refreshBarTitle();
                }
            }

            @Override
            public boolean onCreateWindow(WebView view, boolean isDialog, boolean isUserGesture, Message resultMsg) {
                if (resultMsg == null || !(resultMsg.obj instanceof WebView.WebViewTransport)) return false;
                TabEntry child = createNewTab(null, true);
                ((WebView.WebViewTransport) resultMsg.obj).setWebView(child.web);
                resultMsg.sendToTarget();
                return true;
            }

            @Override
            public void onCloseWindow(WebView window) {
                for (int i = 0; i < tabs.size(); i++) {
                    if (tabs.get(i).web == window && tabs.size() > 1) {
                        closeTabAt(i);
                        break;
                    }
                }
            }

            @Override
            public boolean onJsAlert(WebView view, String url, String message, JsResult result) {
                pushDialog("alert: " + (message == null ? "" : message));
                handleJsDialog(tab, null, message, null, result);
                return true;
            }

            @Override
            public boolean onJsConfirm(WebView view, String url, String message, JsResult result) {
                pushDialog("confirm: " + (message == null ? "" : message));
                handleJsDialog(tab, null, message, null, result);
                return true;
            }

            @Override
            public boolean onJsPrompt(WebView view, String url, String message, String defaultValue, JsPromptResult result) {
                pushDialog("prompt: " + (message == null ? "" : message));
                handleJsDialog(tab, null, message, defaultValue, result);
                return true;
            }

            @Override
            public boolean onConsoleMessage(ConsoleMessage cm) {
                if (cm != null && cm.messageLevel() == ConsoleMessage.MessageLevel.ERROR) {
                    pushConsole("[ERR] " + cm.message());
                }
                return super.onConsoleMessage(cm);
            }

            @Override
            public void onShowCustomView(View view, CustomViewCallback callback) {
                if (customVideoView != null) {
                    callback.onCustomViewHidden();
                    return;
                }
                customVideoView = view;
                customVideoCallback = callback;
                fullscreenLayer.removeAllViews();
                fullscreenLayer.addView(view, new FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
                fullscreenLayer.setVisibility(View.VISIBLE);
                activity.setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE);
            }

            @Override
            public void onHideCustomView() {
                exitVideoFullscreen();
            }
        });
    }

    private void pushDialog(String msg) {
        recentDialogs.add(msg.length() > 140 ? msg.substring(0, 140) : msg);
        while (recentDialogs.size() > 8) recentDialogs.remove(0);
    }

    /**
     * 1C-1 网页 confirm/alert/prompt 由用户选择：
     * - 前台形态弹原生对话框，用户点「确定/取消」各只结算一次；
     * - 后台（折叠）态不代替用户确认：按取消结算一次并记录，绝不自动代填 prompt；
     * - 切换标签、隐藏/销毁时结算旧标签的未决对话框（按取消），同一 JsResult 只结算一次。
     */
    private void handleJsDialog(TabEntry tab, View anchor, String message, String defaultValue, JsResult result) {
        // 后台折叠/隐藏态：不打扰用户，按「取消」结算一次（不自动确认、不代填）
        if (!isForegroundMode()) {
            pushDialog("后台 confirm/alert 已按取消跳过");
            try { result.cancel(); } catch (Exception ignored) {}
            return;
        }
        // 同一标签同时只保留一个未决网页对话框：旧的按取消结算
        settleTabDialog(tab, false, null);
        tab.pendingDialog = result;
        tab.pendingDialogIsPrompt = result instanceof JsPromptResult;
        tab.pendingDialogDefault = defaultValue;
        showNativeJsDialog(tab, message == null ? "" : message, defaultValue);
    }

    /** floating/top/full/workspace 视为前台（用户可交互）；折叠与关闭视为后台。 */
    private boolean isForegroundMode() {
        return "floating".equals(mode) || "top".equals(mode) || "full".equals(mode) || "workspace".equals(mode);
    }

    private void showNativeJsDialog(TabEntry tab, String message, String defaultValue) {
        settleTabDialogUi(tab);
        android.app.AlertDialog.Builder b = new android.app.AlertDialog.Builder(activity)
                .setTitle(tab.title == null || tab.title.isEmpty() ? "网页确认" : tab.title)
                .setMessage(message)
                .setOnCancelListener(di -> settleTabDialog(tab, false, null))
                .setNeutralButton("关闭网页", (di, which) -> settleTabDialog(tab, false, null));
        if (tab.pendingDialogIsPrompt) {
            final android.widget.EditText input = new android.widget.EditText(activity);
            input.setText(defaultValue == null ? "" : defaultValue);
            b.setView(input)
                    .setPositiveButton("确定", (di, which) -> settleTabDialog(tab, true, input.getText().toString()))
                    .setNegativeButton("取消", (di, which) -> settleTabDialog(tab, false, null));
        } else {
            b.setPositiveButton("确定", (di, which) -> settleTabDialog(tab, true, null))
                    .setNegativeButton("取消", (di, which) -> settleTabDialog(tab, false, null));
        }
        try {
            tab.dialogUi = b.show();
        } catch (Exception e) {
            settleTabDialog(tab, false, null);
        }
    }

    /** 结算某标签未决的网页对话框；ok=false 时若有 prompt 文本则带回，同一 JsResult 只结算一次。 */
    private void settleTabDialog(TabEntry tab, boolean ok, String promptValue) {
        JsResult pending = tab.pendingDialog;
        tab.pendingDialog = null;
        if (pending == null) return;
        settleTabDialogUi(tab);
        try {
            if (ok && pending instanceof JsPromptResult && tab.pendingDialogIsPrompt) {
                ((JsPromptResult) pending).confirm(promptValue == null ? "" : promptValue);
            } else if (ok) {
                pending.confirm();
            } else {
                pending.cancel();
            }
        } catch (Exception ignored) {
            // JsResult 已被 WebView 侧回收：不再二次结算
        }
        tab.pendingDialogIsPrompt = false;
        tab.pendingDialogDefault = null;
    }

    private void settleTabDialogUi(TabEntry tab) {
        if (tab.dialogUi != null) {
            try { tab.dialogUi.dismiss(); } catch (Exception ignored) {}
            tab.dialogUi = null;
        }
    }

    /** 切换标签 / 折叠 / 关闭前调用：旧标签的未决网页对话框按取消各结算一次。 */
    private void settleAllDialogsExcept(TabEntry keep) {
        for (TabEntry t : tabs) {
            if (t != keep) settleTabDialog(t, false, null);
        }
    }

    private void pushConsole(String msg) {
        recentConsole.add(msg.length() > 180 ? msg.substring(0, 180) : msg);
        while (recentConsole.size() > 12) recentConsole.remove(0);
    }

    private void recoverCrashedTab(TabEntry tab) {
        String lastUrl = tab.url;
        // 渲染进程崩溃后 WebView 已不可用，未决对话框按取消结算一次
        settleTabDialog(tab, false, null);
        WebView old = tab.web;
        detachFromParent(old);
        try { old.destroy(); } catch (Exception ignored) {}
        WebView fresh = new WebView(activity);
        tab.web = fresh;
        tab.loading = false;
        tab.lastError = "渲染进程已自动恢复";
        configureTabWebView(tab);
        if (tab == activeTab()) mountActiveWebView();
        if (lastUrl != null && lastUrl.startsWith("http")) fresh.loadUrl(lastUrl);
    }

    private TabEntry createNewTab(String initialUrl, boolean switchNow) {
        if (tabs.size() >= MAX_TABS) {
            int evict = activeTabIndex == 0 ? 1 : 0;
            closeTabAt(evict);
        }
        WebView w = new WebView(activity);
        TabEntry entry = new TabEntry(tabSeq++, w);
        configureTabWebView(entry);
        tabs.add(entry);
        if (switchNow) {
            activeTabIndex = tabs.size() - 1;
            mountActiveWebView();
        }
        if (initialUrl != null && initialUrl.startsWith("http")) {
            entry.loading = true;
            entry.url = initialUrl;
            w.loadUrl(initialUrl);
        }
        refreshTabIndicator();
        return entry;
    }

    private void switchToTab(int idx) {
        if (idx < 0 || idx >= tabs.size()) return;
        // 1C-1 切页只结算一次：离开的标签若有未决网页对话框，按取消结算
        settleAllDialogsExcept(tabs.get(idx));
        activeTabIndex = idx;
        bumpNavSeq(); // 2D 切签导致地址变化，也递增导航序号
        mountActiveWebView();
        refreshBarTitle();
        refreshTabIndicator();
    }

    private void closeTabAt(int idx) {
        if (idx < 0 || idx >= tabs.size()) return;
        if (tabs.size() == 1) {
            WebView w = tabs.get(0).web;
            settleTabDialog(tabs.get(0), false, null);
            w.loadUrl("about:blank");
            tabs.get(0).url = "";
            tabs.get(0).title = "";
            return;
        }
        TabEntry removed = tabs.remove(idx);
        // 1C-1 关页只结算一次：被关标签的未决对话框按取消结算
        settleTabDialog(removed, false, null);
        detachFromParent(removed.web);
        try {
            removed.web.loadUrl("about:blank");
            removed.web.destroy();
        } catch (Exception ignored) {}
        if (activeTabIndex >= tabs.size()) activeTabIndex = tabs.size() - 1;
        mountActiveWebView();
        refreshBarTitle();
        refreshTabIndicator();
    }

    private static void detachFromParent(View v) {
        if (v != null && v.getParent() instanceof ViewGroup) {
            ((ViewGroup) v.getParent()).removeView(v);
        }
    }

    private void mountActiveWebView() {
        WebView w = activeWeb();
        if (w == null) return;
        // 清理其余标签的挂接，避免多层重叠（后台巡检标签留 in backgroundHost，不影响加载）
        for (TabEntry t : tabs) {
            if (t.web != w && t.web.getParent() != backgroundHost) detachFromParent(t.web);
        }
        if ("collapsed".equals(mode)) {
            if (w.getParent() != offscreenHost) {
                detachFromParent(w);
                offscreenHost.removeAllViews();
                offscreenHost.addView(w, new FrameLayout.LayoutParams(OFFSCREEN_W, OFFSCREEN_H));
            }
        } else {
            if (w.getParent() != webHolder) {
                detachFromParent(w);
                webHolder.addView(w, 0, new FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
            }
        }
    }

    private void refreshBarTitle() {
        TabEntry t = activeTab();
        String base = (t != null && !t.title.isEmpty()) ? t.title : "轻浏览器";
        String tag = desktopUa ? "[PC] " : "[手机] ";
        String tabTag = tabs.size() > 1 ? ("(" + (activeTabIndex + 1) + "/" + tabs.size() + ") ") : "";
        titleView.setText(tag + tabTag + base);
    }

    private void refreshTabIndicator() {
        tabItemBtn.setText(tabs.size() + "页");
        if (tabs.size() > 1) {
            orbBadgeView.setText(String.valueOf(tabs.size()));
            orbBadgeView.setVisibility(View.VISIBLE);
        } else {
            orbBadgeView.setVisibility(View.GONE);
        }
    }

    void updateSafeInsets(int topPx, int bottomPx) {
        boolean changed = (topPx != statusBarPx || bottomPx != bottomInsetPx);
        statusBarPx = Math.max(0, topPx);
        bottomInsetPx = Math.max(0, bottomPx);
        if (changed && isActive()) {
            applyMode(mode);
        }
    }

    void onOrientationChanged(boolean landscape) {
        isLandscape = landscape;
        if (!isActive()) return;
        if (landscape) {
            if ("floating".equals(mode) || "top".equals(mode)) {
                modeBeforeLandscape = mode;
                applyMode("full");
            } else {
                applyMode(mode);
            }
        } else {
            if (modeBeforeLandscape != null && "full".equals(mode) && !manualLandscape) {
                String restore = modeBeforeLandscape;
                modeBeforeLandscape = null;
                applyMode(restore);
            } else {
                applyMode(mode);
            }
        }
    }

    private void toggleManualLandscape() {
        if (manualLandscape) {
            releaseManualLandscape();
            applyMode(lastExpandedMode);
        } else {
            manualLandscape = true;
            if ("floating".equals(mode) || "top".equals(mode)) modeBeforeLandscape = mode;
            activity.setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE);
            applyMode("full");
        }
    }

    private void releaseManualLandscape() {
        if (!manualLandscape) return;
        manualLandscape = false;
        activity.setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED);
    }

    private int topAnchorPx() {
        return statusBarPx + dp(52);
    }

    private int bottomSafePx() {
        return Math.max(bottomInsetPx + dp(8), dp(112));
    }

    private void setMoreOpen(boolean on) {
        moreOpen = on;
        moreBar.setVisibility(on ? View.VISIBLE : View.GONE);
        if (isActive() && "top".equals(mode)) {
            applyMode("top");
        }
    }

    private void setupFloatingDrag() {
        titleView.setOnTouchListener(new View.OnTouchListener() {
            float downX, downY;
            int initX, initY;

            @Override
            public boolean onTouch(View v, MotionEvent e) {
                if (!"floating".equals(mode)) return false;
                FrameLayout.LayoutParams lp = (FrameLayout.LayoutParams) shell.getLayoutParams();
                switch (e.getAction()) {
                    case MotionEvent.ACTION_DOWN:
                        downX = e.getRawX();
                        downY = e.getRawY();
                        initX = lp.leftMargin;
                        initY = lp.topMargin;
                        return true;
                    case MotionEvent.ACTION_MOVE:
                        int dx = Math.round(e.getRawX() - downX);
                        int dy = Math.round(e.getRawY() - downY);
                        DisplayMetrics dm = activity.getResources().getDisplayMetrics();
                        int minX = dp(8);
                        int maxX = Math.max(minX, dm.widthPixels - lp.width - dp(8));
                        int minY = topAnchorPx() + dp(4);
                        int maxY = Math.max(minY, dm.heightPixels - lp.height - bottomSafePx());
                        floatX = Math.max(minX, Math.min(maxX, initX + dx));
                        floatY = Math.max(minY, Math.min(maxY, initY + dy));
                        lp.leftMargin = floatX;
                        lp.topMargin = floatY;
                        shell.setLayoutParams(lp);
                        return true;
                    case MotionEvent.ACTION_UP:
                    case MotionEvent.ACTION_CANCEL:
                        saveFloatGeometry();
                        return true;
                    default:
                        return true;
                }
            }
        });
    }

    private void setupCornerResize() {
        resizeCorner.setOnTouchListener(new View.OnTouchListener() {
            float downX, downY;
            int initW, initH;

            @Override
            public boolean onTouch(View v, MotionEvent e) {
                if (!"floating".equals(mode)) return false;
                FrameLayout.LayoutParams lp = (FrameLayout.LayoutParams) shell.getLayoutParams();
                switch (e.getAction()) {
                    case MotionEvent.ACTION_DOWN:
                        downX = e.getRawX();
                        downY = e.getRawY();
                        initW = lp.width;
                        initH = lp.height;
                        return true;
                    case MotionEvent.ACTION_MOVE:
                        int dx = Math.round(e.getRawX() - downX);
                        int dy = Math.round(e.getRawY() - downY);
                        DisplayMetrics dm = activity.getResources().getDisplayMetrics();
                        int maxW = Math.max(dp(200), dm.widthPixels - lp.leftMargin - dp(8));
                        int maxH = Math.max(dp(150), dm.heightPixels - lp.topMargin - bottomSafePx());
                        floatW = Math.max(dp(180), Math.min(maxW, initW + dx));
                        floatH = Math.max(dp(136), Math.min(maxH, initH + dy));
                        lp.width = floatW;
                        lp.height = floatH;
                        shell.setLayoutParams(lp);
                        return true;
                    case MotionEvent.ACTION_UP:
                    case MotionEvent.ACTION_CANCEL:
                        saveFloatGeometry();
                        return true;
                    default:
                        return true;
                }
            }
        });
    }

    /** 悬浮窗几何持久化：读上次保存的大小/位置；字段非法或未存过时保持 -1/0（走居中偏上默认值） */
    private void restoreFloatGeometry() {
        try {
            floatX = geomPrefs.getInt("floatX", -1);
            floatY = geomPrefs.getInt("floatY", -1);
            floatW = geomPrefs.getInt("floatW", 0);
            floatH = geomPrefs.getInt("floatH", 0);
        } catch (Exception e) {
            floatX = -1; floatY = -1; floatW = 0; floatH = 0;
        }
    }

    private void saveFloatGeometry() {
        try {
            geomPrefs.edit()
                    .putInt("floatX", floatX)
                    .putInt("floatY", floatY)
                    .putInt("floatW", floatW)
                    .putInt("floatH", floatH)
                    .apply();
        } catch (Exception ignored) {
        }
    }

    private void setupTopSplitterDrag() {
        topSplitter.setOnTouchListener(new View.OnTouchListener() {
            float downY;
            int initH;

            @Override
            public boolean onTouch(View v, MotionEvent e) {
                if (!"top".equals(mode)) return false;
                FrameLayout.LayoutParams lp = (FrameLayout.LayoutParams) shell.getLayoutParams();
                switch (e.getAction()) {
                    case MotionEvent.ACTION_DOWN:
                        downY = e.getRawY();
                        initH = lp.height;
                        return true;
                    case MotionEvent.ACTION_MOVE:
                        int dy = Math.round(e.getRawY() - downY);
                        DisplayMetrics dm = activity.getResources().getDisplayMetrics();
                        int minH = dp(160);
                        int maxH = Math.max(minH, Math.round((dm.heightPixels - topAnchorPx() - dp(120)) * 0.78f));
                        int nextH = Math.max(minH, Math.min(maxH, initH + dy));
                        topBodyH = nextH;
                        lp.height = nextH;
                        shell.setLayoutParams(lp);
                        emitLayoutReserve(nextH + dp(8));
                        return true;
                    default:
                        return true;
                }
            }
        });
    }

    private void setupCollapsedOrbTouch() {
        collapsedOrb.setOnTouchListener(new View.OnTouchListener() {
            float downX, downY;
            int initX, initY;
            boolean moved = false;
            boolean longPressed = false;
            final Runnable longPressTask = new Runnable() {
                @Override
                public void run() {
                    if (moved) return;
                    longPressed = true;
                    showOrbQuickMenu();
                }
            };

            @Override
            public boolean onTouch(View v, MotionEvent e) {
                if (!"collapsed".equals(mode)) return false;
                FrameLayout.LayoutParams lp = (FrameLayout.LayoutParams) collapsedOrb.getLayoutParams();
                int orbSize = dp(46);
                DisplayMetrics dm = activity.getResources().getDisplayMetrics();
                int screenW = Math.max(dp(320), dm.widthPixels);
                int screenH = Math.max(dp(360), dm.heightPixels);
                int minX = dp(8);
                int maxX = Math.max(minX, screenW - orbSize - dp(8));
                int minY = topAnchorPx() + dp(6);
                int maxY = Math.max(minY, screenH - orbSize - bottomSafePx());

                switch (e.getAction()) {
                    case MotionEvent.ACTION_DOWN:
                        downX = e.getRawX();
                        downY = e.getRawY();
                        initX = lp.leftMargin;
                        initY = lp.topMargin;
                        moved = false;
                        longPressed = false;
                        collapsedOrb.setAlpha(1f);
                        main.removeCallbacks(longPressTask);
                        main.postDelayed(longPressTask, 500);
                        return true;
                    case MotionEvent.ACTION_MOVE:
                        float dx = e.getRawX() - downX;
                        float dy = e.getRawY() - downY;
                        if (!moved && Math.hypot(dx, dy) > dp(6)) {
                            moved = true;
                            main.removeCallbacks(longPressTask);
                        }
                        if (moved) {
                            orbX = Math.max(minX, Math.min(maxX, initX + Math.round(dx)));
                            orbY = Math.max(minY, Math.min(maxY, initY + Math.round(dy)));
                            lp.leftMargin = orbX;
                            lp.topMargin = orbY;
                            collapsedOrb.setLayoutParams(lp);
                        }
                        return true;
                    case MotionEvent.ACTION_UP:
                    case MotionEvent.ACTION_CANCEL:
                        main.removeCallbacks(longPressTask);
                        if (!moved && !longPressed && e.getAction() == MotionEvent.ACTION_UP) {
                            applyMode(lastExpandedMode);
                            return true;
                        }
                        if (moved) {
                            // 距左右边缘 <= 56dp 自动贴边吸附
                            int snapDist = dp(56);
                            int center = orbX + orbSize / 2;
                            if (center <= snapDist || screenW - center <= snapDist) {
                                orbX = center <= screenW / 2 ? minX : maxX;
                                lp.leftMargin = orbX;
                                collapsedOrb.setLayoutParams(lp);
                            }
                        }
                        return true;
                    default:
                        return true;
                }
            }
        });
    }

    private void showOrbQuickMenu() {
        PopupMenu menu = new PopupMenu(activity, collapsedOrb);
        menu.getMenu().add(0, 1, 0, "展开轻浏览器");
        menu.getMenu().add(0, 2, 1, "切换悬浮窗");
        menu.getMenu().add(0, 3, 2, "切换置顶分屏");
        menu.getMenu().add(0, 4, 3, "关闭轻浏览器");
        menu.setOnMenuItemClickListener(item -> {
            int id = item.getItemId();
            if (id == 1) applyMode(lastExpandedMode);
            else if (id == 2) applyMode("floating");
            else if (id == 3) applyMode("top");
            else if (id == 4) {
                releaseManualLandscape();
                applyMode("hide");
            }
            return true;
        });
        menu.show();
    }

    boolean isActive() {
        return !"hide".equals(mode);
    }

    boolean handleBackPressed() {
        if (customVideoView != null) {
            exitVideoFullscreen();
            return true;
        }
        if ("full".equals(mode)) {
            WebView w = activeWeb();
            if (w != null && w.canGoBack()) w.goBack();
            else {
                releaseManualLandscape();
                applyMode(modeBeforeLandscape != null ? modeBeforeLandscape : lastExpandedMode);
                modeBeforeLandscape = null;
            }
            return true;
        }
        return false;
    }

    void destroy() {
        exitVideoFullscreen();
        releaseManualLandscape();
        // 1C-1 销毁只结算一次：所有未决网页对话框按取消结算后销毁
        settleAllDialogsExcept(null);
        for (TabEntry t : tabs) {
            try {
                detachFromParent(t.web);
                t.web.loadUrl("about:blank");
                t.web.destroy();
            } catch (Exception ignored) {}
        }
        tabs.clear();
        encodeExecutor.shutdownNow();
    }

    private void exitVideoFullscreen() {
        if (customVideoView == null) return;
        fullscreenLayer.removeAllViews();
        fullscreenLayer.setVisibility(View.GONE);
        customVideoView = null;
        if (customVideoCallback != null) {
            try { customVideoCallback.onCustomViewHidden(); } catch (Exception ignored) {}
            customVideoCallback = null;
        }
        if (!manualLandscape) activity.setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED);
    }

    private TextView makeBarBtn(String text, View.OnClickListener onClick) {
        TextView b = new TextView(activity);
        b.setText(text);
        b.setTextColor(Color.parseColor("#CFD5E2"));
        b.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
        b.setPadding(dp(7), dp(5), dp(7), dp(5));
        b.setOnClickListener(onClick);
        return b;
    }

    private TextView makeChipBtn(String text, View.OnClickListener onClick) {
        TextView b = new TextView(activity);
        b.setText(text);
        b.setTextColor(Color.parseColor("#DCE2EE"));
        b.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f);
        b.setPadding(dp(7), dp(4), dp(7), dp(4));
        GradientDrawable bg = new GradientDrawable();
        bg.setColor(Color.parseColor("#282D39"));
        bg.setCornerRadius(dp(6));
        b.setBackground(bg);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.setMarginEnd(dp(4));
        b.setLayoutParams(lp);
        b.setOnClickListener(onClick);
        return b;
    }

    private int dp(int v) {
        return Math.round(TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, activity.getResources().getDisplayMetrics()));
    }

    private int pxToDp(int px) {
        float d = activity.getResources().getDisplayMetrics().density;
        return d > 0 ? Math.round(px / d) : px;
    }

    /** 2D 导航序号：每次当前标签的导航/切签递增，browser-layout 带给前端过滤迟到地址回报。 */
    private int navSeq;

    private void emitLayoutReserve(int reservePx) {
        if (events == null) return;
        try {
            JSONObject o = new JSONObject();
            o.put("mode", mode);
            if ("workspace".equals(mode)) {
                o.put("workspace", true);
                TabEntry current = activeTab();
                if (current != null) o.put("url", current.url);
                // 2D 迟到回调过滤：带上导航序号，前端只接受更新的导航地址
                o.put("navSeq", navSeq);
            }
            o.put("reserveTopDp", Math.max(0, pxToDp(reservePx)));
            events.emit(Events.BROWSER_LAYOUT, o);
        } catch (Exception ignored) {
        }
    }

    /** 当前标签发生导航（或切签导致地址变化）时递增导航序号。 */
    private void bumpNavSeq() {
        navSeq++;
    }

    private static boolean isLoopbackHost(String host) {
        if (host == null || host.isEmpty()) return false;
        return host.equals("localhost") || host.equals("127.0.0.1") || host.equals("::1")
                || host.equals("[::1]") || host.startsWith("127.") || host.equals("0.0.0.0");
    }

    private void setUserAgent(boolean desktop) {
        desktopUa = desktop;
        String uaStr = desktop ? DESKTOP_UA : mobileUa;
        for (TabEntry t : tabs) {
            t.web.getSettings().setUserAgentString(uaStr);
        }
        uaItemBtn.setText(desktop ? "手机版" : "PC版");
        refreshBarTitle();
        WebView w = activeWeb();
        if (w != null && w.getUrl() != null && w.getUrl().startsWith("http")) {
            w.evaluateJavascript(DESKTOP_VIEWPORT_JS + "(" + desktopUa + ");", null);
            w.reload();
        }
    }

    /** v4 文字缩放：对所有标签生效（WebSettings 级别，跨 reload/reload UA 均保持），并同步按钮文案。 */
    private void applyTextZoom(int zoom) {
        textZoom = Math.max(50, Math.min(200, zoom));
        for (TabEntry t : tabs) {
            t.web.getSettings().setTextZoom(textZoom);
        }
        zoomItemBtn.setText(textZoom >= 200 ? "字大" : "字+");
        zoomOutBtn.setText(textZoom <= 50 ? "字小" : "字-");
        refreshBarTitle();
    }

    /**
     * v4 标签会话快照：把当前标签（url/title）+ 活跃索引 + UA 模式写入 SharedPreferences。
     * 写入时机：onPageFinished（逐标签最终确定 url/title）与 applyMode("hide")（关闭时最终落盘）。
     */
    private void saveSessionSnapshot() {
        try {
            JSONArray arr = new JSONArray();
            for (TabEntry t : tabs) {
                String url = t.url == null ? "" : t.url;
                if (url.isEmpty() || "about:blank".equals(url)) continue;
                Uri u = Uri.parse(url);
                if (!"http".equals(u.getScheme() == null ? "" : u.getScheme().toLowerCase(Locale.ROOT))
                        && !"https".equals(u.getScheme() == null ? "" : u.getScheme().toLowerCase(Locale.ROOT))) continue;
                if (isLoopbackHost(u.getHost() == null ? "" : u.getHost().toLowerCase(Locale.ROOT))) continue;
                arr.put(new JSONObject().put("url", url).put("title", t.title == null ? url : t.title));
            }
            sessionPrefs.edit()
                    .putString("tabs", arr.toString())
                    .putInt("active", activeTabIndex)
                    .putBoolean("desktopUa", desktopUa)
                    .putInt("textZoom", textZoom)
                    .apply();
        } catch (Exception ignored) {
        }
    }

    /**
     * v4 标签会话恢复：构造完成后回放上次快照。首个空白标签直接复用，其余 createNewTab。
     * 恢复只 loadUrl 不弹 UI（mode 保持 hide），用户下次打开看到的就是上次的标签。
     */
    private void restoreSessionSnapshot() {
        try {
            String raw = sessionPrefs.getString("tabs", null);
            if (raw == null || raw.isEmpty()) return;
            JSONArray arr = new JSONArray(raw);
            if (arr.length() == 0) return;
            desktopUa = sessionPrefs.getBoolean("desktopUa", true);
            int savedZoom = sessionPrefs.getInt("textZoom", 100);
            TabEntry first = tabs.isEmpty() ? null : tabs.get(0);
            // 首个标签在构造早期已按默认 UA 配置，恢复的 UA 偏好需补应用；后续 createNewTab 走 configureTabWebView 自动生效
            if (first != null && !desktopUa) {
                first.web.getSettings().setUserAgentString(mobileUa);
            }
            int restoreCount = 0;
            for (int i = 0; i < arr.length() && restoreCount < MAX_TABS; i++) {
                JSONObject o = arr.optJSONObject(i);
                if (o == null) continue;
                String url = o.optString("url", "");
                String title = o.optString("title", url);
                if (url.isEmpty()) continue;
                if (restoreCount == 0 && first != null) {
                    first.url = url;
                    first.title = title;
                    first.web.loadUrl(url);
                } else {
                    TabEntry nt = createNewTab(url, false);
                    nt.title = title;
                }
                restoreCount++;
            }
            int active = sessionPrefs.getInt("active", 0);
            if (restoreCount > 1 && active > 0 && active < tabs.size()) {
                activeTabIndex = Math.min(active, tabs.size() - 1);
            }
            if (savedZoom != 100 && first != null) {
                // 延迟到首个标签 onPageFinished 后再统一应用（applyTextZoom 遍历所有标签）
                main.post(() -> applyTextZoom(savedZoom));
            }
        } catch (Exception ignored) {
        }
    }

    private void applyCardBorder(boolean rounded, boolean elevated) {
        GradientDrawable bg = new GradientDrawable();
        bg.setColor(Color.parseColor("#181B22"));
        if (rounded) {
            bg.setCornerRadius(dp(13));
            bg.setStroke(dp(1), Color.parseColor("#2F3646"));
            shell.setPadding(dp(1), dp(1), dp(1), dp(1));
        } else {
            bg.setCornerRadius(0);
            shell.setPadding(0, 0, 0, 0);
        }
        shell.setBackground(bg);
        shell.setElevation(elevated ? dp(12) : dp(2));
    }

    // 网页与应用 WebView 同级，不能把 CSS 坐标直接当成屏幕像素（系统栏、IME、缩放）。
    private void layoutWorkspace() {
        if (!"workspace".equals(mode)) return;
        int w = appWeb.getWidth(), h = appWeb.getHeight();
        if (workspaceRect.isEmpty() || w <= 0 || h <= 0) {
            shell.setVisibility(View.INVISIBLE);
            return;
        }
        int[] host = new int[2], parent = new int[2];
        appWeb.getLocationInWindow(host);
        overlayParent.getLocationInWindow(parent);
        int left = Math.round(workspaceRect.left * w), top = Math.round(workspaceRect.top * h);
        int width = Math.round(workspaceRect.right * w) - left;
        int height = Math.round(workspaceRect.bottom * h) - top;
        if (width <= 0 || height <= 0) {
            shell.setVisibility(View.INVISIBLE);
            return;
        }
        FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(width, height, Gravity.TOP | Gravity.LEFT);
        lp.leftMargin = host[0] - parent[0] + left;
        lp.topMargin = host[1] - parent[1] + top;
        shell.setLayoutParams(lp);
        shell.setVisibility(View.VISIBLE);
    }

    private void opViewport(JSONObject args, NativeActions.Callback cb) {
        String op = args.optString("op", "");
        if (op.isEmpty()) {
            long seq = args.optLong("seq", 0);
            if (seq > viewportSeq) {
                viewportSeq = seq;
                workspaceRect.setEmpty();
                float left = (float) args.optDouble("left", -1), top = (float) args.optDouble("top", -1);
                float right = (float) args.optDouble("right", -1), bottom = (float) args.optDouble("bottom", -1);
                if (args.optBoolean("visible") && left >= 0 && top >= 0 && right <= 1 && bottom <= 1 && left < right && top < bottom) {
                    workspaceRect.set(left, top, right, bottom);
                }
                layoutWorkspace();
            }
        } else if ("workspace".equals(mode) && activeWeb() != null) {
            // 3) 隐藏/被遮挡的工作区禁止操作：前端撤销 viewport（workspaceRect 为空）说明工作区不可见，
            // 此时不再接受导航/切标签操作，避免碰主窗口旧矩形上的内容。
            if (workspaceRect.isEmpty()) {
                cb.fail(NativeActions.UNAVAILABLE, "工作区当前不可见（被遮挡或已隐藏），请先回到浏览器页签再操作");
                return;
            }
            WebView w = activeWeb();
            bumpNavSeq(); // 2D 工作区导航（reload/back/forward/next）也递增导航序号
            switch (op) {
                case "reload": w.reload(); break;
                case "back": if (w.canGoBack()) w.goBack(); break;
                case "forward": if (w.canGoForward()) w.goForward(); break;
                case "ua": setUserAgent(!desktopUa); break;
                case "next":
                    if (tabs.size() < 2) { cb.fail(NativeActions.UNAVAILABLE, "当前只有一个网页"); return; }
                    switchToTab((activeTabIndex + 1) % tabs.size());
                    emitLayoutReserve(0);
                    break;
                default: cb.fail(NativeActions.BAD_REQUEST, "未知浏览器操作"); return;
            }
        }
        cb.ok(new JSONObject());
    }

    private void applyMode(String nextMode) {
        String m = nextMode == null ? "floating" : nextMode.toLowerCase(Locale.ROOT);
        if ("split".equals(m)) m = "top";
        if ("mini".equals(m)) m = "floating";
        if ("workspace".equals(m)) {
            mode = m;
            modeBeforeLandscape = null;
            mountActiveWebView();
            applyCardBorder(false, false);
            bar.setVisibility(View.GONE);
            setMoreOpen(false);
            topSplitter.setVisibility(View.GONE);
            resizeCorner.setVisibility(View.GONE);
            collapsedOrb.setVisibility(View.GONE);
            layoutWorkspace();
            emitLayoutReserve(0);
            return;
        }
        bar.setVisibility(View.VISIBLE);
        if (!"hide".equals(m) && !"top".equals(m) && !"floating".equals(m) && !"full".equals(m) && !"collapsed".equals(m)) {
            m = "floating";
        }
        if ("top".equals(m) || "floating".equals(m)) lastExpandedMode = m;
        mode = m;

        if ("hide".equals(mode)) {
            exitVideoFullscreen();
            setMoreOpen(false);
            // 1C-1 关闭浏览器：未决网页对话框按取消各结算一次
            settleAllDialogsExcept(null);
            // v4 标签会话快照：关闭时最终落盘一次（覆盖关闭前最后一次导航）
            saveSessionSnapshot();
            shell.setVisibility(View.GONE);
            collapsedOrb.setVisibility(View.GONE);
            WebView w = activeWeb();
            if (w != null) {
                w.evaluateJavascript("document.querySelectorAll('video,audio').forEach(e=>{try{e.pause()}catch(_){}})", null);
            }
            emitLayoutReserve(0);
            return;
        }

        mountActiveWebView();
        DisplayMetrics dm = activity.getResources().getDisplayMetrics();
        int screenW = Math.max(dp(320), dm.widthPixels);
        int screenH = Math.max(dp(360), dm.heightPixels);
        int topBase = topAnchorPx();
        int moreH = moreOpen ? dp(34) : 0;
        LinearLayout.LayoutParams webLp = (LinearLayout.LayoutParams) webHolder.getLayoutParams();

        if ("collapsed".equals(mode)) {
            // 折叠态改为 46dp 可拖拽贴边悬浮球（零占行，WebView 在 1280x800 离屏容器中完整运行）
            // 1C-1 进入后台折叠：未决网页对话框按取消结算，后台不代替用户确认
            settleAllDialogsExcept(null);
            moreOpen = false;
            moreBar.setVisibility(View.GONE);
            shell.setVisibility(View.GONE);
            collapsedOrb.setVisibility(View.VISIBLE);
            int orbSize = dp(46);
            int minX = dp(8);
            int maxX = Math.max(minX, screenW - orbSize - dp(8));
            int minY = topBase + dp(6);
            int maxY = Math.max(minY, screenH - orbSize - bottomSafePx());
            if (orbX < 0 || orbY < 0) {
                orbX = maxX;
                orbY = Math.max(minY, Math.min(maxY, Math.round(screenH * 0.52f) - orbSize / 2));
            } else {
                orbX = Math.max(minX, Math.min(maxX, orbX));
                orbY = Math.max(minY, Math.min(maxY, orbY));
            }
            FrameLayout.LayoutParams olp = new FrameLayout.LayoutParams(orbSize, orbSize, Gravity.TOP | Gravity.START);
            olp.leftMargin = orbX;
            olp.topMargin = orbY;
            collapsedOrb.setLayoutParams(olp);
            emitLayoutReserve(0);
            return;
        }

        collapsedOrb.setVisibility(View.GONE);
        shell.setVisibility(View.VISIBLE);

        webLp.height = 0;
        webLp.weight = 1f;
        webHolder.setLayoutParams(webLp);
        foldBtn.setText("折叠");
        landItemBtn.setText(manualLandscape ? "竖屏" : "横屏");

        if ("floating".equals(mode)) {
            applyCardBorder(true, true);
            resizeCorner.setVisibility(View.VISIBLE);
            topSplitter.setVisibility(View.GONE);
            dockItemBtn.setText("置顶");
            fullItemBtn.setText("全屏");

            // 默认尺寸按「当浏览器用」定：宽 85% 屏宽（下限 300dp），高约 62% 屏高；
            // 16:9 画中画时代的 280dp 小窗不再作为默认（用户反馈看网页太小）
            boolean narrowScreen = screenW < dp(430);
            int defW = narrowScreen ? Math.round(screenW * 0.85f) : Math.max(dp(300), Math.round(screenW * 0.72f));
            int defH = Math.max(dp(240), Math.round((screenH - topBase - bottomSafePx()) * 0.68f));
            int w = floatW > 0 ? Math.max(dp(180), Math.min(screenW - dp(16), floatW)) : defW;
            int h = (floatH > 0 ? Math.max(dp(136), Math.min(screenH - topBase - bottomSafePx(), floatH)) : defH) + moreH;
            int minX = dp(8);
            int maxX = Math.max(minX, screenW - w - dp(8));
            int minY = topBase + dp(6);
            int maxY = Math.max(minY, screenH - h - bottomSafePx());
            if (floatX < 0 || floatY < 0) {
                // 首次打开默认居中偏上（网页内容用户预期视野中心，而非右上角落）
                floatX = Math.max(minX, Math.round((screenW - w) / 2f));
                floatY = minY + Math.max(dp(4), Math.round((maxY - minY) * 0.18f));
            }
            floatX = Math.max(minX, Math.min(maxX, floatX));
            floatY = Math.max(minY, Math.min(maxY, floatY));

            FrameLayout.LayoutParams flp = new FrameLayout.LayoutParams(w, h, Gravity.TOP | Gravity.START);
            flp.leftMargin = floatX;
            flp.topMargin = floatY;
            shell.setLayoutParams(flp);
            emitLayoutReserve(0);
            return;
        }

        if ("full".equals(mode)) {
            applyCardBorder(false, true);
            resizeCorner.setVisibility(View.GONE);
            topSplitter.setVisibility(View.GONE);
            dockItemBtn.setText("悬浮");
            fullItemBtn.setText("退出全屏");

            int topPad = (isLandscape || manualLandscape) ? 0 : statusBarPx;
            FrameLayout.LayoutParams flp = new FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT);
            flp.topMargin = topPad;
            shell.setLayoutParams(flp);
            emitLayoutReserve(0);
            return;
        }

        applyCardBorder(true, false);
        resizeCorner.setVisibility(View.GONE);
        topSplitter.setVisibility(View.VISIBLE);
        dockItemBtn.setText("悬浮");
        fullItemBtn.setText("全屏");

        int cardW = screenW - dp(20);
        int defTopH = dp(50) + Math.round(cardW * 9f / 16f);
        int maxTopH = Math.max(dp(180), Math.round((screenH - topBase - dp(120)) * 0.78f));
        int h = Math.max(dp(160), Math.min(maxTopH, (topBodyH > 0 ? topBodyH : defTopH) + moreH));

        FrameLayout.LayoutParams flp = new FrameLayout.LayoutParams(cardW, h, Gravity.TOP | Gravity.START);
        flp.leftMargin = dp(10);
        flp.topMargin = topBase + dp(4);
        shell.setLayoutParams(flp);
        emitLayoutReserve(h + dp(8));
    }

    private void setAiStatus(String status) {
        if (status != null && !status.isEmpty()) {
            titleView.setText((desktopUa ? "[PC] " : "[手机] ") + "AI · " + status);
        }
    }

    private void waitReadyThen(long timeoutMs, Runnable done) {
        AtomicBoolean fired = new AtomicBoolean(false);
        Runnable fire = () -> {
            if (fired.compareAndSet(false, true)) {
                pageReadyCallback = null;
                done.run();
            }
        };
        pageReadyCallback = fire;
        main.postDelayed(fire, timeoutMs);
    }

    boolean handle(String action, JSONObject args, NativeActions.Callback cb) {
        switch (action) {
            case "browser.viewport": main.post(() -> opViewport(args, cb)); return true;
            case "browser.open": main.post(() -> opOpen(args, cb)); return true;
            case "browser.mode": main.post(() -> opMode(args, cb)); return true;
            case "browser.nav": main.post(() -> opNav(args, cb)); return true;
            case "browser.inspect": main.post(() -> opInspect(args, cb)); return true;
            case "browser.act": main.post(() -> opAct(args, cb)); return true;
            case "browser.video": main.post(() -> opVideo(args, cb)); return true;
            case "browser.screenshot": main.post(() -> opScreenshot(cb)); return true;
            case "browser.status": main.post(() -> opStatus(cb)); return true;
            case "browser.tabs": main.post(() -> opTabs(args, cb)); return true;
            case "browser.translate": main.post(() -> opTranslate(args, cb)); return true;
            default: return false;
        }
    }

    private void updateTranslateBtnUi() {
        if (translateBusy) {
            translateBtn.setText("译…");
            translateBtn.setTextColor(Color.parseColor("#8AB4FF"));
        } else if (translateActive) {
            translateBtn.setText("原");
            translateBtn.setTextColor(Color.parseColor("#6EE7B7"));
        } else {
            translateBtn.setText("译");
            translateBtn.setTextColor(Color.parseColor("#D6DCE8"));
        }
    }

    private void onTranslateBtnClick() {
        if (activeWeb() == null) return;
        // 1. 优先探测页面内是否已有选区文本：有则直接划词翻译
        evalJson("(function(){try{var s=String((window.getSelection&&window.getSelection())||'').trim();return JSON.stringify({sel:s.slice(0,2000)});}catch(e){return JSON.stringify({sel:''});}})()",
                new NativeActions.Callback() {
                    @Override
                    public void ok(JSONObject r) {
                        String sel = r.optString("sel", "").trim();
                        if (sel.length() >= 2) {
                            try {
                                events.emit(Events.BROWSER_TRANSLATE, new JSONObject().put("kind", "selection").put("text", sel));
                            } catch (Exception ignored) {}
                            return;
                        }
                        if (translateActive && !translateBusy) {
                            clearWebTranslation(null);
                            return;
                        }
                        if (translateBusy) return;
                        translateBusy = true;
                        updateTranslateBtnUi();
                        extractWebBlocks(true, new NativeActions.Callback() {
                            @Override
                            public void ok(JSONObject ex) {
                                JSONArray blocks = ex.optJSONArray("blocks");
                                if (blocks == null || blocks.length() == 0) {
                                    translateBusy = false;
                                    updateTranslateBtnUi();
                                    return;
                                }
                                try {
                                    events.emit(Events.BROWSER_TRANSLATE, new JSONObject()
                                            .put("kind", "page")
                                            .put("mode", translateMode)
                                            .put("blocks", blocks));
                                } catch (Exception ignored) {
                                    translateBusy = false;
                                    updateTranslateBtnUi();
                                }
                            }
                            @Override
                            public void fail(String c, String m) {
                                translateBusy = false;
                                updateTranslateBtnUi();
                            }
                        });
                    }
                    @Override
                    public void fail(String c, String m) {}
                });
    }

    private void extractWebBlocks(boolean skipCode, NativeActions.Callback cb) {
        String js = "(function(skipCode){try{" +
                "var vh=window.innerHeight||800;" +
                "var sel='p,h1,h2,h3,h4,h5,h6,li,td,th,blockquote,figcaption,dt,dd';" +
                "var all=document.querySelectorAll(sel);" +
                "var inView=[], near=[];" +
                "var seq=Number(window.__plTrSeq||0);" +
                "for(var i=0;i<all.length;i++){" +
                "  var el=all[i];" +
                "  if(!el||el.getAttribute('data-pl-tr-done')==='1')continue;" +
                "  if(el.closest('script,style,noscript,svg,textarea,input,nav'))continue;" +
                "  if(skipCode&&el.closest('pre,code'))continue;" +
                "  if(el.querySelector('p,h1,h2,h3,h4,blockquote,li'))continue;" +
                "  var r=el.getBoundingClientRect(); if(!r||r.width<24||r.height<10)continue;" +
                "  var txt=String(el.innerText||'').replace(/\\s+/g,' ').trim();" +
                "  if(txt.length<4||txt.length>1200)continue;" +
                "  var id=el.getAttribute('data-pl-tr-id');" +
                "  if(!id){id='pltr_'+(++seq); el.setAttribute('data-pl-tr-id',id);}" +
                "  var item={id:id,text:txt};" +
                "  if(r.bottom>=-120&&r.top<=vh+450)inView.push(item); else near.push(item);" +
                "}" +
                "window.__plTrSeq=seq;" +
                "var out=inView.concat(near).slice(0,60);" +
                "return JSON.stringify({ok:true,blocks:out});" +
                "}catch(e){return JSON.stringify({ok:false,error:String(e),blocks:[]});}})(" + skipCode + ")";
        evalJson(js, cb);
    }

    private void applyWebTranslations(String applyMode, JSONArray items, NativeActions.Callback cb) {
        String payload = items == null ? "[]" : items.toString();
        String modeLiteral = "replace".equals(applyMode) ? "'replace'" : "'bilingual'";
        String js = "(function(items,mode){try{" +
                "if(!document.getElementById('__pl_tr_style')){" +
                "  var st=document.createElement('style'); st.id='__pl_tr_style';" +
                "  st.textContent='.pl-tr-bi{display:block;margin-top:4px;font-size:0.94em;line-height:1.55;opacity:0.86;border-left:2px solid rgba(79,91,255,0.45);padding-left:7px;}';" +
                "  (document.head||document.documentElement).appendChild(st);" +
                "}" +
                "var applied=0;" +
                "for(var i=0;i<items.length;i++){" +
                "  var it=items[i]; if(!it||!it.id||!it.translated)continue;" +
                "  var el=document.querySelector('[data-pl-tr-id=\"'+String(it.id).replace(/\"/g,'')+'\"]');" +
                "  if(!el)continue;" +
                "  el.setAttribute('data-pl-tr-done','1');" +
                "  if(mode==='replace'){" +
                "    if(!el.hasAttribute('data-pl-tr-orig'))el.setAttribute('data-pl-tr-orig',el.innerHTML);" +
                "    el.textContent=String(it.translated);" +
                "  }else{" +
                "    var old=el.querySelector(':scope > .pl-tr-bi');" +
                "    if(!old){old=document.createElement('span');old.className='pl-tr-bi';el.appendChild(old);}" +
                "    old.textContent=String(it.translated);" +
                "  }" +
                "  applied++;" +
                "}" +
                "return JSON.stringify({ok:true,applied:applied});" +
                "}catch(e){return JSON.stringify({ok:false,error:String(e)});}})(" + payload + "," + modeLiteral + ")";
        evalJson(js, cb);
    }

    private void clearWebTranslation(NativeActions.Callback cb) {
        String js = "(function(){try{" +
                "var bis=document.querySelectorAll('.pl-tr-bi');" +
                "for(var i=0;i<bis.length;i++)bis[i].remove();" +
                "var origs=document.querySelectorAll('[data-pl-tr-orig]');" +
                "for(var j=0;j<origs.length;j++){origs[j].innerHTML=origs[j].getAttribute('data-pl-tr-orig')||'';origs[j].removeAttribute('data-pl-tr-orig');}" +
                "var dones=document.querySelectorAll('[data-pl-tr-done]');" +
                "for(var k=0;k<dones.length;k++)dones[k].removeAttribute('data-pl-tr-done');" +
                "return JSON.stringify({ok:true});" +
                "}catch(e){return JSON.stringify({ok:false,error:String(e)});}})()";
        translateActive = false;
        translateBusy = false;
        updateTranslateBtnUi();
        evalJson(js, cb != null ? cb : new NativeActions.Callback() {
            @Override public void ok(JSONObject r) {}
            @Override public void fail(String c, String m) {}
        });
    }

    private void opTranslate(JSONObject args, NativeActions.Callback cb) {
        if (activeWeb() == null) {
            cb.fail(NativeActions.UNAVAILABLE, "内置浏览器尚未打开");
            return;
        }
        String op = args != null ? args.optString("op", "extract") : "extract";
        if ("extract".equals(op)) {
            boolean skipCode = args == null || args.optBoolean("skipCode", true);
            translateBusy = true;
            updateTranslateBtnUi();
            extractWebBlocks(skipCode, cb);
            return;
        }
        if ("apply".equals(op)) {
            String m = args != null ? args.optString("mode", translateMode) : translateMode;
            translateMode = "replace".equals(m) ? "replace" : "bilingual";
            trModeBtn.setText("bilingual".equals(translateMode) ? "双语" : "替换");
            translateActive = true;
            updateTranslateBtnUi();
            applyWebTranslations(translateMode, args != null ? args.optJSONArray("items") : null, cb);
            return;
        }
        if ("done".equals(op)) {
            translateBusy = false;
            translateActive = true;
            updateTranslateBtnUi();
            cb.ok(new JSONObject());
            return;
        }
        if ("error".equals(op)) {
            translateBusy = false;
            updateTranslateBtnUi();
            cb.ok(new JSONObject());
            return;
        }
        if ("clear".equals(op)) {
            clearWebTranslation(cb);
            return;
        }
        cb.fail("BAD_ARGS", "不支持的 browser.translate op：" + op);
    }

    private void opStatus(NativeActions.Callback cb) {
        try {
            TabEntry t = activeTab();
            WebView w = activeWeb();
            cb.ok(new JSONObject()
                    .put("visible", isActive())
                    .put("mode", mode)
                    .put("desktopUa", desktopUa)
                    .put("landscape", isLandscape)
                    .put("navSeq", navSeq)
                    .put("loading", t != null && t.loading)
                    .put("tabCount", tabs.size())
                    .put("activeTab", activeTabIndex)
                    .put("url", w == null || w.getUrl() == null ? "" : w.getUrl())
                    .put("title", w == null || w.getTitle() == null ? "" : w.getTitle()));
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, e.getMessage());
        }
    }

    private void opTabs(JSONObject args, NativeActions.Callback cb) {
        try {
            String op = args.optString("op", "list").trim().toLowerCase(Locale.ROOT);
            if ("new".equals(op)) {
                String url = args.optString("url", "").trim();
                if (!url.isEmpty()) {
                    Uri u = Uri.parse(url);
                    if (isLoopbackHost(u.getHost() == null ? "" : u.getHost().toLowerCase(Locale.ROOT))) {
                        cb.fail(NativeActions.BAD_REQUEST, "安全限制：内置浏览器不允许访问本地环回地址");
                        return;
                    }
                }
                TabEntry nt = createNewTab(url, true);
                if (!isActive()) applyMode(args.optBoolean("background", false) ? "collapsed" : "floating");
                if (!url.isEmpty()) {
                    waitReadyThen(4200, () -> attachTabMetaAndInspect(cb));
                    return;
                }
                cb.ok(buildTabsJson().put("createdId", nt.id));
                return;
            }
            if ("switch".equals(op)) {
                int idx = args.optInt("index", -1);
                int id = args.optInt("id", -1);
                if (idx < 0 && id >= 0) {
                    for (int i = 0; i < tabs.size(); i++) if (tabs.get(i).id == id) { idx = i; break; }
                }
                if (idx < 0 || idx >= tabs.size()) {
                    cb.fail(NativeActions.BAD_REQUEST, "标签索引超出范围");
                    return;
                }
                switchToTab(idx);
                attachTabMetaAndInspect(cb);
                return;
            }
            if ("close".equals(op)) {
                int idx = args.has("index") ? args.optInt("index", activeTabIndex) : activeTabIndex;
                closeTabAt(idx);
                cb.ok(buildTabsJson());
                return;
            }
            cb.ok(buildTabsJson());
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, e.getMessage());
        }
    }

    private JSONObject buildTabsJson() throws Exception {
        JSONArray arr = new JSONArray();
        for (int i = 0; i < tabs.size(); i++) {
            TabEntry t = tabs.get(i);
            arr.put(new JSONObject()
                    .put("index", i)
                    .put("id", t.id)
                    .put("active", i == activeTabIndex)
                    .put("title", t.title)
                    .put("url", t.url)
                    .put("loading", t.loading));
        }
        return new JSONObject().put("tabs", arr).put("activeTab", activeTabIndex).put("count", tabs.size());
    }

    private void attachTabMetaAndInspect(NativeActions.Callback cb) {
        evalJson(INSPECT_JS_FN + "({})", new NativeActions.Callback() {
            @Override
            public void ok(JSONObject snap) {
                try {
                    snap.put("tabCount", tabs.size()).put("activeTab", activeTabIndex).put("desktopUa", desktopUa);
                    appendRuntimeHints(snap);
                } catch (Exception ignored) {}
                cb.ok(snap);
            }
            @Override
            public void fail(String code, String message) {
                try { cb.ok(buildTabsJson()); } catch (Exception e) { cb.fail(code, message); }
            }
        });
    }

    private void appendRuntimeHints(JSONObject target) {
        try {
            TabEntry t = activeTab();
            if (t != null && !t.lastError.isEmpty()) target.put("pageError", t.lastError);
            if (!recentDialogs.isEmpty()) target.put("dialogs", new JSONArray(recentDialogs));
            if (!recentConsole.isEmpty()) target.put("consoleErrors", new JSONArray(recentConsole));
            target.put("tabCount", tabs.size()).put("activeTab", activeTabIndex).put("desktopUa", desktopUa);
        } catch (Exception ignored) {}
    }

    private void opOpen(JSONObject args, NativeActions.Callback cb) {
        try {
            String url = args.optString("url", "").trim();
            if (!url.startsWith("http://") && !url.startsWith("https://")) {
                cb.fail(NativeActions.BAD_REQUEST, "仅支持打开 http/https 网址");
                return;
            }
            Uri parsed = Uri.parse(url);
            if (isLoopbackHost(parsed.getHost() == null ? "" : parsed.getHost().toLowerCase(Locale.ROOT))) {
                cb.fail(NativeActions.BAD_REQUEST, "安全限制：内置浏览器不允许访问本地环回地址");
                return;
            }
            // 1C-2 后台巡检（browser_watch）：独立后台标签静默提取，不折叠前台、不抢占当前标签/UA/焦点。
            if (args.optBoolean("backgroundTab", false)) {
                openBackgroundTabAndExtract(url, cb);
                return;
            }
            // 默认电脑模式（除非显式传 ua="mobile"）
            boolean wantDesktop = !args.has("ua") || !"mobile".equalsIgnoreCase(args.optString("ua", "desktop"));
            if (wantDesktop != desktopUa) {
                desktopUa = wantDesktop;
                String uaStr = desktopUa ? DESKTOP_UA : mobileUa;
                for (TabEntry t : tabs) t.web.getSettings().setUserAgentString(uaStr);
                uaItemBtn.setText(desktopUa ? "手机版" : "PC版");
            }

            if (args.optBoolean("newTab", false) && isActive()) {
                createNewTab(null, true);
            }

            boolean forceMode = args.optBoolean("forceMode", false);
            if (args.optBoolean("workspace", false)) {
                applyMode("workspace");
            } else if (!isActive() || forceMode) {
                String reqMode = args.optBoolean("background", false)
                        ? "collapsed"
                        : args.optString("mode", "");
                String targetMode = reqMode.isEmpty() ? (isLandscape ? "full" : "floating") : reqMode;
                if ("hide".equals(targetMode)) targetMode = "floating";
                applyMode(targetMode);
            }
            TabEntry cur = activeTab();
            WebView w = activeWeb();
            if (cur == null || w == null) {
                cb.fail(NativeActions.FAILED, "浏览器标签初始化失败");
                return;
            }
            String title = args.optString("title", "").trim();
            setAiStatus(title.isEmpty() ? "正在打开网页…" : "正在打开 " + title);
            cur.loading = true;
            cur.lastError = "";
            cur.url = url;
            bumpNavSeq(); // 2D 打开新网址也是一次导航
            w.loadUrl(url);

            waitReadyThen(4800, () -> evalJson(INSPECT_JS_FN + "({})", new NativeActions.Callback() {
                @Override
                public void ok(JSONObject snap) {
                    try {
                        snap.put("opened", true).put("mode", mode);
                        appendRuntimeHints(snap);
                    } catch (Exception ignored) {}
                    cb.ok(snap);
                }
                @Override
                public void fail(String code, String message) {
                    try {
                        cb.ok(new JSONObject().put("opened", true).put("url", url).put("mode", mode).put("desktopUa", desktopUa));
                    } catch (Exception ignored) {}
                }
            }));
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, "打开网页失败：" + e.getMessage());
        }
    }

    /**
     * 1C-2 后台巡检专用（browser_watch）：创建独立离屏标签静默加载并提取正文，全程不动前台：
     * - 不切当前标签（新标签不激活）、不改前台 UA（后台标签独立 UA）、不改模式/焦点/未提交表单；
     * - 没有空闲标签容量时返回「占用」错误，不驱逐用户标签、不折叠前台。
     */
    private void openBackgroundTabAndExtract(String url, NativeActions.Callback cb) {
        if (tabs.size() >= MAX_TABS) {
            cb.fail(NativeActions.UNAVAILABLE, "前台浏览器正被用户使用，暂无空闲后台标签（" + MAX_TABS + " 个标签已满）");
            return;
        }
        final TabEntry bg = createNewTab(null, false);
        // 后台标签独立 UA（默认桌面）：不碰全局 desktopUa，也就不改前台标签的 UA
        bg.web.getSettings().setUserAgentString(DESKTOP_UA);
        // 挂独立离屏容器：不占 offscreenHost（折叠态活跃页专用）、不激活、不抢焦点
        detachFromParent(bg.web);
        backgroundHost.addView(bg.web, new FrameLayout.LayoutParams(OFFSCREEN_W, OFFSCREEN_H));
        final int bgId = bg.id;
        final Runnable extract = () -> evalJsonOn(bg.web, INSPECT_JS_FN + "({})", new NativeActions.Callback() {
            @Override
            public void ok(JSONObject snap) {
                closeBackgroundTab(bgId);
                try {
                    cb.ok(snap.put("backgroundTab", true));
                } catch (Exception e) {
                    cb.ok(snap);
                }
            }
            @Override
            public void fail(String code, String message) {
                closeBackgroundTab(bgId);
                cb.fail(code, message);
            }
        });
        AtomicBoolean fired = new AtomicBoolean(false);
        Runnable fire = () -> {
            if (fired.compareAndSet(false, true)) extract.run();
        };
        bg.readyCallback = fire;
        main.postDelayed(fire, 9000); // 超时兜底：加载不完成也只结算一次
        bg.loading = true;
        bg.url = url;
        bg.web.loadUrl(url);
    }

    /** 关闭后台巡检标签：只按 id 定位；若已被前台接管则不动。 */
    private void closeBackgroundTab(int tabId) {
        for (int i = 0; i < tabs.size(); i++) {
            TabEntry t = tabs.get(i);
            if (t.id == tabId) {
                if (i == activeTabIndex) return; // 已被前台接管：保留
                t.readyCallback = null;
                closeTabAt(i);
                return;
            }
        }
    }

    private void opMode(JSONObject args, NativeActions.Callback cb) {
        try {
            if (args.has("ua")) setUserAgent("desktop".equalsIgnoreCase(args.optString("ua", "")));
            if (args.has("landscape")) {
                boolean want = args.optBoolean("landscape", false);
                if (want != manualLandscape) toggleManualLandscape();
            } else if (args.has("mode")) {
                applyMode(args.optString("mode", lastExpandedMode));
            }
            opStatus(cb);
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, e.getMessage());
        }
    }

    private void opNav(JSONObject args, NativeActions.Callback cb) {
        try {
            WebView w = activeWeb();
            if (w == null) {
                cb.fail(NativeActions.UNAVAILABLE, "内置浏览器尚未打开");
                return;
            }
            String op = args.optString("op", "reload");
            setAiStatus("导航 " + op);
            bumpNavSeq(); // 2D 目标标签+导航序号：晚到的旧导航回报不得改写当前地址
            if ("back".equals(op) && w.canGoBack()) w.goBack();
            else if ("forward".equals(op) && w.canGoForward()) w.goForward();
            else if ("reload".equals(op)) w.reload();
            waitReadyThen(3200, () -> opInspect(new JSONObject(), cb));
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, e.getMessage());
        }
    }

    private void opInspect(JSONObject args, NativeActions.Callback cb) {
        if (!isActive()) {
            cb.fail(NativeActions.UNAVAILABLE, "内置浏览器尚未打开，请先调用 browser_open");
            return;
        }
        String optJson = args != null ? args.toString() : "{}";
        evalJson(INSPECT_JS_FN + "(" + optJson + ")", new NativeActions.Callback() {
            @Override
            public void ok(JSONObject snap) {
                appendRuntimeHints(snap);
                cb.ok(snap);
            }
            @Override
            public void fail(String code, String message) {
                cb.fail(code, message);
            }
        });
    }

    private void dispatchNativeTap(WebView w, float xCss, float yCss) {
        if (w == null) return;
        float scale = w.getScale();
        if (scale <= 0f) scale = activity.getResources().getDisplayMetrics().density;
        float px = Math.max(2f, Math.min(Math.max(4f, w.getWidth() - 2f), xCss * scale));
        float py = Math.max(2f, Math.min(Math.max(4f, w.getHeight() - 2f), yCss * scale));
        long downTime = SystemClock.uptimeMillis();
        MotionEvent down = MotionEvent.obtain(downTime, downTime, MotionEvent.ACTION_DOWN, px, py, 0);
        MotionEvent up = MotionEvent.obtain(downTime, downTime + 45L, MotionEvent.ACTION_UP, px, py, 0);
        w.dispatchTouchEvent(down);
        main.postDelayed(() -> {
            w.dispatchTouchEvent(up);
            down.recycle();
            up.recycle();
        }, 45L);
    }

    private void opAct(JSONObject args, NativeActions.Callback cb) {
        if (!isActive()) {
            cb.fail(NativeActions.UNAVAILABLE, "内置浏览器尚未打开");
            return;
        }
        String op = args.optString("op", "").trim();
        if ("zoom".equals(op)) {
            // v4 文字缩放：不进 JS eval 管线，直接走 WebSettings（对所有标签生效）
            int zoom = Math.max(50, Math.min(200, args.optInt("textZoom", textZoom)));
            applyTextZoom(zoom);
            try {
                cb.ok(new JSONObject().put("ok", true).put("textZoom", textZoom));
            } catch (Exception e) {
                cb.fail(NativeActions.FAILED, e.getMessage());
            }
            return;
        }
        if ("wait".equals(op)) {
            int ms = Math.max(150, Math.min(8000, args.optInt("ms", 1000)));
            setAiStatus("等待页面响应…");
            main.postDelayed(() -> opInspect(new JSONObject(), cb), ms);
            return;
        }
        if ("wait_for".equals(op)) {
            runWaitFor(args, cb);
            return;
        }
        if ("tap_at".equals(op)) {
            runNativeTapAt(args, cb);
            return;
        }
        if ("batch".equals(op)) {
            JSONArray steps = args.optJSONArray("steps");
            if (steps == null || steps.length() == 0) {
                cb.fail(NativeActions.BAD_REQUEST, "batch 缺少 steps 数组");
                return;
            }
            runBatchStep(steps, 0, new JSONArray(), cb);
            return;
        }

        setAiStatus("执行 " + op + (args.has("targetText") ? "「" + args.optString("targetText", "").trim() + "」" : ""));
        String js = buildActionJs(args.toString());
        evalJson(js, new NativeActions.Callback() {
            @Override
            public void ok(JSONObject actRes) {
                boolean readOnly = "eval".equals(op) || "find".equals(op) || "extract".equals(op);
                if (!actRes.optBoolean("ok", true) || readOnly) {
                    appendRuntimeHints(actRes);
                    cb.ok(actRes);
                    return;
                }
                Runnable after = () -> evalJson(INSPECT_JS_FN + "({})", new NativeActions.Callback() {
                    @Override
                    public void ok(JSONObject snap) {
                        try {
                            appendRuntimeHints(snap);
                            actRes.put("after", snap);
                        } catch (Exception ignored) {}
                        cb.ok(actRes);
                    }
                    @Override
                    public void fail(String code, String message) {
                        cb.ok(actRes);
                    }
                });
                TabEntry cur = activeTab();
                if (cur != null && cur.loading) waitReadyThen(3200, after);
                else main.postDelayed(after, 320);
            }
            @Override
            public void fail(String code, String message) {
                cb.fail(code, message);
            }
        });
    }

    private void runNativeTapAt(JSONObject args, NativeActions.Callback cb) {
        WebView w = activeWeb();
        if (w == null) {
            cb.fail(NativeActions.UNAVAILABLE, "内置浏览器未就绪");
            return;
        }
        if (args.has("x") && args.has("y")) {
            float x = (float) args.optDouble("x", 0);
            float y = (float) args.optDouble("y", 0);
            setAiStatus("原生点击 (" + Math.round(x) + "," + Math.round(y) + ")");
            dispatchNativeTap(w, x, y);
            main.postDelayed(() -> opInspect(new JSONObject(), cb), 420);
            return;
        }
        // 支持传 ref/selector/targetText 自动解析坐标再走原生 MotionEvent 点击
        String locateJs = buildLocateCenterJs(args.toString());
        evalJson(locateJs, new NativeActions.Callback() {
            @Override
            public void ok(JSONObject pos) {
                if (!pos.optBoolean("ok", false)) {
                    cb.ok(pos);
                    return;
                }
                float cx = (float) pos.optDouble("cx", 0);
                float cy = (float) pos.optDouble("cy", 0);
                setAiStatus("原生点击 (" + Math.round(cx) + "," + Math.round(cy) + ")");
                dispatchNativeTap(w, cx, cy);
                main.postDelayed(() -> evalJson(INSPECT_JS_FN + "({})", new NativeActions.Callback() {
                    @Override
                    public void ok(JSONObject snap) {
                        try {
                            appendRuntimeHints(snap);
                            pos.put("after", snap);
                        } catch (Exception ignored) {}
                        cb.ok(pos);
                    }
                    @Override
                    public void fail(String c, String m) { cb.ok(pos); }
                }), 420);
            }
            @Override
            public void fail(String code, String message) {
                cb.fail(code, message);
            }
        });
    }

    private void runWaitFor(JSONObject args, NativeActions.Callback cb) {
        String selector = args.optString("selector", "").trim();
        String targetText = args.optString("targetText", args.optString("text", "")).trim();
        int timeoutMs = Math.max(400, Math.min(10000, args.optInt("ms", 4000)));
        long deadline = System.currentTimeMillis() + timeoutMs;
        setAiStatus("等待元素就绪…");
        final Runnable[] pollRef = new Runnable[1];
        pollRef[0] = () -> {
            JSONObject probe = new JSONObject();
            try {
                probe.put("selector", selector).put("targetText", targetText);
            } catch (Exception ignored) {}
            String checkJs = "(function(P){try{" +
                    "function qAll(root,sel,d){if(!root||d>5)return null;var e=null;try{e=root.querySelector(sel);}catch(_){}if(e)return e;" +
                    "  var ns=root.querySelectorAll('*');for(var i=0;i<ns.length;i++){if(ns[i].shadowRoot){var s=qAll(ns[i].shadowRoot,sel,d+1);if(s)return s;}" +
                    "  if(ns[i].tagName==='IFRAME'){try{if(ns[i].contentDocument){var f=qAll(ns[i].contentDocument,sel,d+1);if(f)return f;}}catch(_){}}}return null;}" +
                    "if(P.selector&&qAll(document,P.selector,0))return JSON.stringify({found:true});" +
                    "if(P.targetText&&document.body&&(document.body.innerText||'').indexOf(P.targetText)>=0)return JSON.stringify({found:true});" +
                    "return JSON.stringify({found:false});}catch(e){return JSON.stringify({found:false});}})(" + probe + ")";
            evalJson(checkJs, new NativeActions.Callback() {
                @Override
                public void ok(JSONObject r) {
                    if (r.optBoolean("found", false) || System.currentTimeMillis() >= deadline) {
                        evalJson(INSPECT_JS_FN + "({})", new NativeActions.Callback() {
                            @Override
                            public void ok(JSONObject snap) {
                                try {
                                    appendRuntimeHints(snap);
                                    cb.ok(new JSONObject().put("ok", true).put("found", r.optBoolean("found", false)).put("after", snap));
                                } catch (Exception e) { cb.ok(snap); }
                            }
                            @Override
                            public void fail(String c, String m) { cb.ok(r); }
                        });
                    } else {
                        main.postDelayed(pollRef[0], 200);
                    }
                }
                @Override
                public void fail(String code, String message) {
                    cb.fail(code, message);
                }
            });
        };
        pollRef[0].run();
    }

    private void runBatchStep(JSONArray steps, int index, JSONArray results, NativeActions.Callback cb) {
        if (index >= steps.length() || index >= 12) {
            evalJson(INSPECT_JS_FN + "({})", new NativeActions.Callback() {
                @Override
                public void ok(JSONObject snap) {
                    try {
                        appendRuntimeHints(snap);
                        cb.ok(new JSONObject().put("ok", true).put("executed", results.length()).put("results", results).put("after", snap));
                    } catch (Exception e) { cb.ok(snap); }
                }
                @Override
                public void fail(String c, String m) {
                    try { cb.ok(new JSONObject().put("ok", true).put("executed", results.length()).put("results", results)); } catch (Exception ignored) {}
                }
            });
            return;
        }
        JSONObject step = steps.optJSONObject(index);
        if (step == null) {
            runBatchStep(steps, index + 1, results, cb);
            return;
        }
        String subOp = step.optString("op", step.optString("action", "")).trim();
        if ("wait".equals(subOp)) {
            int ms = Math.max(100, Math.min(5000, step.optInt("ms", 500)));
            try { results.put(new JSONObject().put("step", index + 1).put("op", "wait").put("ok", true)); } catch (Exception ignored) {}
            main.postDelayed(() -> runBatchStep(steps, index + 1, results, cb), ms);
            return;
        }
        try { step.put("op", subOp); } catch (Exception ignored) {}
        setAiStatus("连招 " + (index + 1) + "/" + steps.length() + " · " + subOp);
        evalJson(buildActionJs(step.toString()), new NativeActions.Callback() {
            @Override
            public void ok(JSONObject r) {
                results.put(r);
                if (!r.optBoolean("ok", true)) {
                    evalJson(INSPECT_JS_FN + "({})", new NativeActions.Callback() {
                        @Override
                        public void ok(JSONObject snap) {
                            try {
                                appendRuntimeHints(snap);
                                cb.ok(new JSONObject().put("ok", false).put("failedStep", index + 1)
                                        .put("error", r.optString("error", "步骤失败"))
                                        .put("results", results).put("after", snap));
                            } catch (Exception e) { cb.ok(r); }
                        }
                        @Override
                        public void fail(String c, String m) { cb.ok(r); }
                    });
                    return;
                }
                TabEntry cur = activeTab();
                Runnable next = () -> runBatchStep(steps, index + 1, results, cb);
                if (cur != null && cur.loading) waitReadyThen(2600, next);
                else main.postDelayed(next, 220);
            }
            @Override
            public void fail(String code, String message) {
                cb.fail(code, message);
            }
        });
    }

    private static String buildLocateCenterJs(String payload) {
        return "(function(P){try{" +
                DEEP_DOM_HELPER_JS +
                "var el=pick(P,true);if(!el)return JSON.stringify({ok:false,error:'未找到目标元素'});" +
                "try{el.scrollIntoView({block:'center',inline:'center'});}catch(_){}" +
                "var r=el.getBoundingClientRect();" +
                "return JSON.stringify({ok:true,cx:Math.round(r.left+r.width/2),cy:Math.round(r.top+r.height/2),clicked:(el.innerText||el.tagName).slice(0,40)});" +
                "}catch(e){return JSON.stringify({ok:false,error:String(e)});}})(" + payload + ")";
    }

    private static final String DEEP_DOM_HELPER_JS =
            "function queryDeep(sel,root,d){root=root||document;d=d||0;if(d>5)return null;" +
                    "  var e=null;try{e=root.querySelector(sel);}catch(_){}if(e)return e;" +
                    "  var ns=root.querySelectorAll('*');for(var i=0;i<ns.length;i++){" +
                    "    if(ns[i].shadowRoot){var s=queryDeep(sel,ns[i].shadowRoot,d+1);if(s)return s;}" +
                    "    if(ns[i].tagName==='IFRAME'){try{if(ns[i].contentDocument){var f=queryDeep(sel,ns[i].contentDocument,d+1);if(f)return f;}}catch(_){}}" +
                    "  }return null;}" +
                    "function findByText(txt,root,d){root=root||document;d=d||0;if(d>5||!txt)return null;" +
                    "  var all=root.querySelectorAll('a,button,[role=button],[role=link],[role=tab],input,textarea,select,label,span,div');" +
                    "  var exact=null, partial=null;" +
                    "  for(var i=0;i<all.length;i++){var el=all[i];var r=el.getBoundingClientRect();if(!r||r.width<2||r.height<2)continue;" +
                    "    var t=(el.innerText||el.getAttribute('aria-label')||el.getAttribute('title')||el.placeholder||'').replace(/\\s+/g,' ').trim();" +
                    "    if(!t)continue; if(t===txt){exact=el;break;} if(!partial&&t.indexOf(txt)>=0)partial=el;}" +
                    "  if(exact)return exact; if(partial)return partial;" +
                    "  var ns=root.querySelectorAll('*');for(var j=0;j<ns.length;j++){" +
                    "    if(ns[j].shadowRoot){var s=findByText(txt,ns[j].shadowRoot,d+1);if(s)return s;}" +
                    "    if(ns[j].tagName==='IFRAME'){try{if(ns[j].contentDocument){var f=findByText(txt,ns[j].contentDocument,d+1);if(f)return f;}}catch(_){}}" +
                    "  }return null;}" +
                    "function pick(P,allowLegacyText){" +
                    "  if(P.ref!==undefined&&P.ref!==null&&String(P.ref)!==''){var e=queryDeep('[data-pb-ref=\"'+P.ref+'\"]');if(e)return e;}" +
                    "  if(P.selector){var e2=queryDeep(P.selector);if(e2)return e2;}" +
                    "  var tgt=P.targetText||(allowLegacyText?P.text:'');" +
                    "  if(tgt){var e3=findByText(String(tgt).trim());if(e3)return e3;}" +
                    "  return null;}" +
                    "function firePointerClick(el,dbl){" +
                    "  try{el.scrollIntoView({block:'center',inline:'center'});}catch(_){}" +
                    "  var r=el.getBoundingClientRect(); var cx=r.left+r.width/2, cy=r.top+r.height/2;" +
                    "  var opts={bubbles:true,cancelable:true,view:window,clientX:cx,clientY:cy,button:0,buttons:1};" +
                    "  try{el.dispatchEvent(new PointerEvent('pointerdown',opts));}catch(_){}" +
                    "  try{el.dispatchEvent(new MouseEvent('mousedown',opts));}catch(_){}" +
                    "  try{if(el.focus)el.focus();}catch(_){}" +
                    "  try{el.dispatchEvent(new PointerEvent('pointerup',opts));}catch(_){}" +
                    "  try{el.dispatchEvent(new MouseEvent('mouseup',opts));}catch(_){}" +
                    "  el.click();" +
                    "  if(dbl){try{el.dispatchEvent(new MouseEvent('dblclick',opts));}catch(_){}}" +
                    "}";

    private static String buildActionJs(String payload) {
        return "(function(P){try{" +
                DEEP_DOM_HELPER_JS +
                "var op=P.op||'';" +
                "if(op==='scroll'){" +
                "  if(P.ref||P.selector||P.targetText){var se=pick(P,false);if(se){se.scrollIntoView({block:'center',behavior:'smooth'});return JSON.stringify({ok:true,scrolledTo:(se.innerText||se.tagName).slice(0,40),scrollY:Math.round(window.scrollY)});}}" +
                "  if(P.to==='top'){window.scrollTo({top:0,behavior:'smooth'});return JSON.stringify({ok:true,scrollY:0});}" +
                "  if(P.to==='bottom'){window.scrollTo({top:document.body?document.body.scrollHeight:99999,behavior:'smooth'});return JSON.stringify({ok:true,scrollY:Math.round(window.scrollY)});}" +
                "  window.scrollBy({left:Number(P.dx)||0,top:Number(P.dy)||520,behavior:'smooth'});" +
                "  return JSON.stringify({ok:true,scrollY:Math.round(window.scrollY)});" +
                "}" +
                "if(op==='press'){" +
                "  var k=String(P.key||'Enter');" +
                "  var km={Enter:13,Escape:27,Space:32,' ':32,Tab:9,Backspace:8,ArrowUp:38,ArrowDown:40,ArrowLeft:37,ArrowRight:39};" +
                "  var kc=km[k]||k.charCodeAt(0)||13;" +
                "  var tgt=pick(P,false)||document.activeElement||document.body;" +
                "  var ev={key:k==='Space'?' ':k,code:k,keyCode:kc,which:kc,bubbles:true,cancelable:true,ctrlKey:!!P.ctrl,shiftKey:!!P.shift,altKey:!!P.alt};" +
                "  tgt.dispatchEvent(new KeyboardEvent('keydown',ev));" +
                "  tgt.dispatchEvent(new KeyboardEvent('keypress',ev));" +
                "  tgt.dispatchEvent(new KeyboardEvent('keyup',ev));" +
                "  return JSON.stringify({ok:true,pressed:k});" +
                "}" +
                "if(op==='hover'){" +
                "  var el=pick(P,true);if(!el)return JSON.stringify({ok:false,error:'未找到悬停目标'});" +
                "  var r=el.getBoundingClientRect();var opts={bubbles:true,clientX:r.left+r.width/2,clientY:r.top+r.height/2};" +
                "  try{el.dispatchEvent(new PointerEvent('pointerover',opts));el.dispatchEvent(new PointerEvent('pointerenter',opts));}catch(_){}" +
                "  el.dispatchEvent(new MouseEvent('mouseover',opts));el.dispatchEvent(new MouseEvent('mouseenter',opts));" +
                "  return JSON.stringify({ok:true,hovered:(el.innerText||el.tagName).slice(0,40)});" +
                "}" +
                "if(op==='click'||op==='dblclick'){" +
                "  var el=pick(P,true);if(!el)return JSON.stringify({ok:false,error:'未找到目标元素'});" +
                "  firePointerClick(el,op==='dblclick');" +
                "  return JSON.stringify({ok:true,clicked:(el.innerText||el.getAttribute('aria-label')||el.tagName).slice(0,40)});" +
                "}" +
                "if(op==='type'){" +
                "  var el=pick(P,false)||document.activeElement;" +
                "  if(!el||el===document.body)el=queryDeep('input:not([type=hidden]):not([disabled]),textarea:not([disabled]),[contenteditable=true]');" +
                "  if(!el)return JSON.stringify({ok:false,error:'未找到可输入元素'});" +
                "  try{el.scrollIntoView({block:'center'});}catch(_){}" +
                "  el.focus();" +
                "  var val=String(P.text!==undefined?P.text:(P.value!==undefined?P.value:''));" +
                "  if(el.isContentEditable){" +
                "    el.textContent=P.clear===false?(el.textContent||'')+val:val;" +
                "    el.dispatchEvent(new InputEvent('input',{bubbles:true,data:val}));" +
                "  }else{" +
                "    var next=P.clear===false?String(el.value||'')+val:val;" +
                "    var proto=el.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;" +
                "    var setter=Object.getOwnPropertyDescriptor(proto,'value');" +
                "    if(setter&&setter.set)setter.set.call(el,next);else el.value=next;" +
                "    el.dispatchEvent(new Event('input',{bubbles:true}));" +
                "    el.dispatchEvent(new Event('change',{bubbles:true}));" +
                "  }" +
                "  if(P.submit){" +
                "    if(el.form){el.form.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));try{el.form.submit();}catch(_){}}" +
                "    else{" +
                "      el.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',keyCode:13,bubbles:true}));" +
                "      el.dispatchEvent(new KeyboardEvent('keyup',{key:'Enter',keyCode:13,bubbles:true}));" +
                "      var btn=el.parentElement&&el.parentElement.querySelector('button,[role=button],[type=submit],.search-btn,.nav-search-btn');" +
                "      if(btn)firePointerClick(btn,false);" +
                "    }" +
                "  }" +
                "  return JSON.stringify({ok:true,typed:val.slice(0,60)});" +
                "}" +
                "if(op==='select'){" +
                "  var el=pick(P,false);if(!el||el.tagName!=='SELECT')return JSON.stringify({ok:false,error:'未找到下拉框 select'});" +
                "  var want=String(P.value!==undefined?P.value:(P.text||'')).trim();" +
                "  var matched=false;" +
                "  for(var i=0;i<el.options.length;i++){var o=el.options[i];if(o.value===want||(o.text||'').trim().indexOf(want)>=0){el.selectedIndex=i;matched=true;break;}}" +
                "  if(!matched)return JSON.stringify({ok:false,error:'下拉框无匹配项:'+want});" +
                "  el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));" +
                "  return JSON.stringify({ok:true,selected:el.options[el.selectedIndex].text});" +
                "}" +
                "if(op==='check'){" +
                "  var el=pick(P,true);if(!el)return JSON.stringify({ok:false,error:'未找到勾选框'});" +
                "  var want=P.checked!==false; if(el.checked!==want)firePointerClick(el,false);" +
                "  return JSON.stringify({ok:true,checked:!!el.checked});" +
                "}" +
                "if(op==='find'){" +
                "  var q=String(P.query||P.targetText||P.text||'').trim();" +
                "  if(!q)return JSON.stringify({ok:false,error:'find 缺少 query'});" +
                "  var ql=q.toLowerCase(); var hits=[];" +
                "  var lines=(document.body?document.body.innerText:'').split(/\\r?\\n/).map(function(s){return s.trim();}).filter(Boolean);" +
                "  for(var i=0;i<lines.length&&hits.length<18;i++){if(lines[i].toLowerCase().indexOf(ql)>=0)hits.push(lines[i].slice(0,140));}" +
                "  var refs=[]; var els=document.querySelectorAll('[data-pb-ref]');" +
                "  for(var j=0;j<els.length&&refs.length<18;j++){var t=(els[j].innerText||els[j].getAttribute('aria-label')||els[j].placeholder||'').replace(/\\s+/g,' ').trim();" +
                "    if(t.toLowerCase().indexOf(ql)>=0)refs.push({ref:Number(els[j].getAttribute('data-pb-ref')),tag:els[j].tagName.toLowerCase(),text:t.slice(0,60)});}" +
                "  return JSON.stringify({ok:true,query:q,lines:hits,refs:refs});" +
                "}" +
                "if(op==='extract'){" +
                "  var kind=String(P.kind||'text');" +
                "  var off=Math.max(0,Number(P.offset)||0); var lim=Math.min(6000,Math.max(400,Number(P.limit)||3000));" +
                "  if(kind==='links'){" +
                "    var ls=[]; document.querySelectorAll('a[href]').forEach(function(a){if(a.href&&a.href.indexOf('http')===0){var t=(a.innerText||a.title||'').replace(/\\s+/g,' ').trim();if(t)ls.push({text:t.slice(0,70),href:a.href.slice(0,180)});}});" +
                "    return JSON.stringify({ok:true,kind:'links',total:ls.length,items:ls.slice(off,off+50)});" +
                "  }" +
                "  var full=(document.body?document.body.innerText:'').replace(/\\n{3,}/g,'\\n\\n').trim();" +
                "  return JSON.stringify({ok:true,kind:'text',totalChars:full.length,offset:off,content:full.slice(off,off+lim)});" +
                "}" +
                "if(op==='eval'){" +
                "  var r=(0,eval)(P.code);" +
                "  var out=(r===undefined)?null:(typeof r==='object'?JSON.stringify(r):String(r));" +
                "  return JSON.stringify({ok:true,result:out===null?null:out.slice(0,3000)});" +
                "}" +
                "return JSON.stringify({ok:false,error:'未知动作:'+op});" +
                "}catch(e){return JSON.stringify({ok:false,error:String(e)});}})(" + payload + ")";
    }

    private void opVideo(JSONObject args, NativeActions.Callback cb) {
        if (!isActive()) {
            cb.fail(NativeActions.UNAVAILABLE, "内置浏览器尚未打开");
            return;
        }
        setAiStatus("视频 · " + args.optString("cmd", ""));
        String payload = args.toString();
        String js = "(function(P){try{" +
                "var vids=[];function findV(r,d){if(!r||d>5)return;r.querySelectorAll('video').forEach(function(v){vids.push(v);});" +
                "  r.querySelectorAll('*').forEach(function(h){if(h.shadowRoot)findV(h.shadowRoot,d+1);if(h.tagName==='IFRAME'){try{if(h.contentDocument)findV(h.contentDocument,d+1);}catch(_){}}});}findV(document,0);" +
                "var v=vids.find(function(x){return x.readyState>0||x.src||x.currentSrc;})||vids[0];" +
                "if(!v){" +
                "  var playBtn=document.querySelector('.bpx-player-ctrl-play,.bilibili-player-video-btn-start,[aria-label*=播放],[class*=play-btn]');" +
                "  if(P.cmd==='play'&&playBtn){playBtn.click();return JSON.stringify({ok:true,via:'button'});}" +
                "  return JSON.stringify({ok:false,error:'当前页面暂未检测到视频元素'});" +
                "}" +
                "if(P.cmd==='play'){v.muted=false;var pr=v.play();if(pr&&pr.catch)pr.catch(function(){v.muted=true;v.play();});}" +
                "else if(P.cmd==='pause'){v.pause();}" +
                "else if(P.cmd==='seek'){" +
                "  var val=String(P.value||'0').trim();" +
                "  if(val.startsWith('+')||val.startsWith('-')) v.currentTime=Math.max(0,(v.currentTime||0)+Number(val));" +
                "  else v.currentTime=Math.max(0,Number(val)||0);" +
                "}" +
                "else if(P.cmd==='rate'){v.playbackRate=Math.max(0.25,Math.min(4,Number(P.rate)||1));}" +
                "else if(P.cmd==='mute'){v.muted=P.muted!==false;}" +
                "else if(P.cmd==='fullscreen'){if(v.requestFullscreen)v.requestFullscreen();else if(v.webkitEnterFullscreen)v.webkitEnterFullscreen();}" +
                "return JSON.stringify({ok:true,paused:v.paused,currentTime:Math.round(v.currentTime||0),duration:Math.round(v.duration||0),rate:v.playbackRate||1,muted:v.muted});" +
                "}catch(e){return JSON.stringify({ok:false,error:String(e)});}})(" + payload + ")";
        evalJson(js, cb);
    }

    private void opScreenshot(NativeActions.Callback cb) {
        WebView w = activeWeb();
        if (!isActive() || w == null || w.getWidth() <= 4 || w.getHeight() <= 4) {
            cb.fail(NativeActions.UNAVAILABLE, "内置浏览器尚未渲染就绪，请稍后再试");
            return;
        }
        String url = w.getUrl() == null ? "" : w.getUrl();
        // 3) 隐藏/被遮挡的工作区禁止从主窗口旧矩形取截图：
        // workspace 模式下只有 workspaceRect 有效（前端刚提交过可见矩形）才允许 PixelCopy 主窗口；
        // 否则（前端已撤销 viewport / 工作区被遮挡或隐藏）只能走离屏 draw(Canvas)，绝不用主窗口矩形。
        boolean workspaceVisible = !"workspace".equals(mode) || !workspaceRect.isEmpty();
        // 可见态在 Android 8+ 优先走 PixelCopy，彻底解决硬件加速视频/WebGL 黑屏；折叠离屏态走 draw(Canvas)
        if (workspaceVisible && !"collapsed".equals(mode) && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && activity.getWindow() != null) {
            int[] loc = new int[2];
            w.getLocationInWindow(loc);
            int width = w.getWidth();
            int height = w.getHeight();
            if (width > 4 && height > 4 && loc[0] >= 0 && loc[1] >= 0) {
                try {
                    Bitmap raw = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888);
                    Rect src = new Rect(loc[0], loc[1], loc[0] + width, loc[1] + height);
                    PixelCopy.request(activity.getWindow(), src, raw, copyRes -> {
                        if (copyRes == PixelCopy.SUCCESS) {
                            encodeAndReturnBitmap(raw, url, cb);
                        } else {
                            raw.recycle();
                            captureByCanvas(w, url, cb);
                        }
                    }, main);
                    return;
                } catch (Exception ignored) {
                    // 回退 Canvas 方案
                }
            }
        }
        captureByCanvas(w, url, cb);
    }

    private void captureByCanvas(WebView w, String url, NativeActions.Callback cb) {
        try {
            Bitmap raw = Bitmap.createBitmap(w.getWidth(), w.getHeight(), Bitmap.Config.ARGB_8888);
            Canvas c = new Canvas(raw);
            w.draw(c);
            encodeAndReturnBitmap(raw, url, cb);
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, "浏览器截屏失败：" + e.getMessage());
        }
    }

    /** 第 5 批热点：缩放/JPEG/Base64 移出主线程，在后台编码线程完成后回主线程回调（只结算一次）。 */
    private void encodeAndReturnBitmap(Bitmap raw, String url, NativeActions.Callback cb) {
        AtomicBoolean done = new AtomicBoolean(false);
        encodeExecutor.execute(() -> {
            try {
                int maxW = 1080;
                Bitmap scaled = raw.getWidth() > maxW
                        ? Bitmap.createScaledBitmap(raw, maxW, Math.max(1, Math.round(raw.getHeight() * (maxW / (float) raw.getWidth()))), true)
                        : raw;
                ByteArrayOutputStream bos = new ByteArrayOutputStream();
                scaled.compress(Bitmap.CompressFormat.JPEG, 78, bos);
                if (scaled != raw) scaled.recycle();
                raw.recycle();
                String b64 = Base64.encodeToString(bos.toByteArray(), Base64.NO_WRAP);
                JSONObject out = new JSONObject()
                        .put("mime", "image/jpeg").put("data", b64).put("url", url).put("desktopUa", desktopUa);
                if (done.compareAndSet(false, true)) main.post(() -> cb.ok(out));
            } catch (Exception e) {
                try { raw.recycle(); } catch (Exception ignored) {}
                String msg = e.getMessage() == null ? "unknown" : e.getMessage();
                if (done.compareAndSet(false, true)) main.post(() -> cb.fail(NativeActions.FAILED, "浏览器截图编码失败：" + msg));
            }
        });
    }

    private void evalJson(String js, NativeActions.Callback cb) {
        evalJsonOn(activeWeb(), js, cb);
    }

    /** 在指定 WebView 上执行观察脚本（后台巡检标签不经过 activeWeb）。 */
    private void evalJsonOn(WebView w, String js, NativeActions.Callback cb) {
        if (w == null) {
            cb.fail(NativeActions.UNAVAILABLE, "内置浏览器未就绪");
            return;
        }
        w.evaluateJavascript(js, value -> {
            try {
                if (value == null || "null".equals(value)) {
                    cb.ok(new JSONObject().put("ok", true));
                    return;
                }
                String unwrapped = new JSONArray("[" + value + "]").getString(0);
                cb.ok(new JSONObject(unwrapped));
            } catch (Exception e) {
                cb.fail(NativeActions.FAILED, "解析页面返回失败：" + e.getMessage());
            }
        });
    }
}
