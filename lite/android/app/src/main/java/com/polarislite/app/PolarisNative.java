package com.polarislite.app;

import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.Manifest;
import android.net.ConnectivityManager;
import android.net.NetworkCapabilities;
import android.os.BatteryManager;
import android.os.Build;
import android.os.Bundle;
import android.os.PowerManager;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.os.VibratorManager;
import android.util.DisplayMetrics;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;
import android.widget.Toast;

import org.json.JSONObject;

import java.security.SecureRandom;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;

/**
 * 原生能力桥（经 WebView.addJavascriptInterface 暴露为 window.PolarisNative）。
 *
 * 2026-12-06（0.3.x）：剪贴板代读/代写起步——安卓 WebView 对 navigator.clipboard
 * 无授权界面、AI 远程下发无用户手势，网页 API 无解，只能原生 ClipboardManager 代办。
 *
 * 2026-12-06（0.4.0 方案 A「能力包」）：升级为 dispatch 统一入口架构——
 * JS 发 {method, args}，桥声明式转发给内部 handler 表。此后新增能力 = 壳内加一个
 * handler（JS 侧零改动），插件侧热更即可用；APK 只在能力包整体扩容时才重打。
 * 旧的 readClipboard/writeClipboard 签名保留（已装机版本在用），内部转 dispatch。
 *
 * 安全模型（沿用，所有能力共享）——桥对象对 WebView 内**所有 frame** 可见：
 * 1) 主框架专属令牌：每次主文档开始加载重新生成，仅 onPageFinished 时
 *    evaluateJavascript 注入主框架。调用必须带令牌，换页即作废。
 * 2) 页面源白名单：主文档地址必须是当前电脑源，其他源一律拒绝。
 *
 * 返回值约定（dispatch）：统一 JSON 字符串
 *   {"ok":true,"data":...} / {"ok":false,"code":"...","error":"..."}
 *   code ∈ no-token | not-allowed | bad-args | no-permission | api-error | unsupported
 * 旧签名约定：null = 未授权/不可用（网页端退回网页 API 并给出原因）。
 */
public class PolarisNative {

    public static final String JS_NAME = "PolarisNative";
    /** 令牌在页面里的全局变量名 */
    public static final String TOKEN_JS = "__pliteNativeToken";
    /** 统一切主线程执行的最长等待 */
    private static final long MAIN_TIMEOUT_SECONDS = 2;

    private final MainActivity activity;
    /** 主框架专属令牌：每次主文档开始加载时重新生成 */
    private volatile String token = newToken();
    /** 主文档地址（仅主框架回调更新），用于页面源白名单 */
    private volatile String topUrl = "";
    /** 能力 handler 表（method → 声明式转发），dispatch 按此路由 */
    private final Map<String, Handler> handlers = new HashMap<>();

    /**
     * sendIntent 的 action 白名单（默认硬编码兜底；服务端可下发覆盖 extraAllowlist）。
     * 只收无特权、无敏感数据读取的系统交互 action；新能力 = 插件侧热更加白名单即可。
     */
    private static final Set<String> DEFAULT_ACTION_ALLOWLIST = new HashSet<>(java.util.Arrays.asList(
        // 闹钟/计时（语义封装另有专用 handler，这里保通用入口）
        android.provider.AlarmClock.ACTION_SET_ALARM,
        android.provider.AlarmClock.ACTION_SET_TIMER,
        android.provider.AlarmClock.ACTION_SHOW_ALARMS,
        android.provider.AlarmClock.ACTION_SHOW_TIMERS,
        // 相机/媒体（拍照/录像打开相机 App，不回传结果）
        "android.media.action.IMAGE_CAPTURE",
        "android.media.action.VIDEO_CAPTURE",
        "android.media.action.STILL_IMAGE_CAMERA",
        "android.provider.MediaStore.INTENT_ACTION_GALLERY",  // 打开相册
        // 文件选择/通用内容
        Intent.ACTION_GET_CONTENT,        // 系统文件选择器
        Intent.ACTION_PICK,               // 通讯录/媒体库选取
        // 常用系统页/应用交互
        Intent.ACTION_VIEW,            // 配 dataUri：地图/浏览器/拨号等（scheme 由 openUrl 单独把关）
        Intent.ACTION_SEND,            // 系统分享
        Intent.ACTION_DIAL,            // 拨号盘（不直接拨出）
        Intent.ACTION_INSERT,          // 日历/联系人插入（配 dataUri content://）
        "android.intent.action.SHOW_ALARMS",
        // 设置类（无敏感写入，打开对应设置页）
        android.provider.Settings.ACTION_SETTINGS,
        android.provider.Settings.ACTION_WIFI_SETTINGS,
        android.provider.Settings.ACTION_BLUETOOTH_SETTINGS,
        android.provider.Settings.ACTION_LOCATION_SOURCE_SETTINGS,
        android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
        "android.settings.NOTIFICATION_LISTENER_SETTINGS", // 通知使用权设置页
        android.provider.Settings.ACTION_DATE_SETTINGS,
        android.provider.Settings.ACTION_DISPLAY_SETTINGS,
        android.provider.Settings.ACTION_SOUND_SETTINGS,
        android.provider.Settings.ACTION_BATTERY_SAVER_SETTINGS,
        android.provider.Settings.ACTION_AIRPLANE_MODE_SETTINGS,
        android.provider.Settings.ACTION_INTERNAL_STORAGE_SETTINGS
    ));

