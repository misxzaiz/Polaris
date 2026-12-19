package phone.polaris.app;

import android.Manifest;
import android.app.Activity;
import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.database.Cursor;
import android.hardware.Sensor;
import android.hardware.SensorEvent;
import android.hardware.SensorEventListener;
import android.hardware.SensorManager;
import android.hardware.camera2.CameraCharacteristics;
import android.hardware.camera2.CameraManager;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.media.projection.MediaProjectionConfig;
import android.media.projection.MediaProjectionManager;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.Uri;
import android.nfc.NfcAdapter;
import android.os.BatteryManager;
import android.os.Build;
import android.os.PowerManager;
import android.os.VibrationAttributes;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.os.VibratorManager;
import android.provider.AlarmClock;
import android.provider.CalendarContract;
import android.provider.DocumentsContract;
import android.provider.Settings;
import android.util.Base64;
import android.view.WindowManager;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.TimeUnit;

/**
 * 手机原生操控总汇（v3.0）：
 * - 修复 Android 13+ 静音吞震动（VibrationAttributes + 波形节奏）；
 * - 后台保活、手电筒/SOS、音量/亮度、电池/网络、闹钟/倒计时/日历/离线提醒、分享/拉起App/拨号/短信；
 * - 传感器（加速度/陀螺仪/指南针/水平仪/光线/气压/步数）与实时分贝/基频音高采样；
 * - SAF 授权文件夹读写、无障碍 Phone Use、通知栏监听、全局悬浮球、NFC 标签读取。
 */
final class PhoneControlActions {
    static final List<String> ACTIONS = Arrays.asList(
            "bg.keepalive", "bg.battery_opt_status", "bg.battery_opt_open",
            "torch", "volume.get", "volume.set", "brightness.get", "brightness.set",
            "battery.info", "network.info", "alarm.set", "timer.set", "calendar.add",
            "reminder.add", "reminder.list", "reminder.cancel",
            "share.content", "app.launch", "dial", "sms.draft",
            "sensors.read", "audio.level",
            "saf.pick", "saf.list", "saf.read", "saf.write", "saf.delete",
            "a11y.status", "a11y.open_settings", "a11y.tree", "a11y.screenshot",
            "a11y.click_text", "a11y.click_ref", "a11y.input_ref", "a11y.scroll_ref", "a11y.batch",
            "a11y.watch_target", "a11y.tap", "a11y.swipe", "a11y.input", "a11y.global",
            "vd.status", "vd.request_permission", "vd.create", "vd.destroy", "vd.launch",
            "vd.tap", "vd.swipe", "vd.input", "vd.key", "vd.screenshot", "vd.tree",
            "local_adb.status", "local_adb.guide", "local_adb.pair", "local_adb.connect",
            "local_adb.stop", "local_adb.grant_a11y", "local_adb.diagnose",
            "notif.status", "notif.open_settings", "notif.list", "notif.clear",
            "overlay.status", "overlay.toggle", "overlay.update", "overlay.open_settings", "pet.overlay.sync",
            "nfc.status", "nfc.last",
            "screen.record.status", "screen.record.start", "screen.record.pause",
            "screen.record.resume", "screen.record.stop", "screen.record.mark",
            "screen.record.list", "screen.record.delete", "screen.record.share",
            "screen.record.save_gallery", "screen.record.trim",
            "showcase.config", "showcase.demo"
    );

    private static final String PREF = "polaris_phone_ctrl";
    private static final String KEY_REMINDERS = "reminders_v1";
    private static final String KEY_SAF_URI = "saf_tree_uri";

    static volatile JSONObject lastNfcTag = null;

    private final Activity activity;
    private final Context context;
    private final NativeActions.Host host;
    private final ExecutorService io;
    private final ExecutorService a11yExec;
    private final VirtualDisplayRunner vdRunner;
    private volatile boolean torchOn = false;
    private volatile boolean sosRunning = false;

    PhoneControlActions(Activity activity, NativeActions.Host host, ExecutorService io, ExecutorService a11yExec) {
        this.activity = activity;
        this.context = activity.getApplicationContext();
        this.host = host;
        this.io = io;
        this.a11yExec = a11yExec;
        this.vdRunner = new VirtualDisplayRunner(this.context);
    }

    void destroy() {
        vdRunner.destroy();
        LocalAdbEngine.getInstance(context).stopDiscovery();
    }

    /** 彻底修复后的震动：主线程执行 + Android 13+ VibrationAttributes(USAGE_ALARM) + 支持单次与波形节奏数组 */
    void vibrate(JSONObject args, NativeActions.Callback cb) {
        host.onMain(() -> {
            try {
                Vibrator v;
                if (Build.VERSION.SDK_INT >= 31) {
                    VibratorManager vm = (VibratorManager) context.getSystemService(Context.VIBRATOR_MANAGER_SERVICE);
                    v = vm == null ? null : vm.getDefaultVibrator();
                } else {
                    v = (Vibrator) context.getSystemService(Context.VIBRATOR_SERVICE);
                }
                if (v == null || !v.hasVibrator()) {
                    cb.fail(NativeActions.UNAVAILABLE, "这台设备没有震动马达");
                    return;
                }
                JSONArray patArr = args.optJSONArray("pattern");
                VibrationEffect effect;
                if (patArr != null && patArr.length() >= 2) {
                    int len = Math.min(20, patArr.length());
                    long[] timings = new long[len];
                    for (int i = 0; i < len; i++) {
                        timings[i] = Math.max(0, Math.min(2000, patArr.optLong(i, 100)));
                    }
                    effect = VibrationEffect.createWaveform(timings, -1);
                } else {
                    int ms = Math.max(30, Math.min(2500, args.optInt("ms", 200)));
                    int amp = args.optInt("amplitude", VibrationEffect.DEFAULT_AMPLITUDE);
                    if (amp != VibrationEffect.DEFAULT_AMPLITUDE) amp = Math.max(1, Math.min(255, amp));
                    effect = VibrationEffect.createOneShot(ms, amp);
                }
                if (Build.VERSION.SDK_INT >= 33) {
                    VibrationAttributes attrs = new VibrationAttributes.Builder()
                            .setUsage(VibrationAttributes.USAGE_ALARM)
                            .build();
                    v.vibrate(effect, attrs);
                } else {
                    v.vibrate(effect);
                }
                cb.ok(new JSONObject().put("ok", true));
            } catch (Exception e) {
                cb.fail(NativeActions.FAILED, "震动调用失败：" + e.getMessage());
            }
        });
    }

