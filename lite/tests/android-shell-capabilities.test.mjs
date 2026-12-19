/**
 * 安卓壳能力回归（2026-12-06，APK 0.3.3）：定位权限 + 原生剪贴板读取桥。
 *
 * 定位：phone 工具的 location 动作一直存在，但已发布的 0.3.2 包合并后的 Manifest 里
 * **没有任何定位权限**（解包核对过）。Capacitor 的 WebChromeClient 在
 * onGeolocationPermissionsShowPrompt 里会向系统申请 ACCESS_COARSE/FINE_LOCATION，
 * Manifest 没声明 → 系统直接返回拒绝 → 手机上连授权窗都不弹，定位恒失败。
 *
 * 剪贴板读取：安卓 WebView 对 navigator.clipboard.readText() 没有 clipboard-read 授权界面，
 * 实测恒为 "Read permission denied"，且 AI 远程下发的指令没有用户手势 → 网页 API 无解，
 * 只能由原生 ClipboardManager 代读。桥对象对 WebView 内所有 frame 可见，必须有闸。
 *
 * 源码级断言（与 phone-agent-ui-state.test.mjs 同风格）：真机行为无法在此实例化。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(resolve(root, p), 'utf8');
const manifest = read('android/app/src/main/AndroidManifest.xml');
const activity = read('android/app/src/main/java/com/polarislite/app/MainActivity.java');
const bridge = read('android/app/src/main/java/com/polarislite/app/PolarisNative.java');

test('Manifest 必须声明粗略 + 精确定位权限（否则系统直接拒绝，授权窗都不弹）', () => {
  assert.match(manifest, /<uses-permission android:name="android\.permission\.ACCESS_COARSE_LOCATION" \/>/);
  assert.match(manifest, /<uses-permission android:name="android\.permission\.ACCESS_FINE_LOCATION" \/>/);
});

// ---- app-doctor 二期（2026-12-07）：原生排障管道源码级断言 ----
// 真机行为无法在此实例化（与 phone-agent-ui-state.test.mjs 同风格），退而验证
// 「壳源码必须包含正确的钩子形态」——漏挂/挂错线程/吞异常三类历史坑都在断言里防。

test('app-doctor 二期：WebChromeClient 必须转发 onConsoleMessage 给 nativeBridge（控制台错误→排障管道）', () => {
  assert.match(activity, /onConsoleMessage\(android\.webkit\.ConsoleMessage cm\)/, '包装 client 必须覆写 onConsoleMessage');
  const fwd = activity.indexOf('nativeBridge.forwardConsole(cm.message(), cm.messageLevel())');
  const deleg = activity.indexOf('current.onConsoleMessage(cm)');
  assert.ok(fwd > 0, '必须先转发给 nativeBridge（收数）');
  assert.ok(deleg > fwd, '再委托回原 Capacitor client（不吞文件选择/全屏等能力）');
});

test('app-doctor 二期：forwardConsole 只收 ERROR/WARN，且必须切主线程 evaluateJavascript', () => {
  assert.match(bridge, /void forwardConsole\(String message, android\.webkit\.ConsoleMessage\.MessageLevel level\)/);
  const body = bridge.slice(bridge.indexOf('void forwardConsole'));
  const end = bridge.indexOf('\n    }', body.length > 0 ? bridge.indexOf('void forwardConsole') : 0);
  const fn = bridge.slice(bridge.indexOf('void forwardConsole'), end);
  assert.match(fn, /MessageLevel\.ERROR/, 'ERROR 级必收');
  assert.match(fn, /MessageLevel\.WARNING/, 'WARN 级必收');
  assert.match(fn, /runOnUiThread/, '必须切主线程（evaluateJavascript 需在 UI 线程调）');
  assert.match(fn, /__appDoctorPush/, '必须走网页层统一入口（原生不直接发 HTTP）');
});

test('app-doctor 二期：log.push handler 必须存在且不过度暴露（kind 固定 native.log，网页层再清洗）', () => {
  assert.match(bridge, /handlers\.put\("log\.push"/, '原生日志推送 handler 必须注册');
  const i = bridge.indexOf('"log.push"');
  const seg = bridge.slice(i, i + 900);
  assert.match(seg, /__appDoctorPush/, 'log.push 必须落到网页层入口');
  assert.doesNotMatch(seg, /HttpURLConnection|okhttp/i, '原生侧不得直接发 HTTP（上报策略归网页插件，壳免重打包）');
});

test('app-doctor 三期：反代可观测——pipe 失败/上游超时/回退直连必留痕，走 pushDoctorLog 通道', () => {
  // pipe：上游连接必须带 5s 超时（挂起=页面转圈不可用），失败走 proxyLog
  assert.match(activity, /connect\(new java\.net\.InetSocketAddress\(up\.getHost\(\), upPort\), 5000\)/, '上游连接必须 5s 超时');
  assert.match(activity, /proxyLog\("net\.upstream", "error"/, '上游连接失败必须留痕');
  assert.match(activity, /proxyLog\("net\.proxy", "warn", "pipe 异常/, 'pipe 异常必须留痕');
  // 端口全占/启动失败回退直连时必留痕（旧行为静默 return null）
  assert.match(activity, /代理端口全被占，回退直连/, '端口全占回退直连必须留痕');
  assert.match(activity, /代理启动失败，回退直连/, '代理启动失败必须留痕');
  // 成功链路 1/20 抽样（控量），原生不发 HTTP
  assert.match(activity, /ThreadLocalRandom\.current\(\)\.nextInt\(20\)/, '成功链路必须 1/20 抽样');
  assert.match(bridge, /void pushDoctorLog\(String kind, String level, String msg\)/, 'pushDoctorLog 通道必须存在');
  // 只检查 pushDoctorLog 方法体（800 字符内），不查其后全文——后文 getPageUrl 等合法 URL 调用会误伤
  const seg = bridge.slice(bridge.indexOf('pushDoctorLog'), bridge.indexOf('pushDoctorLog') + 800);
  assert.doesNotMatch(seg, /HttpURLConnection|okhttp|new URL\(/i, '原生侧不得直接发 HTTP');
  assert.match(seg, /__appDoctorPush/, '必须落到网页层统一入口');
});

test('原生桥必须在页面加载之前挂到 WebView（addJavascriptInterface 只对其后加载的页面生效）', () => {
  assert.match(activity, /addJavascriptInterface\(nativeBridge, PolarisNative\.JS_NAME\)/, '必须挂 PolarisNative');
  const superAt = activity.indexOf('super.onCreate(savedInstanceState);');
  const hookAt = activity.indexOf('addJavascriptInterface(nativeBridge');
  const loadAt = activity.indexOf('webView.loadUrl(target');
  assert.ok(superAt > 0 && hookAt > superAt, '桥要在 super.onCreate 之后挂（此时 Bridge 已建好 WebView）');
  assert.ok(hookAt < loadAt, '桥必须早于 onResume 里切到电脑源的 loadUrl');
});

test('原生桥安全闸：主框架专属令牌 + 页面源白名单', () => {
  // 令牌：每次主文档开始加载重新生成，只在 onPageFinished 注入主框架
  assert.match(bridge, /@JavascriptInterface\s+public String readClipboard\(String providedToken\)/, '桥方法必须要求调用方带令牌');
  const methodAt = bridge.indexOf('public String readClipboard(String providedToken)');
  const methodBody = bridge.slice(methodAt, bridge.indexOf('private boolean pageAllowed()'));
  const tokenAt = methodBody.indexOf('!providedToken.equals(token)');
  const pageAt = methodBody.indexOf('!pageAllowed()');
  assert.ok(tokenAt > 0, '必须校验令牌');
  assert.ok(pageAt > tokenAt, '令牌之后还必须校验页面源白名单');
  assert.match(bridge, /view\.evaluateJavascript\("window\." \+ TOKEN_JS \+ "=" \+ quote\(token\) \+ ";", null\)/, '令牌仅经 evaluateJavascript 注入主框架');
  assert.match(activity, /nativeBridge\.onPageStarted\(url\)/, '主文档开始加载必须换令牌');
  assert.match(activity, /nativeBridge\.onPageFinished\(view\)/, '主文档加载完成必须注入令牌');
  // 主框架回调必须委托 super，否则丢掉 Capacitor 自己的注入
  assert.match(activity, /onPageStarted\(WebView view, String url, android\.graphics\.Bitmap favicon\) \{\s*super\.onPageStarted\(view, url, favicon\);/);
  assert.match(activity, /onPageFinished\(WebView view, String url\) \{\s*super\.onPageFinished\(view, url\);/);
});

test('原生桥页面源白名单 = 当前电脑源（引导页与其他源一律拒绝）', () => {
  assert.match(activity, /String pageOrigin\(\) \{/, 'MainActivity 必须提供 pageOrigin()');
  assert.match(activity, /return "http:\/\/127\.0\.0\.1:" \+ proxyPort \+ "\/";/, '走反代时页面源是 127.0.0.1:port');
  assert.match(bridge, /return base != null && !topUrl\.isEmpty\(\) && topUrl\.startsWith\(base\);/, '主文档地址必须以电脑源为前缀');
});

test('原生读剪贴板：切回主线程、限时等待、失败返回 null 而不是抛错', () => {
  assert.match(activity, /nativeBridge = new PolarisNative\(this\);/, '壳必须挂原生桥');
  assert.ok(activity.includes('addJavascriptInterface'), '必须经 addJavascriptInterface 挂桥');
  assert.match(bridge, /MAIN_TIMEOUT_SECONDS, TimeUnit\.SECONDS\)/, '必须限时等待');
  assert.match(bridge, /cm == null \|\| !cm\.hasPrimaryClip\(\)\) return "";/, '空剪贴板返回空串，与「不可用(null)」区分');
});

test('能力包（0.4.0）：dispatch 统一入口 + 结构化错误 + scheme 白名单', () => {
  assert.match(bridge, /public String dispatch\(String providedToken, String method, String argsJson\)/, 'dispatch 统一入口');
  assert.match(bridge, /"no-token"\|"not-allowed"\|"bad-args"\|"no-permission"\|"api-error"\|"unsupported"|no-token/, '错误码需结构化');
  assert.ok(bridge.includes('"clipboard.read"') && bridge.includes('"clipboard.write"'), '剪贴板能力须 dispatch 化');
  assert.ok(['"vibrate"', '"battery"', '"network"', '"screen.state"', '"device.info"', '"toast"', '"openUrl"'].every(
    (m) => bridge.includes(m)), '首批 6 项轻能力 + openUrl 必须齐');
  assert.match(bridge, /scheme\.equals\("https"\)/, 'openUrl 必须做 scheme 白名单');
});