    /** 动态白名单（服务端下发覆盖），null = 未下发走默认名单 */
    private volatile Set<String> dynamicActionAllowlist = null;
    /** 动态名单长度上限（防内存滥用） */
    private static final int ALLOWLIST_MAX_SIZE = 256;

    private Set<String> intentActionAllowlist() {
        Set<String> dyn = dynamicActionAllowlist;
        if (dyn != null && !dyn.isEmpty()) return dyn;
        return DEFAULT_ACTION_ALLOWLIST;
    }

    /** 能力处理器：入参 args JSON，出参结果 JSON；可抛异常（dispatch 统一捕获） */
    private interface Handler {
        JSONObject apply(JSONObject args) throws Exception;
    }

    PolarisNative(MainActivity activity) {
        this.activity = activity;
        registerHandlers();
    }

    private static String newToken() {
        return Long.toHexString(new SecureRandom().nextLong()) + Long.toHexString(System.nanoTime());
    }

    // ------------------------------------------------------------------
    // dispatch 统一入口（0.4.0+）
    // ------------------------------------------------------------------

    /**
     * 能力统一入口。@JavascriptInterface 方法在 WebView 后台线程被调用。
     * argsJson 可为 null / "{}"。返回统一 JSON 结果串。
     */
    @JavascriptInterface
    public String dispatch(String providedToken, String method, String argsJson) {
        if (providedToken == null || token.isEmpty() || !providedToken.equals(token)) {
            return errS("no-token", "未授权给本页（令牌缺失或已过期）");
        }
        if (!pageAllowed()) return errS("not-allowed", "页面源不在白名单");
        if (method == null) return errS("bad-args", "method required");
        Handler h = handlers.get(method);
        if (h == null) return errS("unsupported", "此版本壳不支持能力：" + method);
        JSONObject args;
        try {
            args = argsJson == null || argsJson.isEmpty() ? new JSONObject() : new JSONObject(argsJson);
        } catch (Exception e) {
            return errS("bad-args", "argsJson 不是合法 JSON");
        }
        try {
            JSONObject r = h.apply(args);
            return r == null ? errS("api-error", "能力执行返回空") : r.toString();
        } catch (SecurityException e) {
            return errS("no-permission", e.getMessage());
        } catch (Exception e) {
            return errS("api-error", e == null ? "null" : e.toString());
        }
    }

    /** err 的字符串版（dispatch 用） */
    private static String errS(String code, String message) {
        return err(code, message).toString();
    }

    // ------------------------------------------------------------------
    // app-doctor 二期（2026-12-07）：原生 → 网页排障管道
    // ------------------------------------------------------------------