    boolean handle(String action, JSONObject args, NativeActions.Callback cb) {
        switch (action) {
            case "bg.keepalive": host.onMain(() -> bgKeepAlive(args, cb)); return true;
            case "bg.battery_opt_status": bgBatteryOptStatus(cb); return true;
            case "bg.battery_opt_open": host.onMain(() -> bgBatteryOptOpen(cb)); return true;
            case "torch": io.execute(() -> torch(args, cb)); return true;
            case "volume.get": volumeGet(cb); return true;
            case "volume.set": volumeSet(args, cb); return true;
            case "brightness.get": host.onMain(() -> brightnessGet(cb)); return true;
            case "brightness.set": host.onMain(() -> brightnessSet(args, cb)); return true;
            case "battery.info": batteryInfo(cb); return true;
            case "network.info": networkInfo(cb); return true;
            case "alarm.set": host.onMain(() -> alarmSet(args, cb)); return true;
            case "timer.set": host.onMain(() -> timerSet(args, cb)); return true;
            case "calendar.add": host.onMain(() -> calendarAdd(args, cb)); return true;
            case "reminder.add": reminderAdd(args, cb); return true;
            case "reminder.list": reminderList(cb); return true;
            case "reminder.cancel": reminderCancel(args, cb); return true;
            case "share.content": host.onMain(() -> shareContent(args, cb)); return true;
            case "app.launch": a11yExec.execute(() -> appLaunch(args, cb)); return true;
            case "dial": host.onMain(() -> dial(args, cb)); return true;
            case "sms.draft": host.onMain(() -> smsDraft(args, cb)); return true;
            case "sensors.read": io.execute(() -> sensorsRead(cb)); return true;
            case "audio.level": audioLevel(cb); return true;
            case "saf.pick": host.onMain(() -> safPick(cb)); return true;
            case "saf.list": io.execute(() -> safList(cb)); return true;
            case "saf.read": io.execute(() -> safRead(args, cb)); return true;
            case "saf.write": io.execute(() -> safWrite(args, cb)); return true;
            case "saf.delete": io.execute(() -> safDelete(args, cb)); return true;
            case "a11y.status": a11yStatus(cb); return true;
            case "a11y.open_settings": host.onMain(() -> openSettings(Settings.ACTION_ACCESSIBILITY_SETTINGS, cb)); return true;
            case "a11y.tree": a11yExec.execute(() -> a11yTree(cb)); return true;
            case "a11y.screenshot": a11yExec.execute(() -> a11yScreenshot(args, cb)); return true;
            case "a11y.click_text": a11yExec.execute(() -> a11yClickText(args, cb)); return true;
            case "a11y.click_ref": a11yExec.execute(() -> a11yClickRef(args, cb)); return true;
            case "a11y.input_ref": a11yExec.execute(() -> a11yInputRef(args, cb)); return true;
            case "a11y.scroll_ref": a11yExec.execute(() -> a11yScrollRef(args, cb)); return true;
            case "a11y.batch": a11yExec.execute(() -> a11yBatch(args, cb)); return true;
            case "a11y.watch_target": a11yWatchTarget(args, cb); return true;
            case "a11y.tap": a11yExec.execute(() -> a11yTap(args, cb)); return true;
            case "a11y.swipe": a11yExec.execute(() -> a11ySwipe(args, cb)); return true;
            case "a11y.input": a11yExec.execute(() -> a11yInput(args, cb)); return true;
            case "a11y.global": a11yExec.execute(() -> a11yGlobal(args, cb)); return true;
            case "vd.status": io.execute(() -> vdStatus(cb)); return true;
            case "vd.request_permission": io.execute(() -> vdRequestPermission(cb)); return true;
            case "vd.create": a11yExec.execute(() -> vdCreate(args, cb)); return true;
            case "vd.destroy": a11yExec.execute(() -> vdDestroy(cb)); return true;
            case "vd.launch": a11yExec.execute(() -> vdLaunch(args, cb)); return true;
            case "vd.tap": a11yExec.execute(() -> vdTap(args, cb)); return true;
            case "vd.swipe": a11yExec.execute(() -> vdSwipe(args, cb)); return true;
            case "vd.input": a11yExec.execute(() -> vdInput(args, cb)); return true;
            case "vd.key": a11yExec.execute(() -> vdKey(args, cb)); return true;
            case "vd.screenshot": a11yExec.execute(() -> vdScreenshot(args, cb)); return true;
            case "vd.tree": a11yExec.execute(() -> vdTree(cb)); return true;
            case "local_adb.status": io.execute(() -> localAdbStatus(cb)); return true;
            case "local_adb.guide": host.onMain(() -> localAdbGuide(cb)); return true;
            case "local_adb.pair": io.execute(() -> localAdbPair(args, cb)); return true;
            case "local_adb.connect": io.execute(() -> localAdbConnect(args, cb)); return true;
            case "local_adb.stop": io.execute(() -> localAdbStop(cb)); return true;
            case "local_adb.grant_a11y": io.execute(() -> localAdbGrantA11y(cb)); return true;
            case "local_adb.diagnose": io.execute(() -> localAdbDiagnose(cb)); return true;
            case "notif.status": notifStatus(cb); return true;
            case "notif.open_settings": host.onMain(() -> openSettings(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS, cb)); return true;
            case "notif.list": notifList(args, cb); return true;
            case "notif.clear": PolarisNotificationListener.clearBuffer(); ok(cb, new JSONObject()); return true;
            case "overlay.status": overlayStatus(cb); return true;
            case "overlay.toggle": host.onMain(() -> overlayToggle(args, cb)); return true;
            case "overlay.update": host.onMain(() -> overlayUpdate(args, cb)); return true;
            case "overlay.open_settings": host.onMain(() -> overlayOpenSettings(cb)); return true;
            case "pet.overlay.sync": host.onMain(() -> {
                PolarisOverlayService.updatePetAvatar(context, args);
                ok(cb, safeObj("ok", true));
            }); return true;
            case "nfc.status": nfcStatus(cb); return true;
            case "nfc.last": nfcLast(cb); return true;
            case "screen.record.status": screenRecordStatus(cb); return true;
            case "screen.record.start": host.onMain(() -> screenRecordStart(args, cb)); return true;
            case "screen.record.pause": screenRecordPause(cb); return true;
            case "screen.record.resume": screenRecordResume(cb); return true;
            case "screen.record.stop": screenRecordStop(cb); return true;
            case "screen.record.mark": screenRecordMark(args, cb); return true;
            case "screen.record.list": io.execute(() -> screenRecordList(cb)); return true;
            case "screen.record.delete": io.execute(() -> screenRecordDelete(args, cb)); return true;
            case "screen.record.share": host.onMain(() -> screenRecordShare(args, cb)); return true;
            case "screen.record.save_gallery": io.execute(() -> screenRecordSaveGallery(args, cb)); return true;
            case "screen.record.trim": io.execute(() -> screenRecordTrim(args, cb)); return true;
            case "showcase.config": showcaseConfig(args, cb); return true;
            case "showcase.demo": showcaseDemo(args, cb); return true;
            default: return false;
        }
    }

    // ---------- 1. 后台继续运行保活 ----------