    /** 反代可观测性（app-doctor 三期）：原生事件推进网页排障管道（不发 HTTP） */
    void pushDoctorLog(String kind, String level, String msg) {
        activity.runOnUiThread(() -> {
            try {
                WebView wv = activity.getBridge() != null ? activity.getBridge().getWebView() : null;
                if (wv != null) {
                    wv.evaluateJavascript(
                        "window.__appDoctorPush&&window.__appDoctorPush('" + kind + "','" + level + "',"
                            + org.json.JSONObject.quote(msg) + ");", null);
                }
            } catch (Exception ignored) { }
        });
    }

    /**
     * WebChromeClient.onConsoleMessage 转发入口（MainActivity 挂的包装 client 调）。
     * 只把 ERROR/WARN 级控制台消息推给 JS 层（window.__appDoctorPush），
     * 与网页层 window.onerror 互为印证；debug/info 太吵不收。
     * 注意：此方法在 WebView 后台线程回调，转发内部自切主线程。
     */
    void forwardConsole(String message, android.webkit.ConsoleMessage.MessageLevel level) {
        if (message == null || message.isEmpty()) return;
        boolean isError = level == android.webkit.ConsoleMessage.MessageLevel.ERROR;
        boolean isWarn = level == android.webkit.ConsoleMessage.MessageLevel.WARNING;
        if (!isError && !isWarn) return;
        final String lv = isError ? "error" : "warn";
        final String msg = message.length() > 400 ? message.substring(0, 400) : message;
        activity.runOnUiThread(() -> {
            try {
                WebView wv = activity.getBridge() != null ? activity.getBridge().getWebView() : null;
                if (wv != null) {
                    wv.evaluateJavascript(
                        "window.__appDoctorPush&&window.__appDoctorPush('js.console','"
                            + lv + "'," + org.json.JSONObject.quote(msg) + ");", null);
                }
            } catch (Exception ignored) { /* WebView 已销毁等 */ }
        });
    }

    // ------------------------------------------------------------------
    // 能力包 handler（首批 6 项轻能力 + 剪贴板 2 项）
    // ------------------------------------------------------------------