    private void bgKeepAlive(JSONObject args, NativeActions.Callback cb) {
        try {
            if (args.has("on")) {
                boolean on = args.optBoolean("on", false);
                if (on) {
                    PolarisKeepAliveService.start(
                            context,
                            args.optString("title", ""),
                            args.optString("text", ""),
                            args.optString("state", "running"),
                            args.optString("mode", "task"));
                } else {
                    PolarisKeepAliveService.stop(context);
                }
            }
            cb.ok(new JSONObject().put("running", PolarisKeepAliveService.isRunning()));
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, e.getMessage());
        }
    }

    private void bgBatteryOptStatus(NativeActions.Callback cb) {
        try {
            PowerManager pm = (PowerManager) context.getSystemService(Context.POWER_SERVICE);
            boolean ignoring = pm != null && pm.isIgnoringBatteryOptimizations(context.getPackageName());
            cb.ok(new JSONObject().put("ignoring", ignoring));
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, e.getMessage());
        }
    }

    private void bgBatteryOptOpen(NativeActions.Callback cb) {
        try {
            Intent i = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:" + context.getPackageName()));
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            context.startActivity(i);
            cb.ok(new JSONObject().put("opened", true));
        } catch (Exception e) {
            try {
                Intent fallback = new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS);
                fallback.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                context.startActivity(fallback);
                cb.ok(new JSONObject().put("opened", true));
            } catch (Exception e2) {
                cb.fail(NativeActions.FAILED, e2.getMessage());
            }
        }
    }

    // ---------- 2. 手电筒 / 音量 / 亮度 / 电池 / 网络 ----------

    private String findFlashCamera(CameraManager cm) throws Exception {
        for (String id : cm.getCameraIdList()) {
            CameraCharacteristics cc = cm.getCameraCharacteristics(id);
            Boolean flash = cc.get(CameraCharacteristics.FLASH_INFO_AVAILABLE);
            Integer facing = cc.get(CameraCharacteristics.LENS_FACING);
            if (Boolean.TRUE.equals(flash) && (facing == null || facing == CameraCharacteristics.LENS_FACING_BACK)) {
                return id;
            }
        }
        return null;
    }

    private void torch(JSONObject args, NativeActions.Callback cb) {
        try {
            CameraManager cm = (CameraManager) context.getSystemService(Context.CAMERA_SERVICE);
            if (cm == null) { cb.fail(NativeActions.UNAVAILABLE, "设备不支持手电筒"); return; }
            String camId = findFlashCamera(cm);
            if (camId == null) { cb.fail(NativeActions.UNAVAILABLE, "未检测到后置闪光灯"); return; }

            String mode = args.optString("mode", "");
            if ("sos".equals(mode) || "blink".equals(mode)) {
                sosRunning = true;
                int[] seq = "sos".equals(mode)
                        ? new int[]{180, 150, 180, 150, 180, 350, 480, 150, 480, 150, 480, 350, 180, 150, 180, 150, 180}
                        : new int[]{160, 160, 160, 160, 160};
                cb.ok(new JSONObject().put("on", true).put("mode", mode));
                for (int i = 0; i < seq.length && sosRunning; i++) {
                    boolean lit = (i % 2 == 0);
                    cm.setTorchMode(camId, lit);
                    torchOn = lit;
                    Thread.sleep(seq[i]);
                }
                cm.setTorchMode(camId, false);
                torchOn = false;
                sosRunning = false;
                return;
            }
            sosRunning = false;
            boolean next = args.has("on") ? args.optBoolean("on", false) : !torchOn;
            cm.setTorchMode(camId, next);
            torchOn = next;
            cb.ok(new JSONObject().put("on", torchOn));
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, "手电筒控制失败：" + e.getMessage());
        }
    }

    private int streamTypeOf(String name) {
        switch (name == null ? "music" : name.toLowerCase(Locale.ROOT)) {
            case "ring": return AudioManager.STREAM_RING;
            case "alarm": return AudioManager.STREAM_ALARM;
            case "notification": return AudioManager.STREAM_NOTIFICATION;
            case "call": return AudioManager.STREAM_VOICE_CALL;
            default: return AudioManager.STREAM_MUSIC;
        }
    }

    private void volumeGet(NativeActions.Callback cb) {
        try {
            AudioManager am = (AudioManager) context.getSystemService(Context.AUDIO_SERVICE);
            if (am == null) { cb.fail(NativeActions.UNAVAILABLE, "音频服务不可用"); return; }
            JSONObject out = new JSONObject();
            String[] names = {"music", "ring", "alarm", "notification"};
            for (String n : names) {
                int st = streamTypeOf(n);
                int cur = am.getStreamVolume(st);
                int max = Math.max(1, am.getStreamMaxVolume(st));
                out.put(n, Math.round((cur * 100f) / max));
            }
            int rm = am.getRingerMode();
            out.put("ringerMode", rm == AudioManager.RINGER_MODE_SILENT ? "silent" : rm == AudioManager.RINGER_MODE_VIBRATE ? "vibrate" : "normal");
            cb.ok(out);
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, e.getMessage());
        }
    }

    private void volumeSet(JSONObject args, NativeActions.Callback cb) {
        try {
            AudioManager am = (AudioManager) context.getSystemService(Context.AUDIO_SERVICE);
            if (am == null) { cb.fail(NativeActions.UNAVAILABLE, "音频服务不可用"); return; }
            String stream = args.optString("stream", "music");
            int st = streamTypeOf(stream);
            int max = Math.max(1, am.getStreamMaxVolume(st));
            int pct = Math.max(0, Math.min(100, args.optInt("percent", 50)));
            int target = Math.round((pct / 100f) * max);
            am.setStreamVolume(st, target, args.optBoolean("showUi", false) ? AudioManager.FLAG_SHOW_UI : 0);
            cb.ok(new JSONObject().put("stream", stream).put("percent", Math.round((am.getStreamVolume(st) * 100f) / max)));
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, "调节音量失败：" + e.getMessage());
        }
    }

    private void brightnessGet(NativeActions.Callback cb) {
        try {
            float cur = activity.getWindow().getAttributes().screenBrightness;
            int sys = Settings.System.getInt(context.getContentResolver(), Settings.System.SCREEN_BRIGHTNESS, 128);
            int pct = cur >= 0 ? Math.round(cur * 100f) : Math.round((sys * 100f) / 255f);
            cb.ok(new JSONObject().put("percent", pct).put("auto", cur < 0));
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, e.getMessage());
        }
    }

    private void brightnessSet(JSONObject args, NativeActions.Callback cb) {
        try {
            WindowManager.LayoutParams lp = activity.getWindow().getAttributes();
            if (args.optBoolean("auto", false)) {
                lp.screenBrightness = WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE;
            } else {
                int pct = Math.max(5, Math.min(100, args.optInt("percent", 60)));
                lp.screenBrightness = pct / 100f;
            }
            activity.getWindow().setAttributes(lp);
            brightnessGet(cb);
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, e.getMessage());
        }
    }

    private void batteryInfo(NativeActions.Callback cb) {
        try {
            Intent st = context.registerReceiver(null, new IntentFilter(Intent.ACTION_BATTERY_CHANGED));
            JSONObject o = new JSONObject();
            if (st != null) {
                int level = st.getIntExtra(BatteryManager.EXTRA_LEVEL, -1);
                int scale = Math.max(1, st.getIntExtra(BatteryManager.EXTRA_SCALE, 100));
                int status = st.getIntExtra(BatteryManager.EXTRA_STATUS, -1);
                int plugged = st.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0);
                int temp = st.getIntExtra(BatteryManager.EXTRA_TEMPERATURE, 0);
                int voltage = st.getIntExtra(BatteryManager.EXTRA_VOLTAGE, 0);
                o.put("percent", level >= 0 ? Math.round((level * 100f) / scale) : -1);
                o.put("charging", status == BatteryManager.BATTERY_STATUS_CHARGING || status == BatteryManager.BATTERY_STATUS_FULL);
                o.put("full", status == BatteryManager.BATTERY_STATUS_FULL);
                o.put("plugged", plugged == BatteryManager.BATTERY_PLUGGED_AC ? "ac" : plugged == BatteryManager.BATTERY_PLUGGED_USB ? "usb" : plugged == BatteryManager.BATTERY_PLUGGED_WIRELESS ? "wireless" : "none");
                o.put("tempC", Math.round(temp) / 10.0);
                o.put("voltageMv", voltage);
            }
            cb.ok(o);
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, e.getMessage());
        }
    }

    private void networkInfo(NativeActions.Callback cb) {
        try {
            ConnectivityManager cm = (ConnectivityManager) context.getSystemService(Context.CONNECTIVITY_SERVICE);
            JSONObject o = new JSONObject();
            String type = "none";
            boolean online = false;
            if (cm != null) {
                Network net = cm.getActiveNetwork();
                NetworkCapabilities nc = net == null ? null : cm.getNetworkCapabilities(net);
                if (nc != null) {
                    online = nc.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET);
                    if (nc.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) type = "wifi";
                    else if (nc.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)) type = "cellular";
                    else if (nc.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)) type = "ethernet";
                    else type = "other";
                    o.put("downKbps", nc.getLinkDownstreamBandwidthKbps());
                }
            }
            o.put("online", online);
            o.put("type", type);
            cb.ok(o);
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, e.getMessage());
        }
    }

    // ---------- 3. 闹钟 / 倒计时 / 日历 / 离线提醒 ----------

    private void alarmSet(JSONObject args, NativeActions.Callback cb) {
        try {
            int hour = Math.max(0, Math.min(23, args.optInt("hour", 8)));
            int minute = Math.max(0, Math.min(59, args.optInt("minute", 0)));
            String label = args.optString("label", "Polaris 闹钟");
            Intent i = new Intent(AlarmClock.ACTION_SET_ALARM)
                    .putExtra(AlarmClock.EXTRA_HOUR, hour)
                    .putExtra(AlarmClock.EXTRA_MINUTES, minute)
                    .putExtra(AlarmClock.EXTRA_MESSAGE, label)
                    .putExtra(AlarmClock.EXTRA_SKIP_UI, args.optBoolean("skipUi", false));
            activity.startActivity(i);
            cb.ok(new JSONObject().put("hour", hour).put("minute", minute).put("label", label));
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, "设置闹钟失败：" + e.getMessage());
        }
    }

    private void timerSet(JSONObject args, NativeActions.Callback cb) {
        try {
            int sec = Math.max(1, Math.min(86400, args.optInt("seconds", 60)));
            String label = args.optString("label", "Polaris 倒计时");
            Intent i = new Intent(AlarmClock.ACTION_SET_TIMER)
                    .putExtra(AlarmClock.EXTRA_LENGTH, sec)
                    .putExtra(AlarmClock.EXTRA_MESSAGE, label)
                    .putExtra(AlarmClock.EXTRA_SKIP_UI, args.optBoolean("skipUi", false));
            activity.startActivity(i);
            cb.ok(new JSONObject().put("seconds", sec).put("label", label));
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, "设置倒计时失败：" + e.getMessage());
        }
    }

    private void calendarAdd(JSONObject args, NativeActions.Callback cb) {
        try {
            String title = args.optString("title", "Polaris 日程");
            long startMs = args.optLong("startMs", System.currentTimeMillis() + 3600_000L);
            long endMs = args.optLong("endMs", startMs + 3600_000L);
            Intent i = new Intent(Intent.ACTION_INSERT)
                    .setData(CalendarContract.Events.CONTENT_URI)
                    .putExtra(CalendarContract.Events.TITLE, title)
                    .putExtra(CalendarContract.Events.DESCRIPTION, args.optString("description", ""))
                    .putExtra(CalendarContract.Events.EVENT_LOCATION, args.optString("location", ""))
                    .putExtra(CalendarContract.EXTRA_EVENT_BEGIN_TIME, startMs)
                    .putExtra(CalendarContract.EXTRA_EVENT_END_TIME, endMs);
            activity.startActivity(i);
            cb.ok(new JSONObject().put("title", title).put("startMs", startMs));
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, "打开日历失败：" + e.getMessage());
        }
    }

    private JSONArray loadReminders() {
        try {
            SharedPreferences sp = context.getSharedPreferences(PREF, Context.MODE_PRIVATE);
            return new JSONArray(sp.getString(KEY_REMINDERS, "[]"));
        } catch (Exception e) {
            return new JSONArray();
        }
    }

    private void saveReminders(JSONArray arr) {
        context.getSharedPreferences(PREF, Context.MODE_PRIVATE).edit().putString(KEY_REMINDERS, arr.toString()).apply();
    }

    private void reminderAdd(JSONObject args, NativeActions.Callback cb) {
        try {
            String title = args.optString("title", "Polaris 提醒");
            String text = args.optString("text", "");
            long triggerAt = args.optLong("at", 0);
            if (triggerAt <= System.currentTimeMillis()) {
                int delaySec = Math.max(5, args.optInt("delaySeconds", 60));
                triggerAt = System.currentTimeMillis() + delaySec * 1000L;
            }
            int id = (int) ((System.currentTimeMillis() / 100) & 0x7fffffff);
            Intent intent = new Intent(context, ReminderReceiver.class)
                    .putExtra(ReminderReceiver.EXTRA_ID, id)
                    .putExtra(ReminderReceiver.EXTRA_TITLE, title)
                    .putExtra(ReminderReceiver.EXTRA_TEXT, text);
            PendingIntent pi = PendingIntent.getBroadcast(context, id, intent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            AlarmManager am = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
            if (am == null) { cb.fail(NativeActions.UNAVAILABLE, "闹钟服务不可用"); return; }
            am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAt, pi);

            JSONObject item = new JSONObject().put("id", id).put("title", title).put("text", text).put("at", triggerAt);
            JSONArray all = loadReminders();
            JSONArray next = new JSONArray();
            long now = System.currentTimeMillis();
            for (int i = 0; i < all.length(); i++) {
                JSONObject r = all.optJSONObject(i);
                if (r != null && r.optLong("at") > now - 300_000L) next.put(r);
            }
            next.put(item);
            saveReminders(next);
            cb.ok(item);
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, "设置定时提醒失败：" + e.getMessage());
        }
    }

    private void reminderList(NativeActions.Callback cb) {
        try {
            JSONArray all = loadReminders();
            JSONArray live = new JSONArray();
            long now = System.currentTimeMillis();
            for (int i = 0; i < all.length(); i++) {
                JSONObject r = all.optJSONObject(i);
                if (r != null && r.optLong("at") > now - 60_000L) live.put(r);
            }
            saveReminders(live);
            cb.ok(new JSONObject().put("items", live));
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, e.getMessage());
        }
    }

    private void reminderCancel(JSONObject args, NativeActions.Callback cb) {
        try {
            int id = args.optInt("id", -1);
            if (id < 0) { cb.fail(NativeActions.BAD_REQUEST, "缺少提醒 id"); return; }
            Intent intent = new Intent(context, ReminderReceiver.class);
            PendingIntent pi = PendingIntent.getBroadcast(context, id, intent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            AlarmManager am = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
            if (am != null) am.cancel(pi);
            JSONArray all = loadReminders();
            JSONArray next = new JSONArray();
            for (int i = 0; i < all.length(); i++) {
                JSONObject r = all.optJSONObject(i);
                if (r != null && r.optInt("id") != id) next.put(r);
            }
            saveReminders(next);
            cb.ok(new JSONObject().put("cancelled", id));
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, e.getMessage());
        }
    }

    // ---------- 4. 分享 / 拉起 App / 拨号 / 短信 ----------

    private void shareContent(JSONObject args, NativeActions.Callback cb) {
        try {
            String text = args.optString("text", "").trim();
            String title = args.optString("title", "分享内容");
            if (text.isEmpty()) { cb.fail(NativeActions.BAD_REQUEST, "缺少分享文本"); return; }
            Intent send = new Intent(Intent.ACTION_SEND)
                    .setType("text/plain")
                    .putExtra(Intent.EXTRA_SUBJECT, title)
                    .putExtra(Intent.EXTRA_TEXT, text);
            activity.startActivity(Intent.createChooser(send, title));
            cb.ok(new JSONObject().put("shared", true));
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, "拉起系统分享失败：" + e.getMessage());
        }
    }

    private void appLaunch(JSONObject args, NativeActions.Callback cb) {
        try {
            String q = args.optString("query", args.optString("package", "")).trim();
            if (q.isEmpty()) { cb.fail(NativeActions.BAD_REQUEST, "请提供应用名或包名"); return; }
            PackageManager pm = context.getPackageManager();
            Intent direct = pm.getLaunchIntentForPackage(q);
            String targetPkg = null;
            String targetName = null;
            Intent launch = null;
            if (direct != null) {
                launch = direct;
                targetPkg = q;
            } else {
                String ql = q.toLowerCase(Locale.ROOT);
                Intent mainIntent = new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER);
                List<ResolveInfo> apps = pm.queryIntentActivities(mainIntent, 0);
                for (ResolveInfo ri : apps) {
                    String label = String.valueOf(ri.loadLabel(pm));
                    String pkg = ri.activityInfo.packageName;
                    if (label.toLowerCase(Locale.ROOT).contains(ql) || pkg.toLowerCase(Locale.ROOT).contains(ql)) {
                        Intent found = pm.getLaunchIntentForPackage(pkg);
                        if (found != null) {
                            launch = found;
                            targetPkg = pkg;
                            targetName = label;
                            break;
                        }
                    }
                }
            }
            if (launch == null) {
                cb.fail(NativeActions.UNAVAILABLE, "手机上未找到匹配「" + q + "」的应用");
                return;
            }
            launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            PolarisAccessibilityService.setWatchTarget(true, targetPkg);
            context.startActivity(launch);
            JSONObject out = new JSONObject().put("package", targetPkg).put("launched", true);
            if (targetName != null) out.put("name", targetName);
            PolarisAccessibilityService svc = PolarisAccessibilityService.getInstance();
            if (svc != null && args.optBoolean("waitStable", true)) {
                svc.waitForStable(260, 950);
                String hint = svc.compactScreenHint();
                if (!hint.isEmpty()) out.put("screenHint", hint);
            }
            cb.ok(out);
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, "启动应用失败：" + e.getMessage());
        }
    }

    private void dial(JSONObject args, NativeActions.Callback cb) {
        try {
            String number = args.optString("number", "").replaceAll("[^0-9+*#]", "");
            if (number.isEmpty()) { cb.fail(NativeActions.BAD_REQUEST, "缺少电话号码"); return; }
            activity.startActivity(new Intent(Intent.ACTION_DIAL, Uri.parse("tel:" + Uri.encode(number))));
            cb.ok(new JSONObject().put("number", number));
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, e.getMessage());
        }
    }

    private void smsDraft(JSONObject args, NativeActions.Callback cb) {
        try {
            String number = args.optString("number", "").replaceAll("[^0-9+]", "");
            String body = args.optString("text", "");
            Intent i = new Intent(Intent.ACTION_SENDTO, Uri.parse("smsto:" + Uri.encode(number)));
            i.putExtra("sms_body", body);
            activity.startActivity(i);
            cb.ok(new JSONObject().put("number", number));
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, e.getMessage());
        }
    }

    // ---------- 5. 传感器采样 & 实时分贝/基频音高 ----------

    private void sensorsRead(NativeActions.Callback cb) {
        try {
            SensorManager sm = (SensorManager) context.getSystemService(Context.SENSOR_SERVICE);
            if (sm == null) { cb.fail(NativeActions.UNAVAILABLE, "传感器服务不可用"); return; }
            final float[][] accel = {null}, mag = {null}, gyro = {null};
            final Float[] lux = {null}, pressure = {null}, steps = {null};
            CountDownLatch got = new CountDownLatch(1);
            SensorEventListener listener = new SensorEventListener() {
                @Override
                public void onSensorChanged(SensorEvent e) {
                    int t = e.sensor.getType();
                    if (t == Sensor.TYPE_ACCELEROMETER) { accel[0] = e.values.clone(); if (mag[0] != null) got.countDown(); }
                    else if (t == Sensor.TYPE_MAGNETIC_FIELD) { mag[0] = e.values.clone(); if (accel[0] != null) got.countDown(); }
                    else if (t == Sensor.TYPE_GYROSCOPE) gyro[0] = e.values.clone();
                    else if (t == Sensor.TYPE_LIGHT) lux[0] = e.values[0];
                    else if (t == Sensor.TYPE_PRESSURE) pressure[0] = e.values[0];
                    else if (t == Sensor.TYPE_STEP_COUNTER) steps[0] = e.values[0];
                }
                @Override public void onAccuracyChanged(Sensor s, int a) {}
            };
            int[] types = {Sensor.TYPE_ACCELEROMETER, Sensor.TYPE_MAGNETIC_FIELD, Sensor.TYPE_GYROSCOPE, Sensor.TYPE_LIGHT, Sensor.TYPE_PRESSURE, Sensor.TYPE_STEP_COUNTER};
            for (int t : types) {
                Sensor s = sm.getDefaultSensor(t);
                if (s != null) sm.registerListener(listener, s, SensorManager.SENSOR_DELAY_UI);
            }
            got.await(450, TimeUnit.MILLISECONDS);
            sm.unregisterListener(listener);

            JSONObject out = new JSONObject();
            if (accel[0] != null) {
                out.put("ax", r2(accel[0][0])).put("ay", r2(accel[0][1])).put("az", r2(accel[0][2]));
                double pitch = Math.toDegrees(Math.atan2(accel[0][1], Math.sqrt(accel[0][0] * accel[0][0] + accel[0][2] * accel[0][2])));
                double roll = Math.toDegrees(Math.atan2(-accel[0][0], accel[0][2]));
                out.put("pitch", r2((float) pitch)).put("roll", r2((float) roll));
            }
            if (accel[0] != null && mag[0] != null) {
                float[] R = new float[9], I = new float[9], orient = new float[3];
                if (SensorManager.getRotationMatrix(R, I, accel[0], mag[0])) {
                    SensorManager.getOrientation(R, orient);
                    double az = (Math.toDegrees(orient[0]) + 360.0) % 360.0;
                    out.put("azimuth", r2((float) az));
                }
            }
            if (gyro[0] != null) out.put("gx", r2(gyro[0][0])).put("gy", r2(gyro[0][1])).put("gz", r2(gyro[0][2]));
            if (lux[0] != null) out.put("lux", r2(lux[0]));
            if (pressure[0] != null) out.put("hpa", r2(pressure[0]));
            if (steps[0] != null) out.put("steps", Math.round(steps[0]));
            cb.ok(out);
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, "读取传感器失败：" + e.getMessage());
        }
    }

    private static double r2(float v) { return Math.round(v * 100.0) / 100.0; }

    private void audioLevel(NativeActions.Callback cb) {
        if (!host.hasPermission(Manifest.permission.RECORD_AUDIO)) {
            host.onMain(() -> host.askPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, granted -> {
                if (granted) io.execute(() -> sampleAudio(cb));
                else cb.fail(NativeActions.PERMISSION, "需要麦克风权限才能测量环境分贝与音高");
            }));
            return;
        }
        io.execute(() -> sampleAudio(cb));
    }

    private void sampleAudio(NativeActions.Callback cb) {
        int rate = 16000;
        int minBuf = AudioRecord.getMinBufferSize(rate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
        int samples = Math.max(4096, minBuf);
        AudioRecord rec = null;
        try {
            rec = new AudioRecord(MediaRecorder.AudioSource.MIC, rate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, samples * 2);
            if (rec.getState() != AudioRecord.STATE_INITIALIZED) {
                cb.fail(NativeActions.UNAVAILABLE, "麦克风初始化失败");
                return;
            }
            short[] buf = new short[4096];
            rec.startRecording();
            int read = rec.read(buf, 0, buf.length);
            rec.stop();
            if (read <= 0) { cb.fail(NativeActions.FAILED, "未采集到声音"); return; }

            double sumSq = 0;
            int peak = 0;
            for (int i = 0; i < read; i++) {
                int v = buf[i];
                sumSq += (double) v * v;
                if (Math.abs(v) > peak) peak = Math.abs(v);
            }
            double rms = Math.sqrt(sumSq / read);
            double db = rms > 1 ? Math.max(0, Math.min(120, 20.0 * Math.log10(rms / 32768.0) + 96.0)) : 0;

            // 简易自相关基频估算（65Hz ~ 1050Hz，适合人声/乐器测音准）
            double hz = 0;
            if (rms > 180) {
                int minLag = rate / 1050;
                int maxLag = Math.min(read / 2, rate / 65);
                double bestCorr = 0;
                int bestLag = 0;
                for (int lag = minLag; lag <= maxLag; lag++) {
                    double corr = 0;
                    int limit = Math.min(read - lag, 1024);
                    for (int i = 0; i < limit; i++) corr += (double) buf[i] * buf[i + lag];
                    if (corr > bestCorr) { bestCorr = corr; bestLag = lag; }
                }
                if (bestLag > 0 && bestCorr > sumSq * 0.12) hz = (double) rate / bestLag;
            }
            cb.ok(new JSONObject()
                    .put("db", Math.round(db * 10.0) / 10.0)
                    .put("peak", Math.round((peak / 32768.0) * 100.0))
                    .put("hz", Math.round(hz * 10.0) / 10.0));
        } catch (SecurityException se) {
            cb.fail(NativeActions.PERMISSION, "没有麦克风权限");
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, "音频采样失败：" + e.getMessage());
        } finally {
            if (rec != null) { try { rec.release(); } catch (Exception ignored) {} }
        }
    }

    // ---------- 6. SAF 本机授权文件夹读写 ----------

    private Uri savedTreeUri() {
        String s = context.getSharedPreferences(PREF, Context.MODE_PRIVATE).getString(KEY_SAF_URI, "");
        return s.isEmpty() ? null : Uri.parse(s);
    }

    private void safPick(NativeActions.Callback cb) {
        Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE)
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
        host.startForResult(i, (code, data) -> {
            if (code != Activity.RESULT_OK || data == null || data.getData() == null) {
                cb.fail(NativeActions.CANCELLED, "已取消选择文件夹");
                return;
            }
            Uri uri = data.getData();
            try {
                context.getContentResolver().takePersistableUriPermission(
                        uri, Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
            } catch (Exception ignored) {
            }
            context.getSharedPreferences(PREF, Context.MODE_PRIVATE).edit().putString(KEY_SAF_URI, uri.toString()).apply();
            try {
                cb.ok(new JSONObject().put("uri", uri.toString()));
            } catch (Exception ignored) {}
        });
    }

    private void safList(NativeActions.Callback cb) {
        Uri tree = savedTreeUri();
        if (tree == null) { cb.fail(NativeActions.PERMISSION, "尚未授权本机文件夹，请先在「手机中枢 → 文件」里选择一个文件夹"); return; }
        try {
            String docId = DocumentsContract.getTreeDocumentId(tree);
            Uri childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(tree, docId);
            JSONArray files = new JSONArray();
            try (Cursor c = context.getContentResolver().query(childrenUri, new String[]{
                    DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                    DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                    DocumentsContract.Document.COLUMN_MIME_TYPE,
                    DocumentsContract.Document.COLUMN_SIZE,
                    DocumentsContract.Document.COLUMN_LAST_MODIFIED
            }, null, null, null)) {
                while (c != null && c.moveToNext() && files.length() < 120) {
                    JSONObject f = new JSONObject();
                    f.put("docId", c.getString(0));
                    f.put("name", c.getString(1));
                    f.put("mime", c.getString(2));
                    f.put("size", c.getLong(3));
                    f.put("mtime", c.getLong(4));
                    f.put("dir", DocumentsContract.Document.MIME_TYPE_DIR.equals(c.getString(2)));
                    files.put(f);
                }
            }
            cb.ok(new JSONObject().put("uri", tree.toString()).put("files", files));
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, "读取目录失败：" + e.getMessage());
        }
    }

    private Uri findDocByNameOrId(Uri tree, String nameOrId) {
        String rootId = DocumentsContract.getTreeDocumentId(tree);
        Uri childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(tree, rootId);
        try (Cursor c = context.getContentResolver().query(childrenUri, new String[]{
                DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                DocumentsContract.Document.COLUMN_DISPLAY_NAME
        }, null, null, null)) {
            while (c != null && c.moveToNext()) {
                if (nameOrId.equals(c.getString(0)) || nameOrId.equals(c.getString(1))) {
                    return DocumentsContract.buildDocumentUriUsingTree(tree, c.getString(0));
                }
            }
        }
        return null;
    }

    private void safRead(JSONObject args, NativeActions.Callback cb) {
        Uri tree = savedTreeUri();
        if (tree == null) { cb.fail(NativeActions.PERMISSION, "尚未授权本机文件夹"); return; }
        String name = args.optString("name", "").trim();
        if (name.isEmpty()) name = args.optString("docId", "").trim();
        if (name.isEmpty()) name = args.optString("path", "").trim();
        if (name.isEmpty()) { cb.fail(NativeActions.BAD_REQUEST, "缺少文件名"); return; }
        boolean asBinary = args.optBoolean("binary", false);
        int maxBytes = asBinary ? (8 * 1024 * 1024) : (256 * 1024);
        try {
            Uri target = findDocByNameOrId(tree, name);
            if (target == null) { cb.fail(NativeActions.UNAVAILABLE, "找不到文件：" + name); return; }
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            boolean truncated = false;
            try (InputStream in = context.getContentResolver().openInputStream(target)) {
                byte[] buf = new byte[8192];
                int n, total = 0;
                while (in != null && (n = in.read(buf)) > 0) {
                    int remaining = maxBytes - total;
                    if (remaining <= 0) {
                        truncated = true;
                        break;
                    }
                    int take = Math.min(n, remaining);
                    bos.write(buf, 0, take);
                    total += take;
                    if (take < n) {
                        truncated = true;
                        break;
                    }
                }
            }
            if (asBinary && truncated) {
                cb.fail(NativeActions.FAILED, "文件超过 8MB 二进制读取上限：" + name);
                return;
            }
            String mime = context.getContentResolver().getType(target);
            JSONObject out = new JSONObject()
                    .put("name", name)
                    .put("bytes", bos.size())
                    .put("truncated", truncated);
            if (mime != null && !mime.isEmpty()) out.put("mime", mime);
            if (asBinary) {
                out.put("base64", Base64.encodeToString(bos.toByteArray(), Base64.NO_WRAP));
            } else {
                out.put("text", bos.toString(StandardCharsets.UTF_8.name()));
            }
            cb.ok(out);
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, "读取文件失败：" + e.getMessage());
        }
    }

    private void safWrite(JSONObject args, NativeActions.Callback cb) {
        Uri tree = savedTreeUri();
        if (tree == null) { cb.fail(NativeActions.PERMISSION, "尚未授权本机文件夹"); return; }
        String name = args.optString("name", "").trim().replaceAll("[\\\\/:*?\"<>|]", "_");
        String text = args.isNull("text") ? "" : args.optString("text", "");
        String base64 = args.isNull("base64") ? "" : args.optString("base64", "").trim();
        String mime = args.optString("mime", base64.isEmpty() ? "text/plain" : "application/octet-stream");
        if (name.isEmpty()) { cb.fail(NativeActions.BAD_REQUEST, "缺少文件名"); return; }
        try {
            byte[] rawBytes = !base64.isEmpty()
                    ? Base64.decode(base64, Base64.DEFAULT)
                    : text.getBytes(StandardCharsets.UTF_8);
            if (rawBytes.length > 8 * 1024 * 1024) {
                cb.fail(NativeActions.FAILED, "写入文件超过 8MB 上限：" + name);
                return;
            }
            Uri target = findDocByNameOrId(tree, name);
            if (target == null) {
                Uri parent = DocumentsContract.buildDocumentUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree));
                target = DocumentsContract.createDocument(context.getContentResolver(), parent, mime, name);
            }
            if (target == null) { cb.fail(NativeActions.FAILED, "创建文件失败"); return; }
            try (OutputStream out = context.getContentResolver().openOutputStream(target, "wt")) {
                if (out != null) out.write(rawBytes);
            }
            cb.ok(new JSONObject().put("name", name).put("bytes", rawBytes.length));
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, "写入文件失败：" + e.getMessage());
        }
    }

    private void safDelete(JSONObject args, NativeActions.Callback cb) {
        Uri tree = savedTreeUri();
        if (tree == null) { cb.fail(NativeActions.PERMISSION, "尚未授权本机文件夹"); return; }
        String name = args.optString("name", args.optString("docId", "")).trim();
        if (name.isEmpty()) { cb.fail(NativeActions.BAD_REQUEST, "缺少文件名"); return; }
        try {
            Uri target = findDocByNameOrId(tree, name);
            if (target == null) { cb.fail(NativeActions.UNAVAILABLE, "找不到文件：" + name); return; }
            boolean ok = DocumentsContract.deleteDocument(context.getContentResolver(), target);
            cb.ok(new JSONObject().put("deleted", ok).put("name", name));
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, "删除失败：" + e.getMessage());
        }
    }

    // ---------- 7. 无障碍 Phone Use / 通知雷达 / 全局悬浮球 / NFC ----------

    private void openSettings(String action, NativeActions.Callback cb) {
        try {
            activity.startActivity(new Intent(action).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            cb.ok(new JSONObject().put("opened", true));
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, e.getMessage());
        }
    }

    private PolarisAccessibilityService requireA11y(NativeActions.Callback cb) {
        PolarisAccessibilityService svc = PolarisAccessibilityService.getInstance();
        if (svc == null) {
            cb.fail(NativeActions.PERMISSION, "尚未开启「Polaris 手机操控助手」无障碍服务，请先在系统无障碍设置里开启");
            return null;
        }
        return svc;
    }

    private void a11yStatus(NativeActions.Callback cb) {
        ok(cb, safeObj("enabled", PolarisAccessibilityService.isConnected(), "package", PolarisAccessibilityService.currentPackage()));
    }

    private void a11yTree(NativeActions.Callback cb) {
        PolarisAccessibilityService svc = requireA11y(cb);
        if (svc == null) return;
        try { cb.ok(svc.dumpTree()); } catch (Exception e) { cb.fail(NativeActions.FAILED, e.getMessage()); }
    }

    private void a11yScreenshot(JSONObject args, NativeActions.Callback cb) {
        PolarisAccessibilityService svc = requireA11y(cb);
        if (svc == null) return;
        try {
            int maxEdge = args.optInt("maxEdge", 720);
            int quality = args.optInt("quality", 68);
            cb.ok(svc.captureScreenshot(maxEdge, quality));
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, e.getMessage());
        }
    }

    private void finishA11yAction(PolarisAccessibilityService svc, JSONObject args, JSONObject out, NativeActions.Callback cb) {
        boolean waitStable = args.optBoolean("waitStable", true);
        if (waitStable) {
            svc.waitForStable(110, 620);
        }
        try {
            out.put("package", PolarisAccessibilityService.currentPackage());
            String hint = svc.compactScreenHint();
            if (!hint.isEmpty()) out.put("screenHint", hint);
        } catch (Exception ignored) {
        }
        cb.ok(out);
    }

    private void a11yClickText(JSONObject args, NativeActions.Callback cb) {
        PolarisAccessibilityService svc = requireA11y(cb);
        if (svc == null) return;
        String text = args.optString("text", "");
        boolean hit = svc.clickByText(text);
        finishA11yAction(svc, args, safeObj("clicked", hit, "text", text), cb);
    }

    private void a11yClickRef(JSONObject args, NativeActions.Callback cb) {
        PolarisAccessibilityService svc = requireA11y(cb);
        if (svc == null) return;
        int ref = args.optInt("ref", -1);
        if (ref <= 0) { cb.fail(NativeActions.BAD_REQUEST, "缺少有效的元素编号 ref"); return; }
        boolean hit = svc.clickByRef(ref);
        finishA11yAction(svc, args, safeObj("clicked", hit, "ref", ref), cb);
    }

    private void a11yInputRef(JSONObject args, NativeActions.Callback cb) {
        PolarisAccessibilityService svc = requireA11y(cb);
        if (svc == null) return;
        int ref = args.optInt("ref", -1);
        String text = args.optString("text", "");
        boolean hit = ref > 0 ? svc.inputByRef(ref, text) : svc.inputText(text);
        finishA11yAction(svc, args, safeObj("ok", hit, "ref", ref), cb);
    }

    private void a11yScrollRef(JSONObject args, NativeActions.Callback cb) {
        PolarisAccessibilityService svc = requireA11y(cb);
        if (svc == null) return;
        int ref = args.optInt("ref", -1);
        String dir = args.optString("direction", "down");
        boolean hit = svc.scrollByRef(ref, dir);
        finishA11yAction(svc, args, safeObj("scrolled", hit, "ref", ref, "direction", dir), cb);
    }

    private void a11yBatch(JSONObject args, NativeActions.Callback cb) {
        PolarisAccessibilityService svc = requireA11y(cb);
        if (svc == null) return;
        JSONArray steps = args.optJSONArray("steps");
        if (steps == null || steps.length() == 0) {
            cb.fail(NativeActions.BAD_REQUEST, "batch 缺少 steps 数组");
            return;
        }
        try {
            cb.ok(svc.executeBatch(steps));
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, "批量操作失败：" + e.getMessage());
        }
    }

    private void a11yWatchTarget(JSONObject args, NativeActions.Callback cb) {
        boolean enabled = args.optBoolean("enabled", false);
        String pkg = args.optString("package", "");
        PolarisAccessibilityService.setWatchTarget(enabled, pkg);
        ok(cb, safeObj("enabled", enabled, "package", pkg));
    }

    /** Phase 3 虚拟副屏（Shizuku + VirtualDisplay）全生命周期控制 */
    private void vdStatus(NativeActions.Callback cb) {
        try {
            cb.ok(vdRunner.status());
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, e.getMessage());
        }
    }

    private void vdRequestPermission(NativeActions.Callback cb) {
        try {
            cb.ok(vdRunner.requestPermission());
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, e.getMessage());
        }
    }

    private void vdCreate(JSONObject args, NativeActions.Callback cb) {
        try {
            cb.ok(vdRunner.create(args.optInt("width", 0), args.optInt("height", 0), args.optInt("dpi", 0)));
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, "创建虚拟副屏失败：" + e.getMessage());
        }
    }

    private void vdDestroy(NativeActions.Callback cb) {
        try {
            vdRunner.destroy();
            cb.ok(new JSONObject().put("destroyed", true));
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, e.getMessage());
        }
    }

    private void vdLaunch(JSONObject args, NativeActions.Callback cb) {
        try {
            cb.ok(vdRunner.launchApp(args.optString("query", args.optString("package", ""))));
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, e.getMessage());
        }
    }

    private void vdTap(JSONObject args, NativeActions.Callback cb) {
        try {
            cb.ok(vdRunner.tap((float) args.optDouble("x", 0), (float) args.optDouble("y", 0)));
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, e.getMessage());
        }
    }

    private void vdSwipe(JSONObject args, NativeActions.Callback cb) {
        try {
            cb.ok(vdRunner.swipe(
                    (float) args.optDouble("x1", 360), (float) args.optDouble("y1", 1100),
                    (float) args.optDouble("x2", 360), (float) args.optDouble("y2", 400),
                    args.optInt("ms", 300)));
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, e.getMessage());
        }
    }

    private void vdInput(JSONObject args, NativeActions.Callback cb) {
        try {
            cb.ok(vdRunner.inputText(args.optString("text", "")));
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, e.getMessage());
        }
    }

    private void vdKey(JSONObject args, NativeActions.Callback cb) {
        try {
            cb.ok(vdRunner.keyEvent(args.optString("key", "back")));
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, e.getMessage());
        }
    }

    private void vdScreenshot(JSONObject args, NativeActions.Callback cb) {
        try {
            cb.ok(vdRunner.captureScreenshot(args.optInt("maxEdge", 720), args.optInt("quality", 68)));
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, e.getMessage());
        }
    }

    private void vdTree(NativeActions.Callback cb) {
        try {
            cb.ok(vdRunner.dumpTree());
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, e.getMessage());
        }
    }

    /** Polaris 内置免 Shizuku 本地提权引擎动作 */
    private void localAdbStatus(NativeActions.Callback cb) {
        try {
            cb.ok(LocalAdbEngine.getInstance(context).status());
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, e.getMessage());
        }
    }

    private void localAdbGuide(NativeActions.Callback cb) {
        Runnable launchGuide = () -> {
            try {
                cb.ok(LocalAdbEngine.getInstance(context).startPairingGuide(activity));
            } catch (Exception e) {
                cb.fail(NativeActions.FAILED, e.getMessage());
            }
        };
        if (Build.VERSION.SDK_INT >= 33 && !host.hasPermission(Manifest.permission.POST_NOTIFICATIONS)) {
            host.askPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, granted -> launchGuide.run());
            return;
        }
        launchGuide.run();
    }

    private void localAdbPair(JSONObject args, NativeActions.Callback cb) {
        try {
            String code = args.optString("code", "").trim();
            int port = args.optInt("port", -1);
            cb.ok(LocalAdbEngine.getInstance(context).pairAndActivate(code, port));
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, e.getMessage());
        }
    }

    private void localAdbConnect(JSONObject args, NativeActions.Callback cb) {
        try {
            int port = args.optInt("port", -1);
            cb.ok(LocalAdbEngine.getInstance(context).connectAndStartDaemon(port));
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, e.getMessage());
        }
    }

    private void localAdbStop(NativeActions.Callback cb) {
        try {
            LocalAdbEngine.getInstance(context).stopDaemon();
            cb.ok(new JSONObject().put("stopped", true));
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, e.getMessage());
        }
    }

    private void localAdbGrantA11y(NativeActions.Callback cb) {
        try {
            cb.ok(LocalAdbEngine.getInstance(context).grantSelfAccessibility());
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, e.getMessage());
        }
    }

    private void localAdbDiagnose(NativeActions.Callback cb) {
        try {
            cb.ok(LocalAdbEngine.getInstance(context).diagnose());
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, e.getMessage());
        }
    }

    private void a11yTap(JSONObject args, NativeActions.Callback cb) {
        PolarisAccessibilityService svc = requireA11y(cb);
        if (svc == null) return;
        float x = (float) args.optDouble("x", 0), y = (float) args.optDouble("y", 0);
        finishA11yAction(svc, args, safeObj("tapped", svc.tap(x, y), "x", x, "y", y), cb);
    }

    private void a11ySwipe(JSONObject args, NativeActions.Callback cb) {
        PolarisAccessibilityService svc = requireA11y(cb);
        if (svc == null) return;
        boolean res = svc.swipe((float) args.optDouble("x1", 500), (float) args.optDouble("y1", 1200),
                (float) args.optDouble("x2", 500), (float) args.optDouble("y2", 400), args.optInt("ms", 320));
        finishA11yAction(svc, args, safeObj("swiped", res), cb);
    }

    private void a11yInput(JSONObject args, NativeActions.Callback cb) {
        PolarisAccessibilityService svc = requireA11y(cb);
        if (svc == null) return;
        finishA11yAction(svc, args, safeObj("ok", svc.inputText(args.optString("text", ""))), cb);
    }

    private void a11yGlobal(JSONObject args, NativeActions.Callback cb) {
        PolarisAccessibilityService svc = requireA11y(cb);
        if (svc == null) return;
        String key = args.optString("key", "back");
        finishA11yAction(svc, args, safeObj("ok", svc.performGlobal(key), "key", key), cb);
    }

    private void notifStatus(NativeActions.Callback cb) {
        ok(cb, safeObj("enabled", PolarisNotificationListener.isConnected(), "count", PolarisNotificationListener.snapshot().length()));
    }

    private void notifList(JSONObject args, NativeActions.Callback cb) {
        try {
            JSONArray all = PolarisNotificationListener.snapshot();
            int limit = Math.max(1, Math.min(60, args.optInt("limit", 30)));
            JSONArray out = new JSONArray();
            for (int i = 0; i < Math.min(limit, all.length()); i++) out.put(all.get(i));
            cb.ok(new JSONObject().put("enabled", PolarisNotificationListener.isConnected()).put("items", out));
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, e.getMessage());
        }
    }

    private void overlayStatus(NativeActions.Callback cb) {
        ok(cb, safeObj("permission", Settings.canDrawOverlays(context), "running", PolarisOverlayService.isRunning()));
    }

    private void overlayOpenSettings(NativeActions.Callback cb) {
        try {
            Intent i = new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:" + context.getPackageName()));
            activity.startActivity(i);
            cb.ok(new JSONObject().put("opened", true));
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, e.getMessage());
        }
    }

    private void overlayToggle(JSONObject args, NativeActions.Callback cb) {
        boolean want = args.has("on") ? args.optBoolean("on", false) : !PolarisOverlayService.isRunning();
        if (want) {
            if (!Settings.canDrawOverlays(context)) {
                cb.fail(NativeActions.PERMISSION, "请先授予「显示在其他应用上层」悬浮窗权限");
                return;
            }
            PolarisOverlayService.start(context);
        } else {
            PolarisOverlayService.stop(context);
        }
        overlayStatus(cb);
    }

    private void overlayUpdate(JSONObject args, NativeActions.Callback cb) {
        boolean shown = PolarisOverlayService.updateTask(context, args);
        ok(cb, safeObj("shown", shown, "permission", Settings.canDrawOverlays(context), "running", PolarisOverlayService.isRunning()));
    }

    private void nfcStatus(NativeActions.Callback cb) {
        NfcAdapter adapter = NfcAdapter.getDefaultAdapter(context);
        ok(cb, safeObj("supported", adapter != null, "enabled", adapter != null && adapter.isEnabled()));
    }

    private void nfcLast(NativeActions.Callback cb) {
        try {
            cb.ok(new JSONObject().put("tag", lastNfcTag != null ? lastNfcTag : JSONObject.NULL));
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, e.getMessage());
        }
    }

    // ---------- 10. 跨应用宣传录屏与演出视觉层 ----------

    private void screenRecordStatus(NativeActions.Callback cb) {
        ok(cb, PolarisScreenRecordService.snapshotJson());
    }

    private void screenRecordStart(JSONObject args, NativeActions.Callback cb) {
        if (PolarisScreenRecordService.isRecordingOrPaused()) {
            ok(cb, PolarisScreenRecordService.snapshotJson());
            return;
        }
        String audioMode = args.optString("audioMode", "none");
        Runnable requestProjection = () -> {
            MediaProjectionManager mpm = (MediaProjectionManager) context.getSystemService(Context.MEDIA_PROJECTION_SERVICE);
            if (mpm == null) {
                cb.fail(NativeActions.UNAVAILABLE, "这台设备不支持系统屏幕录制");
                return;
            }
            // Android 14+ 默认指向整个屏幕，防止误选单应用导致切到外部 App 黑屏
            Intent captureIntent = Build.VERSION.SDK_INT >= 34
                    ? mpm.createScreenCaptureIntent(MediaProjectionConfig.createConfigForDefaultDisplay())
                    : mpm.createScreenCaptureIntent();
            host.startForResult(captureIntent, (code, data) -> {
                if (code != Activity.RESULT_OK || data == null) {
                    cb.fail(NativeActions.CANCELLED, "已取消屏幕录制授权");
                    return;
                }
                try {
                    PolarisScreenRecordService.startRecording(context, code, data, args);
                    ok(cb, safeObj("starting", true, "status", args.optInt("countdownSec", 3) > 0 ? "countdown" : "recording"));
                } catch (Exception e) {
                    cb.fail(NativeActions.FAILED, "启动录屏失败：" + e.getMessage());
                }
            });
        };

        // 如果选了麦克风解说，先确保有 RECORD_AUDIO 权限
        if ("mic".equals(audioMode) && !host.hasPermission(Manifest.permission.RECORD_AUDIO)) {
            host.askPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, granted -> {
                if (!granted) {
                    try { args.put("audioMode", "none"); } catch (Exception ignored) {}
                }
                requestProjection.run();
            });
            return;
        }
        requestProjection.run();
    }

    private void screenRecordPause(NativeActions.Callback cb) {
        PolarisScreenRecordService.sendCommand(context, PolarisScreenRecordService.ACTION_PAUSE);
        ok(cb, PolarisScreenRecordService.snapshotJson());
    }

    private void screenRecordResume(NativeActions.Callback cb) {
        PolarisScreenRecordService.sendCommand(context, PolarisScreenRecordService.ACTION_RESUME);
        ok(cb, PolarisScreenRecordService.snapshotJson());
    }

    private void screenRecordStop(NativeActions.Callback cb) {
        PolarisScreenRecordService.sendCommand(context, PolarisScreenRecordService.ACTION_STOP);
        ok(cb, safeObj("stopping", true));
    }

    private void screenRecordMark(JSONObject args, NativeActions.Callback cb) {
        String kind = args.optString("kind", "note");
        String label = args.optString("label", "").trim();
        String detail = args.optString("detail", "").trim();
        String appName = args.optString("app", "").trim();
        int step = PolarisScreenRecordService.recordTimelineEvent(
                context, kind, label, detail, appName, null, null, null, null);
        ok(cb, safeObj("ok", true, "step", step, "elapsedMs", PolarisScreenRecordService.currentElapsedMs()));
    }

    private void screenRecordList(NativeActions.Callback cb) {
        try {
            cb.ok(new JSONObject().put("items", PolarisScreenRecordService.listRecordings(context)));
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, "读取录屏列表失败：" + e.getMessage());
        }
    }

    private void screenRecordDelete(JSONObject args, NativeActions.Callback cb) {
        String id = args.optString("id", "").trim();
        if (!PolarisScreenRecordService.isSafeId(id)) {
            cb.fail(NativeActions.BAD_REQUEST, "缺少合法录屏编号");
            return;
        }
        boolean deleted = PolarisScreenRecordService.deleteRecording(context, id);
        ok(cb, safeObj("deleted", deleted, "id", id));
    }

    private void screenRecordSaveGallery(JSONObject args, NativeActions.Callback cb) {
        String id = args.optString("id", "").trim();
        if (!PolarisScreenRecordService.isSafeId(id)) {
            cb.fail(NativeActions.BAD_REQUEST, "缺少合法录屏编号");
            return;
        }
        boolean saved = PolarisScreenRecordService.saveRecordingToGallery(context, id);
        if (!saved) {
            cb.fail(NativeActions.FAILED, "写入系统相册失败（请确认存储空间充足）");
            return;
        }
        ok(cb, safeObj("saved", true, "id", id));
    }

    private void screenRecordShare(JSONObject args, NativeActions.Callback cb) {
        String id = args.optString("id", "").trim();
        String title = args.optString("title", "Polaris 演示视频").trim();
        if (!PolarisScreenRecordService.isSafeId(id) || PolarisScreenRecordService.findVideoFile(context, id) == null) {
            cb.fail(NativeActions.BAD_REQUEST, "录屏文件不存在");
            return;
        }
        try {
            Uri uri = new Uri.Builder()
                    .scheme("content")
                    .authority(CameraFileProvider.AUTHORITY)
                    .appendPath("rec")
                    .appendPath(id + ".mp4")
                    .build();
            Intent send = new Intent(Intent.ACTION_SEND);
            send.setType("video/mp4");
            send.putExtra(Intent.EXTRA_STREAM, uri);
            send.putExtra(Intent.EXTRA_SUBJECT, title);
            send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            Intent chooser = Intent.createChooser(send, "分享视频到抖音 / B 站 / 剪映");
            chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            activity.startActivity(chooser);
            ok(cb, safeObj("shared", true));
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, "调用系统分享失败：" + e.getMessage());
        }
    }

    private void screenRecordTrim(JSONObject args, NativeActions.Callback cb) {
        String id = args.optString("id", "").trim();
        long startMs = Math.max(0L, args.optLong("startMs", 0L));
        long endMs = Math.max(0L, args.optLong("endMs", 0L));
        if (!PolarisScreenRecordService.isSafeId(id)) {
            cb.fail(NativeActions.BAD_REQUEST, "缺少合法录屏编号");
            return;
        }
        try {
            JSONObject item = PolarisScreenRecordService.trimRecording(context, id, startMs, endMs);
            cb.ok(new JSONObject().put("item", item));
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, e.getMessage() != null ? e.getMessage() : "裁剪失败");
        }
    }

    private void showcaseConfig(JSONObject args, NativeActions.Callback cb) {
        Boolean active = args.has("active") ? args.optBoolean("active", false) : null;
        Boolean touchFx = args.has("touchFx") ? args.optBoolean("touchFx", true) : null;
        String capsule = args.has("capsule") ? args.optString("capsule", "top") : null;
        Boolean stepBadge = args.has("stepBadge") ? args.optBoolean("stepBadge", true) : null;
        if (Boolean.TRUE.equals(active) && !Settings.canDrawOverlays(context)) {
            cb.fail(NativeActions.PERMISSION, "开启跨应用触控特效与字幕胶囊需要「悬浮窗」权限");
            return;
        }
        PolarisShowcaseOverlay.configure(context, active, touchFx, capsule, stepBadge);
        ok(cb, safeObj("ok", true, "permission", Settings.canDrawOverlays(context), "active", active != null ? active : PolarisShowcaseOverlay.isActive()));
    }

    private void showcaseDemo(JSONObject args, NativeActions.Callback cb) {
        if (!Settings.canDrawOverlays(context)) {
            cb.fail(NativeActions.PERMISSION, "预览特效需要先开启「悬浮窗」权限");
            return;
        }
        PolarisShowcaseOverlay.emitDemo(context, args.optString("kind", "tap"));
        ok(cb, safeObj("ok", true));
    }

    private static void ok(NativeActions.Callback cb, JSONObject obj) {
        cb.ok(obj);
    }

    private static JSONObject safeObj(Object... kv) {
        JSONObject o = new JSONObject();
        for (int i = 0; i + 1 < kv.length; i += 2) {
            try { o.put(String.valueOf(kv[i]), kv[i + 1]); } catch (Exception ignored) {}
        }
        return o;
    }
}