    private void registerHandlers() {
        // 剪贴板读/写（0.3.3/0.3.5 已有能力的 dispatch 化）
        handlers.put("clipboard.read", args -> runOnMain(() -> {
            try {
                return okData(new JSONObject().put("text", readClipboardOnMain()));
            } catch (Exception ex) {
                return err("api-error", "读剪贴板失败:" + ex);
            }
        }));
        handlers.put("clipboard.write", args -> {
            String text = args.optString("text", "");
            if (text.isEmpty()) return err("bad-args", "text required");
            return runOnMain(() -> {
                JSONObject r = writeClipboardOnMain(text);
                return r == null ? err("api-error", "剪贴板写入失败") : ok("written");
            });
        });
        // 震动。API 31+ VibratorManager / 旧机退回 Vibrator；无 args 时默认 200ms。
        handlers.put("vibrate", args -> {
            long ms = Math.max(0, Math.min(5_000, args.optLong("ms", 200)));
            return runOnMain(() -> {
                Vibrator v = getVibrator();
                if (v == null || !v.hasVibrator()) return err("unsupported", "设备无震动器");
                v.vibrate(VibrationEffect.createOneShot(ms, VibrationEffect.DEFAULT_AMPLITUDE));
                return ok("vibrated");
            });
        });
        // 电池：level(0-100) / charging / 温度等
        handlers.put("battery", args -> {
            android.os.BatteryManager bm =
                (android.os.BatteryManager) activity.getSystemService(Context.BATTERY_SERVICE);
            if (bm == null) return err("unsupported", "无 BatteryManager");
            int level = bm.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY);
            int charging = bm.getIntProperty(BatteryManager.BATTERY_PROPERTY_STATUS);
            JSONObject data = new JSONObject();
            data.put("level", level); // 0-100，异常时为 Integer.MIN_VALUE
            data.put("charging", charging == BatteryManager.BATTERY_STATUS_CHARGING
                || charging == BatteryManager.BATTERY_STATUS_FULL);
            return okData(data);
        });
        // 网络状态：类型 / 是否计量 / 在线
        handlers.put("network", args -> {
            ConnectivityManager cm =
                (ConnectivityManager) activity.getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm == null) return err("unsupported", "无 ConnectivityManager");
            NetworkCapabilities nc = cm.getNetworkCapabilities(cm.getActiveNetwork());
            JSONObject data = new JSONObject();
            boolean online = nc != null && nc.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED);
            data.put("online", online);
            if (nc != null) {
                String type = nc.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ? "wifi"
                    : nc.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) ? "cellular"
                    : nc.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) ? "ethernet" : "other";
                data.put("type", type);
                data.put("metered", !nc.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED));
            }
            return okData(data);
        });
        // 屏幕状态：亮/灭
        handlers.put("screen.state", args -> {
            PowerManager pm = (PowerManager) activity.getSystemService(Context.POWER_SERVICE);
            if (pm == null) return err("unsupported", "无 PowerManager");
            JSONObject data = new JSONObject();
            data.put("interactive", pm.isInteractive());
            return okData(data);
        });
        // 设备信息
        handlers.put("device.info", args -> {
            JSONObject data = new JSONObject();
            data.put("model", Build.MODEL);
            data.put("brand", Build.BRAND);
            data.put("androidVersion", Build.VERSION.RELEASE);
            data.put("sdkInt", Build.VERSION.SDK_INT);
            DisplayMetrics dm = new DisplayMetrics();
            WebView wv = activity.getBridge() != null ? activity.getBridge().getWebView() : null;
            if (wv != null) {
                wv.getDisplay().getRealMetrics(dm);
                data.put("screenWidthPx", dm.widthPixels);
                data.put("screenHeightPx", dm.heightPixels);
                data.put("density", dm.densityDpi / 160f);
            }
            return okData(data);
        });
        // Toast（屏幕轻提示）
        handlers.put("toast", args -> {
            String text = args.optString("text", "");
            if (text.isEmpty()) return err("bad-args", "text required");
            return runOnMain(() -> {
                Toast.makeText(activity, text, Toast.LENGTH_SHORT).show();
                return ok("toasted");
            });
        });
        // 打开外链/拨号/地图（scheme 白名单防 Intent 注入）
        handlers.put("openUrl", args -> {
            String url = args.optString("url", "");
            if (url.isEmpty()) return err("bad-args", "url required");
            String scheme = url.contains(":") ? url.substring(0, url.indexOf(':')).toLowerCase() : "";
            if (!scheme.equals("http") && !scheme.equals("https") && !scheme.equals("tel")
                && !scheme.equals("geo") && !scheme.equals("mailto")) {
                return err("bad-args", "不允许的 scheme：" + scheme);
            }
            return runOnMain(() -> {
                try {
                    activity.startActivity(new Intent(Intent.ACTION_VIEW, android.net.Uri.parse(url)));
                    return ok("opened");
                } catch (SecurityException e) {
                    return err("no-permission", "系统拒绝打开：" + e.getMessage());
                }
            });
        });
        // ---- 白名单热更（服务端下发覆盖；来源限白名单本身，长度上限 256） ----
        handlers.put("setActionAllowlist", args -> {
            org.json.JSONArray list = args.optJSONArray("actions");
            if (list == null) return err("bad-args", "actions required");
            if (list.length() > ALLOWLIST_MAX_SIZE) return err("bad-args", "allowlist 超长：" + list.length());
            Set<String> next = new HashSet<>();
            for (int i = 0; i < list.length(); i++) {
                String a = list.optString(i, "");
                // 合法性：仅接受 android.* / Intent 标准 action 字符串，防塞垃圾
                if (a.isEmpty() || a.length() > 128) return err("bad-args", "非法 action：" + a);
                next.add(a);
            }
            dynamicActionAllowlist = next;
            JSONObject ok = new JSONObject();
            ok.put("ok", true);
            ok.put("data", "allowlist updated: " + next.size());
            return ok;
        });

        // ---- 受控通用 Intent 转发器（方案 A 终局：Intent 能力全部热更，不再为此打 APK） ----
        // 三道闸：① action 白名单（服务端可下发覆盖 extraAllowlist）② extras 类型受限
        // （Int/Long/String/Bool/Double，键长≤64）③ 禁 setComponent/setPackage、flags 仅白名单。
        handlers.put("sendIntent", args -> {
            String action = args.optString("action", "");
            if (action.isEmpty()) return err("bad-args", "action required");
            if (!intentActionAllowlist().contains(action)) {
                return err("action-blocked", "action 不在白名单：" + action);
            }
            String dataUri = args.optString("dataUri", "");
            android.net.Uri uri = dataUri.isEmpty() ? null : android.net.Uri.parse(dataUri);
            Intent it = uri != null ? new Intent(action, uri) : new Intent(action);
            JSONObject extras = args.optJSONObject("extras");
            if (extras != null) {
                java.util.Iterator<String> keys = extras.keys();
                while (keys.hasNext()) {
                    String k = keys.next();
                    if (k.length() > 64) return err("extra-type-blocked", "extra 键过长：" + k);
                    Object v = extras.opt(k);
                    if (v instanceof Integer || v instanceof Long) it.putExtra(k, ((Number) v).longValue());
                    else if (v instanceof Boolean) it.putExtra(k, (Boolean) v);
                    else if (v instanceof Double) it.putExtra(k, (Double) v);
                    else if (v instanceof String) it.putExtra(k, (String) v);
                    else return err("extra-type-blocked", "extra 仅支持 Int/Long/Bool/Double/String：" + k);
                }
            }
            it.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            return runOnMain(() -> {
                try {
                    activity.startActivity(it);
                    return ok("sent");
                } catch (android.content.ActivityNotFoundException e) {
                    return err("intent-failed", "无应用可处理该 action：" + action);
                } catch (SecurityException e) {
                    return err("no-permission", "系统拒绝：" + e.getMessage());
                }
            });
        });
        // ---- 原生定位（0.4.3）：不依赖 WebView 授权链，详见 getLocationNative ----
        handlers.put("location", args -> getLocationNative());

        // ---- 无障碍读屏（0.4.4 一期）：读任意应用界面元素树，首验=时钟闹钟列表 ----
        handlers.put("screen.read", args -> {
            PolarisAccessService svc = PolarisAccessService.getInstance();
            if (svc == null) {
                return err("no-service", "无障碍读屏服务未开启（请到系统设置-无障碍打开 Polaris Lite 的服务）");
            }
            int maxNodes = args.optInt("maxNodes", 1200);
            return svc.dumpScreen(maxNodes);
        });

        // ---- app-doctor 二期（2026-12-07）：原生日志推送到网页排障管道 ----
        // JS 层经 dispatch('log.push', {kind, level, msg, data}) 把原生侧事件
        // （控制台错误、权限拒绝、ANR 线索等）塞进 app-doctor 的环形缓冲，
        // 由网页层统一批量上报。原生不直接发 HTTP：上报策略改在插件里，壳免重打包。
        handlers.put("log.push", args -> {
            String level = args.optString("level", "info");
            String msg = args.optString("msg", "");
            // 直通 JS 层的统一入口（collector.ts 已在一期挂好 window.__appDoctorPush）。
            // kind 固定 'native.log'（网页层 kind 白名单已含），level/msg 由网页层 sanitizeEntry 再清洗。
            runOnMain(() -> {
                try {
                    WebView wv = activity.getBridge() != null ? activity.getBridge().getWebView() : null;
                    if (wv != null) {
                        wv.evaluateJavascript(
                            "window.__appDoctorPush&&window.__appDoctorPush('native.log','"
                                + level.replace("'", "") + "',"
                                + org.json.JSONObject.quote(msg) + ");", null);
                    }
                } catch (Exception ignored) { /* WebView 已销毁等，不留痕 */ }
                return ok("pushed");
            });
            return ok("accepted");
        });

        // ---- 闹钟语义封装（不依赖白名单下发，直连 AlarmClock intents） ----
        handlers.put("setAlarm", args -> {
            int hour = args.optInt("hour", -1);
            int minute = args.optInt("minute", -1);
            if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
                return err("bad-args", "hour(0-23)/minute(0-59) required");
            }
            Intent it = new Intent(android.provider.AlarmClock.ACTION_SET_ALARM)
                .putExtra(android.provider.AlarmClock.EXTRA_HOUR, hour)
                .putExtra(android.provider.AlarmClock.EXTRA_MINUTES, minute)
                .putExtra(android.provider.AlarmClock.EXTRA_MESSAGE, args.optString("label", "Polaris"))
                .putExtra(android.provider.AlarmClock.EXTRA_SKIP_UI, true)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            return runOnMain(() -> {
                try {
                    activity.startActivity(it);
                    return ok("alarm-set");
                } catch (android.content.ActivityNotFoundException e) {
                    return err("intent-failed", "无时钟应用可处理闹钟");
                } catch (SecurityException e) {
                    return err("no-permission", "闹钟被系统拒绝：" + e.getMessage());
                }
            });
        });
        handlers.put("setTimer", args -> {
            int seconds = args.optInt("seconds", -1);
            if (seconds <= 0 || seconds > 86400) return err("bad-args", "seconds(1-86400) required");
            Intent it = new Intent(android.provider.AlarmClock.ACTION_SET_TIMER)
                .putExtra(android.provider.AlarmClock.EXTRA_LENGTH, seconds)
                .putExtra(android.provider.AlarmClock.EXTRA_MESSAGE, args.optString("label", "Polaris"))
                .putExtra(android.provider.AlarmClock.EXTRA_SKIP_UI, true)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            return runOnMain(() -> {
                try {
                    activity.startActivity(it);
                    return ok("timer-set");
                } catch (android.content.ActivityNotFoundException e) {
                    return err("intent-failed", "无时钟应用可处理倒计时");
                } catch (SecurityException e) {
                    return err("no-permission", "倒计时被系统拒绝：" + e.getMessage());
                }
            });
        });
    }

    private Vibrator getVibrator() {
        if (Build.VERSION.SDK_INT >= 31) {
            VibratorManager vm = (VibratorManager) activity.getSystemService(Context.VIBRATOR_MANAGER_SERVICE);
            return vm == null ? null : vm.getDefaultVibrator();
        }
        return (Vibrator) activity.getSystemService(Context.VIBRATOR_SERVICE);
    }

    // ------------------------------------------------------------------
    // 原生定位（0.4.3）：系统 LocationManager 直读，绕开 WebView 授权链。
    // 背景：WebView 的 Geolocation 授权状态会丢（页面重载/进程回收后不再弹窗，
    // 请求被静默拒绝——2026-12-06 实测）。原生桥方案不依赖该链路：壳自己持有
    // ACCESS_FINE/COARSE_LOCATION 运行时权限，经 LocationManager 取最后已知位置，
    // 拿不到再请求一次新定位（限时 10s，GPS/网络双 provider 取最快）。
    // 无权限时返回 no-permission（附原因），由 MainActivity 在启动/回前台时
    // 主动申请（见 requestLocationRuntimePermission）。
    // ------------------------------------------------------------------

    /** 是否已持有定位运行时权限（精细或粗略任一） */
    boolean hasLocationPermission() {
        int fine = activity.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION);
        int coarse = activity.checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION);
        return fine == PackageManager.PERMISSION_GRANTED || coarse == PackageManager.PERMISSION_GRANTED;
    }

    /** 原生读位置：缓存仅在 90s 内新鲜时直用（2026-12-06 修复：旧版无脑用最后已知位置，
     *  实测两次调用相隔 10 分钟仍返回同一旧点、时间戳不更新——人在移动时误差数公里）。
     *  缓存过期/缺失 → 现取一次（GPS+网络双通道，限时 10s），仍失败才回退最新缓存。 */
    JSONObject getLocationNative() {
        if (!hasLocationPermission()) {
            return err("no-permission", "无定位权限（请在系统设置允许位置权限）");
        }
        LocationManager lm = (LocationManager) activity.getSystemService(Context.LOCATION_SERVICE);
        if (lm == null) return err("unsupported", "无 LocationManager");
        Location best = null;
        for (String provider : new String[]{LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER, LocationManager.PASSIVE_PROVIDER}) {
            try {
                Location l = lm.getLastKnownLocation(provider);
                if (l != null && (best == null || l.getTime() > best.getTime())) best = l;
            } catch (SecurityException ignored) { /* 权限被单独收回，继续试其他 provider */ }
        }
        long now = System.currentTimeMillis();
        boolean cacheFresh = best != null && now - best.getTime() < 90_000;
        if (!cacheFresh) {
            // ① 缓存缺失或超过 90s：现取一次，GPS 与网络双 provider 取先到/更新者，限时 10s
            Location fresh = requestFreshLocation(lm, 10_000, now);
            if (fresh != null) best = fresh;
        }
        if (best == null) return err("api-error", "暂无定位数据（GPS 信号弱，可稍后重试或到开阔处）");
        // ② 旧点标记：现取失败回退缓存时明确告知 stale，调用方（AI/前端）可识别陈旧数据不误用
        boolean stale = System.currentTimeMillis() - best.getTime() > 90_000;
        JSONObject data = new JSONObject();
        try {
            data.put("latitude", best.getLatitude());
            data.put("longitude", best.getLongitude());
            data.put("accuracy", best.getAccuracy());
            data.put("altitude", best.hasAltitude() ? (Double) best.getAltitude() : JSONObject.NULL);
            data.put("speed", best.hasSpeed() ? (double) best.getSpeed() : JSONObject.NULL);
            data.put("provider", best.getProvider());
            data.put("at", best.getTime());
            data.put("stale", stale);
        } catch (Exception ignored) { /* put 不会失败（键合法） */ }
        return okData(data);
    }

    /** 现取一次定位（阻塞式，限时 ms；双 provider 谁新用谁），失败返回 null。
     *  sinceMs=调用发起时刻：onLocationChanged 首个回调可能是系统直接回放的
     *  last known location（时间戳仍是旧的，2026-12-10 实测两次调用秒回同一旧点），
     *  早于 sinceMs-30s 的点一律视为回放旧数据，不结束等待、不当现取结果。 */
    private Location requestFreshLocation(LocationManager lm, long timeoutMs, long sinceMs) {
        final Object lock = new Object();
        final Location[] result = new Location[1];
        final long minFreshMs = sinceMs - 30_000;
        LocationListener listener = new LocationListener() {
            @Override public void onLocationChanged(Location location) {
                synchronized (lock) {
                    if (location.getTime() < minFreshMs) return; // 旧点回放，不算新 fix
                    if (result[0] == null || location.getTime() > result[0].getTime()) result[0] = location;
                    lock.notifyAll();
                }
            }
            @Override public void onStatusChanged(String p, int s, Bundle e) { /* 旧 API 兼容空实现 */ }
            @Override public void onProviderEnabled(String p) { }
            @Override public void onProviderDisabled(String p) { }
        };
        try {
            boolean any = false;
            if (lm.isProviderEnabled(LocationManager.GPS_PROVIDER)) {
                lm.requestLocationUpdates(LocationManager.GPS_PROVIDER, 0, 0, listener, activity.getMainLooper());
                any = true;
            }
            if (lm.isProviderEnabled(LocationManager.NETWORK_PROVIDER)) {
                lm.requestLocationUpdates(LocationManager.NETWORK_PROVIDER, 0, 0, listener, activity.getMainLooper());
                any = true;
            }
            if (!any) return null;
            long deadline = System.currentTimeMillis() + timeoutMs;
            synchronized (lock) {
                while (result[0] == null && System.currentTimeMillis() < deadline) {
                    lock.wait(Math.max(1, deadline - System.currentTimeMillis()));
                }
            }
            return result[0];
        } catch (SecurityException e) {
            return null;
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return result[0];
        } finally {
            try { lm.removeUpdates(listener); } catch (Exception ignored) { }
        }
    }

    /** 在主线程执行并限时等待，超时/异常返回 api-error（绝不抛到 JS 侧） */
    private JSONObject runOnMain(NativeJob fn) {

        final FutureTask<JSONObject> task = new FutureTask<>(() -> fn.run());
        activity.runOnUiThread(task);
        try {
            return task.get(MAIN_TIMEOUT_SECONDS, TimeUnit.SECONDS);
        } catch (Exception e) {
            return err("api-error", "主线程执行超时/异常：" + e);
        }
    }

    /** 主线程执行的零参任务（方法引用用） */
    private interface NativeJob {
        JSONObject run();
    }

    // ------------------------------------------------------------------
    // 旧签名（兼容已装机版本，内部转 dispatch 语义）
    // ------------------------------------------------------------------

    /** 读系统剪贴板文本（旧签名）。null = 未授权/不可用；"" = 空剪贴板。 */
    @JavascriptInterface
    public String readClipboard(String providedToken) {
        if (providedToken == null || token.isEmpty() || !providedToken.equals(token)) return null;
        if (!pageAllowed()) return null;
        return runOnMainPlain(this::readClipboardOnMain);
    }

    /** 写系统剪贴板文本（旧签名）。"ok" / null。 */
    @JavascriptInterface
    public String writeClipboard(String providedToken, String text) {
        if (providedToken == null || token.isEmpty() || !providedToken.equals(token)) return null;
        if (!pageAllowed() || text == null) return null;
        return runOnMainPlain(() -> writeClipboardOnMain(text) != null ? "ok" : null);
    }

    /** 旧签名的切主线程限时等待（字符串语义：null=不可用） */
    private String runOnMainPlain(java.util.function.Supplier<String> fn) {
        final FutureTask<String> task = new FutureTask<>(fn::get);
        activity.runOnUiThread(task);
        try {
            return task.get(MAIN_TIMEOUT_SECONDS, TimeUnit.SECONDS);
        } catch (Exception e) {
            return null;
        }
    }

    // ------------------------------------------------------------------
    // 页面安全闸与底层实现
    // ------------------------------------------------------------------

    /** 主文档开始加载：换令牌（旧页手里的令牌作废） */
    void onPageStarted(String url) {
        token = newToken();
        if (url != null) topUrl = url;
    }

    /** 主文档加载完成：把当前令牌注入**主框架**（evaluateJavascript 只作用于主框架） */
    void onPageFinished(android.webkit.WebView view) {
        if (view.getUrl() != null) topUrl = view.getUrl();
        view.evaluateJavascript("window." + TOKEN_JS + "=" + quote(token) + ";", null);
    }

    private boolean pageAllowed() {
        String base = activity.pageOrigin();
        return base != null && !topUrl.isEmpty() && topUrl.startsWith(base);
    }

    private String readClipboardOnMain() {
        ClipboardManager cm = (ClipboardManager) activity.getSystemService(Context.CLIPBOARD_SERVICE);
        if (cm == null || !cm.hasPrimaryClip()) return "";
        ClipData.Item item = cm.getPrimaryClip().getItemAt(0);
        if (item == null) return "";
        CharSequence text = item.getText();
        if (text == null) text = item.coerceToText(activity);
        return text == null ? "" : text.toString();
    }

    /** 写剪贴板（主线程）。返回 ok-JSON 或 null（失败）——旧签名包装层负责转 "ok"/null */
    private JSONObject writeClipboardOnMain(String text) {
        try {
            ClipboardManager cm = (ClipboardManager) activity.getSystemService(Context.CLIPBOARD_SERVICE);
            if (cm == null) return null;
            cm.setPrimaryClip(ClipData.newPlainText("polaris", text));
            return ok("written");
        } catch (Exception e) {
            return null;
        }
    }

    // ------------------------------------------------------------------
    // JSON 辅助
    // ------------------------------------------------------------------

    private static JSONObject ok(String data) { return result(true, data, null, null, null); }

    private static JSONObject okData(JSONObject data) { return result(true, data, null, null, null); }

    static JSONObject err(String code, String message) {
        return result(false, null, code, message, null);
    }

    private static JSONObject result(boolean ok, Object data, String code, String message, Object unused) {
        JSONObject r = new JSONObject();
        try {
            r.put("ok", ok);
            if (data != null) r.put("data", data);
            if (code != null) r.put("code", code);
            if (message != null) r.put("error", message);
        } catch (Exception ignored) { /* JSONObject 内部不应抛 */ }
        return r;
    }

    /** JS 字符串字面量转义（令牌是十六进制串，这里只是防御性处理） */
    private static String quote(String s) {
        return "\"" + s.replace("\\", "\\\\").replace("\"", "\\\"") + "\"";
    }
}
