package phone.polaris.app;

import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.PixelFormat;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.Image;
import android.media.ImageReader;
import android.net.Uri;
import android.os.Binder;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.IBinder;
import android.os.Looper;
import android.os.Parcel;
import android.os.ParcelFileDescriptor;
import android.util.Base64;
import android.util.DisplayMetrics;
import android.view.Display;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.FileInputStream;
import java.io.InputStream;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;

import rikka.shizuku.BinderContainer;

/**
 * Phase 3 虚拟副屏后台执行器（Shizuku + VirtualDisplay，零第三方依赖）：
 * - 用户在主屏自由刷微信/视频/看别的，AI 在独立离屏 VirtualDisplay 里启动并操控目标 App；
 * - 零外部 AAR 依赖：直接通过 Shizuku 标准 Binder 协议（IShizukuService / IRemoteProcess）执行
 *   `am start --display <id>`、`input -d <id>` 与回退 `screencap -d <id>`；
 * - 优先从 ImageReader 零闪屏读取虚拟副屏画面，并同步给悬浮窗可选迷你预览；
 * - 自动检测全黑安全帧（FLAG_SECURE，如银行/支付/密码页），主动提示切回主屏 handoff。
 */
final class VirtualDisplayRunner {
    private static final String SHIZUKU_PKG = "moe.shizuku.privileged.api";
    private static final Uri SHIZUKU_PROVIDER_URI = Uri.parse("content://moe.shizuku.privileged.api.shizuku");
    private static final String EXTRA_BINDER = "moe.shizuku.privileged.api.intent.extra.BINDER";
    private static final String SERVICE_DESCRIPTOR = "moe.shizuku.server.IShizukuService";
    private static final String PROCESS_DESCRIPTOR = "moe.shizuku.server.IRemoteProcess";
    private static final String APP_DESCRIPTOR = "moe.shizuku.server.IShizukuApplication";

    // Shizuku v11–v13 冻结的 AIDL transaction codes
    private static final int TX_GET_VERSION = IBinder.FIRST_CALL_TRANSACTION + 1;       // 2
    private static final int TX_GET_UID = IBinder.FIRST_CALL_TRANSACTION + 2;           // 3
    private static final int TX_NEW_PROCESS = IBinder.FIRST_CALL_TRANSACTION + 7;       // 8
    private static final int TX_ATTACH_APP_V11 = IBinder.FIRST_CALL_TRANSACTION + 13;   // 14
    private static final int TX_REQUEST_PERM = IBinder.FIRST_CALL_TRANSACTION + 14;     // 15
    private static final int TX_CHECK_SELF_PERM = IBinder.FIRST_CALL_TRANSACTION + 15;  // 16
    private static final int TX_ATTACH_APP_V13 = IBinder.FIRST_CALL_TRANSACTION + 17;   // 18

    // IRemoteProcess transaction codes
    private static final int PROC_INPUT_STREAM = IBinder.FIRST_CALL_TRANSACTION + 1;    // 2
    private static final int PROC_ERROR_STREAM = IBinder.FIRST_CALL_TRANSACTION + 2;    // 3
    private static final int PROC_WAIT_FOR = IBinder.FIRST_CALL_TRANSACTION + 3;        // 4
    private static final int PROC_DESTROY = IBinder.FIRST_CALL_TRANSACTION + 5;         // 6

    private static volatile IBinder shizukuBinder = null;
    private static volatile boolean shizukuAttached = false;
    private static volatile int shizukuServerVersion = -1;
    private static volatile int shizukuServerUid = -1;
    private static volatile int lastPermissionResult = -1; // -1 unknown, 0 granted, 1 denied

    private static final Binder appCallbackBinder = new Binder() {
        @Override
        protected boolean onTransact(int code, Parcel data, Parcel reply, int flags) {
            try {
                data.enforceInterface(APP_DESCRIPTOR);
                if (code == IBinder.FIRST_CALL_TRANSACTION + 1) { // bindApplication(Bundle)
                    if (reply != null) reply.writeNoException();
                    return true;
                }
                if (code == IBinder.FIRST_CALL_TRANSACTION + 2) { // dispatchRequestPermissionResult(int, Bundle)
                    data.readInt();
                    Bundle b = data.readInt() != 0 ? Bundle.CREATOR.createFromParcel(data) : null;
                    boolean allowed = b != null && b.getBoolean("shizuku:request-permission-reply-allowed", false);
                    lastPermissionResult = allowed ? 0 : 1;
                    if (reply != null) reply.writeNoException();
                    return true;
                }
            } catch (Exception ignored) {
            }
            return true;
        }
    };

    private final Context context;
    private final Handler main = new Handler(Looper.getMainLooper());

    private VirtualDisplay virtualDisplay = null;
    private ImageReader imageReader = null;
    private HandlerThread frameThread = null;
    private Handler frameHandler = null;
    private boolean usingDaemonVd = false;
    private boolean usingSystemOverlayDisplay = false;
    private String prevOverlaySetting = "";
    private int displayId = Display.INVALID_DISPLAY;
    private int vdWidth = 0;
    private int vdHeight = 0;
    private int vdDpi = 0;
    private String currentPkg = "";
    private final Object frameLock = new Object();
    private Bitmap latestFrame = null;
    private long latestFrameAt = 0L;

    VirtualDisplayRunner(Context context) {
        this.context = context.getApplicationContext();
    }

    static synchronized void onShizukuBinderReceived(Context ctx, IBinder binder) {
        if (binder == null || !binder.pingBinder()) return;
        shizukuBinder = binder;
        shizukuAttached = false;
        if (ctx != null) attachApplicationLocked(ctx.getApplicationContext());
    }

    private static synchronized IBinder ensureShizukuBinder(Context ctx) {
        if (shizukuBinder != null && shizukuBinder.pingBinder()) {
            if (!shizukuAttached) attachApplicationLocked(ctx);
            return shizukuBinder;
        }
        shizukuBinder = null;
        shizukuAttached = false;
        if (!isShizukuInstalled(ctx)) return null;
        try {
            Bundle req = new Bundle();
            req.putString("shizuku:attach-api-version", "13");
            Bundle reply = ctx.getContentResolver().call(SHIZUKU_PROVIDER_URI, "getBinder", null, req);
            if (reply != null) {
                reply.setClassLoader(BinderContainer.class.getClassLoader());
                BinderContainer bc = reply.getParcelable(EXTRA_BINDER);
                if (bc != null && bc.binder != null && bc.binder.pingBinder()) {
                    shizukuBinder = bc.binder;
                    attachApplicationLocked(ctx);
                    return shizukuBinder;
                }
            }
        } catch (Exception ignored) {
        }
        return null;
    }

    private static void attachApplicationLocked(Context ctx) {
        IBinder b = shizukuBinder;
        if (b == null || !b.pingBinder()) return;
        // 先试 v13 attachApplication(IShizukuApplication, Bundle)
        Parcel data = Parcel.obtain();
        Parcel reply = Parcel.obtain();
        try {
            data.writeInterfaceToken(SERVICE_DESCRIPTOR);
            data.writeStrongBinder(appCallbackBinder);
            Bundle args = new Bundle();
            args.putString("shizuku:attach-package-name", ctx.getPackageName());
            args.putInt("shizuku:attach-api-version", 13);
            data.writeInt(1);
            args.writeToParcel(data, 0);
            b.transact(TX_ATTACH_APP_V13, data, reply, 0);
            reply.readException();
            shizukuAttached = true;
        } catch (Exception e1) {
            // 回退 v11 attachApplication(IShizukuApplication, String)
            Parcel d2 = Parcel.obtain();
            Parcel r2 = Parcel.obtain();
            try {
                d2.writeInterfaceToken(SERVICE_DESCRIPTOR);
                d2.writeStrongBinder(appCallbackBinder);
                d2.writeString(ctx.getPackageName());
                b.transact(TX_ATTACH_APP_V11, d2, r2, 0);
                r2.readException();
                shizukuAttached = true;
            } catch (Exception ignored) {
            } finally {
                d2.recycle();
                r2.recycle();
            }
        } finally {
            data.recycle();
            reply.recycle();
        }
        shizukuServerVersion = queryInt(b, TX_GET_VERSION, -1);
        shizukuServerUid = queryInt(b, TX_GET_UID, -1);
    }

    private static int queryInt(IBinder b, int tx, int fallback) {
        if (b == null) return fallback;
        Parcel data = Parcel.obtain();
        Parcel reply = Parcel.obtain();
        try {
            data.writeInterfaceToken(SERVICE_DESCRIPTOR);
            b.transact(tx, data, reply, 0);
            reply.readException();
            return reply.readInt();
        } catch (Exception e) {
            return fallback;
        } finally {
            data.recycle();
            reply.recycle();
        }
    }

    private static boolean checkShizukuPermission(Context ctx) {
        if (Build.VERSION.SDK_INT >= 23 && ctx.checkSelfPermission("moe.shizuku.manager.permission.API_V23") == PackageManager.PERMISSION_GRANTED) {
            return true;
        }
        IBinder b = ensureShizukuBinder(ctx);
        if (b == null) return false;
        Parcel data = Parcel.obtain();
        Parcel reply = Parcel.obtain();
        try {
            data.writeInterfaceToken(SERVICE_DESCRIPTOR);
            b.transact(TX_CHECK_SELF_PERM, data, reply, 0);
            reply.readException();
            return reply.readInt() != 0;
        } catch (Exception e) {
            return lastPermissionResult == 0;
        } finally {
            data.recycle();
            reply.recycle();
        }
    }

    static boolean isShizukuInstalled(Context ctx) {
        try {
            ctx.getPackageManager().getPackageInfo(SHIZUKU_PKG, 0);
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    JSONObject status() throws Exception {
        boolean androidSupported = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q;
        LocalAdbEngine local = LocalAdbEngine.getInstance(context);
        boolean localReady = local.isDaemonAlive();
        boolean installed = isShizukuInstalled(context);
        IBinder b = installed ? ensureShizukuBinder(context) : null;
        boolean shizukuRunning = b != null && b.pingBinder();
        boolean authorized = shizukuRunning && checkShizukuPermission(context);
        boolean privilegedReady = localReady || authorized;
        boolean active = isActive();

        String backend = localReady ? "local-adb" : (authorized ? "shizuku" : "none");
        String mode;
        String hint;
        if (!androidSupported) {
            mode = "a11y-auto-yield";
            hint = "当前系统低于 Android 10，不支持独立虚拟副屏，已自动使用零门槛无障碍让路模式";
        } else if (active && privilegedReady) {
            mode = "virtual-display";
            String via = localReady ? "Polaris内置提权" : "Shizuku";
            hint = "虚拟副屏运行中（Display #" + displayId + " · " + vdWidth + "×" + vdHeight + " · " + via + "），主屏可自由看别的应用";
        } else if (privilegedReady) {
            mode = "virtual-display-ready";
            String via = localReady ? "Polaris内置免Shizuku守护" : ("Shizuku UID " + shizukuServerUid);
            hint = via + " 已就绪，可随时在后台虚拟副屏并行操作 App 不抢主屏";
        } else if (local.isPaired()) {
            mode = "a11y-auto-yield";
            hint = "内置提权已完成首次配对：打开系统「无线调试」后点「一键重连」即可免 Shizuku 激活虚拟副屏";
        } else if (shizukuRunning) {
            mode = "a11y-auto-yield";
            hint = "检测到 Shizuku 正在运行，点「授权 Shizuku」或直接用上方「内置无线配对」即可开启虚拟副屏";
        } else {
            mode = "a11y-auto-yield";
            hint = "未激活后台提权（已默认启用无障碍自动让路模式）；无需安装 Shizuku，点击下方「内置无线配对」即可解锁真后台副屏";
        }

        return new JSONObject()
                .put("androidSupported", androidSupported)
                .put("sdkInt", Build.VERSION.SDK_INT)
                .put("localAdbReady", localReady)
                .put("localAdbPaired", local.isPaired())
                .put("shizukuInstalled", installed)
                .put("shizukuRunning", shizukuRunning)
                .put("shizukuAuthorized", authorized)
                .put("shizukuVersion", shizukuServerVersion)
                .put("privilegedReady", privilegedReady)
                .put("backend", backend)
                .put("active", active)
                .put("displayId", displayId)
                .put("width", vdWidth)
                .put("height", vdHeight)
                .put("dpi", vdDpi)
                .put("currentPackage", currentPkg)
                .put("mode", mode)
                .put("hint", hint);
    }

    JSONObject requestPermission() throws Exception {
        if (!isShizukuInstalled(context)) {
            return new JSONObject().put("ok", false).put("error", "手机未安装 Shizuku，请先安装并开启无线调试");
        }
        IBinder b = ensureShizukuBinder(context);
        if (b == null) {
            Intent launch = context.getPackageManager().getLaunchIntentForPackage(SHIZUKU_PKG);
            if (launch != null) {
                launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                context.startActivity(launch);
            }
            return new JSONObject().put("ok", false).put("openedApp", launch != null)
                    .put("error", "Shizuku 服务尚未启动，已为你打开 Shizuku，请先点击「启动」后再回来授权");
        }
        if (checkShizukuPermission(context)) {
            return new JSONObject().put("ok", true).put("authorized", true).put("message", "已获得 Shizuku 授权");
        }
        Parcel data = Parcel.obtain();
        Parcel reply = Parcel.obtain();
        try {
            data.writeInterfaceToken(SERVICE_DESCRIPTOR);
            data.writeInt(10086);
            b.transact(TX_REQUEST_PERM, data, reply, 0);
            reply.readException();
            return new JSONObject().put("ok", true).put("requested", true).put("message", "已弹出 Shizuku 授权请求，请在弹窗中点「始终允许」");
        } catch (Exception e) {
            return new JSONObject().put("ok", false).put("error", "发起 Shizuku 授权失败：" + e.getMessage());
        } finally {
            data.recycle();
            reply.recycle();
        }
    }

    synchronized boolean isActive() {
        return displayId != Display.INVALID_DISPLAY && (usingDaemonVd || usingSystemOverlayDisplay || virtualDisplay != null);
    }

    synchronized JSONObject create(int reqW, int reqH, int reqDpi) throws Exception {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            throw new IllegalStateException("系统低于 Android 10，不支持独立虚拟副屏");
        }
        if (isActive()) {
            return status();
        }
        requireShizukuReady();

        DisplayMetrics dm = context.getResources().getDisplayMetrics();
        int w = reqW > 0 ? Math.max(360, Math.min(1440, reqW)) : Math.min(720, Math.max(480, dm.widthPixels));
        int h = reqH > 0 ? Math.max(640, Math.min(2800, reqH)) : Math.min(1600, Math.max(960, Math.round(w * (dm.heightPixels / (float) Math.max(1, dm.widthPixels)))));
        int dpi = reqDpi > 0 ? Math.max(160, Math.min(560, reqDpi)) : Math.max(240, Math.min(420, Math.round(dm.densityDpi * (w / (float) Math.max(1, dm.widthPixels)))));
        w = (w / 16) * 16;
        h = (h / 16) * 16;

        // 优先走 uid=2000 守护进程创建真正离屏隐形 PUBLIC + TRUSTED VirtualDisplay（零小窗、ImageReader 零闪屏截屏）
        String daemonErr = "";
        LocalAdbEngine local = LocalAdbEngine.getInstance(context);
        if (local.isDaemonAlive()) {
            JSONObject dr = local.daemonCreateVirtualDisplay(w, h, dpi);
            if (dr.optBoolean("ok", false) && dr.optInt("displayId", Display.INVALID_DISPLAY) != Display.INVALID_DISPLAY) {
                usingDaemonVd = true;
                displayId = dr.optInt("displayId");
                vdWidth = dr.optInt("width", w);
                vdHeight = dr.optInt("height", h);
                vdDpi = dr.optInt("dpi", dpi);
                return status();
            }
            daemonErr = dr.optString("error", "");
        }

        DisplayManager dman = (DisplayManager) context.getSystemService(Context.DISPLAY_SERVICE);
        if (dman == null) throw new IllegalStateException("系统 DisplayManager 不可用");

        // 备选回退（如仅用 Shizuku 后端）：系统模拟副屏
        Set<Integer> beforeIds = new HashSet<>();
        for (Display d : dman.getDisplays()) beforeIds.add(d.getDisplayId());

        ShellResult prev = runShizukuCmd("settings", "get", "global", "overlay_display_devices");
        prevOverlaySetting = prev.stdout == null ? "" : prev.stdout.trim();
        String spec = w + "x" + h + "/" + dpi;
        ShellResult put = runShizukuCmd("settings", "put", "global", "overlay_display_devices", spec);
        if (put.exitCode != 0) {
            String rawErr = put.stderr.isEmpty() ? put.stdout : put.stderr;
            throw new IllegalStateException(formatCleanVdError(daemonErr, rawErr));
        }

        int foundId = Display.INVALID_DISPLAY;
        long deadline = System.currentTimeMillis() + 3000L;
        while (System.currentTimeMillis() < deadline && foundId == Display.INVALID_DISPLAY) {
            for (Display d : dman.getDisplays()) {
                int id = d.getDisplayId();
                if (id != Display.DEFAULT_DISPLAY && !beforeIds.contains(id)) {
                    foundId = id;
                    break;
                }
            }
            if (foundId == Display.INVALID_DISPLAY) {
                try { Thread.sleep(150); } catch (InterruptedException ignored) {}
            }
        }
        if (foundId == Display.INVALID_DISPLAY) {
            for (Display d : dman.getDisplays()) {
                if (d.getDisplayId() != Display.DEFAULT_DISPLAY) {
                    foundId = d.getDisplayId();
                }
            }
        }
        if (foundId == Display.INVALID_DISPLAY) {
            try { runShizukuCmd("settings", "put", "global", "overlay_display_devices", "null"); } catch (Exception ignored) {}
            throw new IllegalStateException("系统未能分配副屏 displayId");
        }
        usingSystemOverlayDisplay = true;
        displayId = foundId;
        vdWidth = w;
        vdHeight = h;
        vdDpi = dpi;
        return status();
    }

    synchronized void destroy() {
        boolean closeDaemonVd = usingDaemonVd;
        boolean restoreOverlay = usingSystemOverlayDisplay;
        String restoreVal = prevOverlaySetting;
        usingDaemonVd = false;
        usingSystemOverlayDisplay = false;
        prevOverlaySetting = "";
        displayId = Display.INVALID_DISPLAY;
        vdWidth = 0;
        vdHeight = 0;
        vdDpi = 0;
        currentPkg = "";
        if (closeDaemonVd) {
            try { LocalAdbEngine.getInstance(context).daemonDestroyVirtualDisplay(); } catch (Exception ignored) {}
        }
        if (restoreOverlay) {
            try {
                String target = (restoreVal == null || restoreVal.isEmpty() || "null".equals(restoreVal)) ? "null" : restoreVal;
                runShizukuCmd("settings", "put", "global", "overlay_display_devices", target);
            } catch (Exception ignored) {}
        }
        if (virtualDisplay != null) {
            try { virtualDisplay.release(); } catch (Exception ignored) {}
            virtualDisplay = null;
        }
        if (imageReader != null) {
            try { imageReader.close(); } catch (Exception ignored) {}
            imageReader = null;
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
        PolarisOverlayService.updateVirtualPreviewBitmap(null);
    }

    private void requireShizukuReady() throws Exception {
        if (LocalAdbEngine.getInstance(context).isDaemonAlive()) return;
        if (isShizukuInstalled(context) && ensureShizukuBinder(context) != null && checkShizukuPermission(context)) return;
        throw new IllegalStateException("后台提权引擎尚未激活：请在「工作台 → 手机控制 → 跨App」完成内置无线调试配对/重连（无需安装 Shizuku），或改用主屏无障碍模式");
    }

    private static final class ShellResult {
        final int exitCode;
        final String stdout;
        final String stderr;

        ShellResult(int exitCode, String stdout, String stderr) {
            this.exitCode = exitCode;
            this.stdout = stdout;
            this.stderr = stderr;
        }
    }

    /** 双后端统一提权命令执行：优先走 Polaris 内置免 Shizuku 守护进程，其次自动回退 Shizuku Binder IPC */
    private ShellResult runShizukuCmd(String... argv) throws Exception {
        LocalAdbEngine local = LocalAdbEngine.getInstance(context);
        if (local.isDaemonAlive()) {
            LocalAdbEngine.ExecResult r = local.exec(argv);
            return new ShellResult(r.exitCode, r.stdout, r.stderr);
        }
        requireShizukuReady();
        IBinder svc = ensureShizukuBinder(context);
        if (svc == null) throw new IllegalStateException("Shizuku 连接已断开");

        Parcel data = Parcel.obtain();
        Parcel reply = Parcel.obtain();
        IBinder procBinder = null;
        try {
            data.writeInterfaceToken(SERVICE_DESCRIPTOR);
            data.writeStringArray(argv);
            data.writeStringArray(null);
            data.writeString(null);
            svc.transact(TX_NEW_PROCESS, data, reply, 0);
            reply.readException();
            procBinder = reply.readStrongBinder();
        } finally {
            data.recycle();
            reply.recycle();
        }
        if (procBinder == null) throw new IllegalStateException("Shizuku 启动进程失败");

        try {
            byte[] outBytes = readProcessStream(procBinder, PROC_INPUT_STREAM);
            byte[] errBytes = readProcessStream(procBinder, PROC_ERROR_STREAM);
            int code = waitForProcess(procBinder);
            return new ShellResult(
                    code,
                    new String(outBytes, StandardCharsets.UTF_8).trim(),
                    new String(errBytes, StandardCharsets.UTF_8).trim());
        } finally {
            destroyProcess(procBinder);
        }
    }

    /** 通过内置提权守护抓取控件树 JSON（[ref] + 坐标），减少虚拟副屏盲猜坐标 */
    JSONObject dumpTree() throws Exception {
        LocalAdbEngine local = LocalAdbEngine.getInstance(context);
        if (local.isDaemonAlive()) {
            JSONObject r = local.dumpVirtualTree(displayId);
            r.put("displayId", displayId);
            r.put("screenW", vdWidth);
            r.put("screenH", vdHeight);
            return r;
        }
        throw new IllegalStateException("抓取副屏控件树需要激活 Polaris 内置提权守护进程（或在虚拟副屏改用 vd_screenshot 视觉定位）");
    }

    private byte[] readProcessStream(IBinder proc, int tx) {
        Parcel data = Parcel.obtain();
        Parcel reply = Parcel.obtain();
        ParcelFileDescriptor pfd = null;
        try {
            data.writeInterfaceToken(PROCESS_DESCRIPTOR);
            proc.transact(tx, data, reply, 0);
            reply.readException();
            if (reply.readInt() != 0) {
                pfd = ParcelFileDescriptor.CREATOR.createFromParcel(reply);
            }
            if (pfd == null) return new byte[0];
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            try (InputStream in = new FileInputStream(pfd.getFileDescriptor())) {
                byte[] buf = new byte[4096];
                int n, total = 0;
                while ((n = in.read(buf)) > 0 && total < 2 * 1024 * 1024) {
                    bos.write(buf, 0, n);
                    total += n;
                }
            }
            return bos.toByteArray();
        } catch (Exception e) {
            return new byte[0];
        } finally {
            if (pfd != null) {
                try { pfd.close(); } catch (Exception ignored) {}
            }
            data.recycle();
            reply.recycle();
        }
    }

    private int waitForProcess(IBinder proc) {
        Parcel data = Parcel.obtain();
        Parcel reply = Parcel.obtain();
        try {
            data.writeInterfaceToken(PROCESS_DESCRIPTOR);
            proc.transact(PROC_WAIT_FOR, data, reply, 0);
            reply.readException();
            return reply.readInt();
        } catch (Exception e) {
            return -1;
        } finally {
            data.recycle();
            reply.recycle();
        }
    }

    private void destroyProcess(IBinder proc) {
        Parcel data = Parcel.obtain();
        Parcel reply = Parcel.obtain();
        try {
            data.writeInterfaceToken(PROCESS_DESCRIPTOR);
            proc.transact(PROC_DESTROY, data, reply, 0);
            reply.readException();
        } catch (Exception ignored) {
        } finally {
            data.recycle();
            reply.recycle();
        }
    }

    JSONObject launchApp(String query) throws Exception {
        if (!isActive()) create(0, 0, 0);
        requireShizukuReady();
        String q = query == null ? "" : query.trim();
        if (q.isEmpty()) throw new IllegalArgumentException("请提供要启动的应用名称或包名");

        PackageManager pm = context.getPackageManager();
        ComponentName targetComp = null;
        String targetPkg = null;
        String targetName = null;

        Intent direct = pm.getLaunchIntentForPackage(q);
        if (direct != null && direct.getComponent() != null) {
            targetComp = direct.getComponent();
            targetPkg = q;
            try {
                targetName = String.valueOf(pm.getApplicationLabel(pm.getApplicationInfo(q, 0)));
            } catch (Exception ignored) {}
        } else {
            String ql = q.toLowerCase(Locale.ROOT);
            Intent mainIntent = new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER);
            List<ResolveInfo> apps = pm.queryIntentActivities(mainIntent, 0);
            for (ResolveInfo ri : apps) {
                String label = String.valueOf(ri.loadLabel(pm));
                String pkg = ri.activityInfo.packageName;
                if (label.toLowerCase(Locale.ROOT).contains(ql) || pkg.toLowerCase(Locale.ROOT).contains(ql)) {
                    targetComp = new ComponentName(pkg, ri.activityInfo.name);
                    targetPkg = pkg;
                    targetName = label;
                    break;
                }
            }
        }
        if (targetComp == null || targetPkg == null) {
            throw new IllegalStateException("手机上未找到匹配「" + q + "」的应用");
        }

        String compStr = targetComp.flattenToShortString();
        ShellResult res = runShizukuCmd(
                "am", "start",
                "--display", String.valueOf(displayId),
                "-n", compStr);
        boolean ok = res.exitCode == 0 && !res.stderr.toLowerCase(Locale.ROOT).contains("error");
        if (!ok) {
            throw new IllegalStateException("该应用不支持在虚拟副屏启动（" + (res.stderr.isEmpty() ? res.stdout : res.stderr) + "），建议改用主屏无障碍模式");
        }
        currentPkg = targetPkg;
        try { Thread.sleep(600); } catch (InterruptedException ignored) {}
        return new JSONObject()
                .put("ok", true)
                .put("displayId", displayId)
                .put("package", targetPkg)
                .put("name", targetName == null ? targetPkg : targetName)
                .put("width", vdWidth)
                .put("height", vdHeight);
    }

    JSONObject tap(float x, float y) throws Exception {
        if (!isActive()) throw new IllegalStateException("虚拟副屏尚未创建");
        int px = Math.max(0, Math.min(Math.max(1, vdWidth - 1), Math.round(x)));
        int py = Math.max(0, Math.min(Math.max(1, vdHeight - 1), Math.round(y)));
        ShellResult r = runShizukuCmd("input", "-d", String.valueOf(displayId), "tap", String.valueOf(px), String.valueOf(py));
        return new JSONObject().put("ok", r.exitCode == 0).put("x", px).put("y", py).put("displayId", displayId);
    }

    JSONObject swipe(float x1, float y1, float x2, float y2, int ms) throws Exception {
        if (!isActive()) throw new IllegalStateException("虚拟副屏尚未创建");
        int dur = Math.max(80, Math.min(2500, ms));
        ShellResult r = runShizukuCmd(
                "input", "-d", String.valueOf(displayId), "swipe",
                String.valueOf(Math.round(x1)), String.valueOf(Math.round(y1)),
                String.valueOf(Math.round(x2)), String.valueOf(Math.round(y2)),
                String.valueOf(dur));
        return new JSONObject().put("ok", r.exitCode == 0).put("displayId", displayId);
    }

    JSONObject inputText(String text) throws Exception {
        if (!isActive()) throw new IllegalStateException("虚拟副屏尚未创建");
        String val = text == null ? "" : text;
        if (val.isEmpty()) return new JSONObject().put("ok", false).put("error", "输入文本为空");
        boolean asciiSafe = true;
        for (int i = 0; i < val.length(); i++) {
            char c = val.charAt(i);
            if (c < 0x20 || c > 0x7E) { asciiSafe = false; break; }
        }
        if (asciiSafe) {
            String escaped = val.replace(" ", "%s");
            ShellResult r = runShizukuCmd("input", "-d", String.valueOf(displayId), "text", escaped);
            return new JSONObject().put("ok", r.exitCode == 0).put("method", "input_text").put("displayId", displayId);
        }
        // 含中文时：写系统剪贴板 + 向虚拟副屏发 KEYCODE_PASTE (279)
        main.post(() -> {
            try {
                ClipboardManager cm = (ClipboardManager) context.getSystemService(Context.CLIPBOARD_SERVICE);
                if (cm != null) cm.setPrimaryClip(ClipData.newPlainText("polaris", val));
            } catch (Exception ignored) {}
        });
        try { Thread.sleep(100); } catch (InterruptedException ignored) {}
        ShellResult r = runShizukuCmd("input", "-d", String.valueOf(displayId), "keyevent", "279");
        return new JSONObject().put("ok", r.exitCode == 0).put("method", "clipboard_paste").put("displayId", displayId);
    }

    JSONObject keyEvent(String key) throws Exception {
        if (!isActive()) throw new IllegalStateException("虚拟副屏尚未创建");
        String k = key == null ? "back" : key.trim().toLowerCase(Locale.ROOT);
        String code;
        switch (k) {
            case "back": code = "4"; break;
            case "home": code = "3"; break;
            case "enter": code = "66"; break;
            case "delete":
            case "backspace": code = "67"; break;
            case "recents": code = "187"; break;
            default: code = k.matches("^\\d+$") ? k : "4"; break;
        }
        ShellResult r = runShizukuCmd("input", "-d", String.valueOf(displayId), "keyevent", code);
        return new JSONObject().put("ok", r.exitCode == 0).put("key", k).put("displayId", displayId);
    }

    /** 零闪屏抓取虚拟副屏当前帧（优先 uid=2000 守护 ImageReader），检测 FLAG_SECURE 安全黑屏并同步浮窗预览 */
    JSONObject captureScreenshot(int maxEdge, int quality) throws Exception {
        if (!isActive()) throw new IllegalStateException("虚拟副屏尚未创建，请先启动或创建虚拟副屏");
        if (usingDaemonVd) {
            JSONObject dr = LocalAdbEngine.getInstance(context).daemonScreenshotVirtualDisplay(maxEdge, quality);
            if (!dr.optBoolean("ok", false)) {
                throw new IllegalStateException(dr.optString("error", "虚拟副屏截屏失败"));
            }
            String b64 = dr.optString("data", "");
            if (!b64.isEmpty()) {
                try {
                    byte[] rawBytes = Base64.decode(b64, Base64.DEFAULT);
                    Bitmap preview = BitmapFactory.decodeByteArray(rawBytes, 0, rawBytes.length);
                    if (preview != null) {
                        PolarisOverlayService.updateVirtualPreviewBitmap(preview);
                        preview.recycle();
                    }
                } catch (Exception ignored) {}
            }
            return dr.put("dataUrl", "data:image/jpeg;base64," + b64).put("package", currentPkg);
        }
        Bitmap copy = null;
        if (usingSystemOverlayDisplay) {
            // 通过 uid=2000 执行 screencap -d <displayId> 并转 base64 回传（Android 10-16 全版本通用）
            ShellResult res = runShizukuCmd(
                    "/system/bin/sh", "-c",
                    "screencap -d " + displayId + " -p /data/local/tmp/polaris_vd.png && base64 /data/local/tmp/polaris_vd.png && rm -f /data/local/tmp/polaris_vd.png");
            if (res.exitCode == 0 && res.stdout != null && res.stdout.length() > 64) {
                byte[] pngBytes = Base64.decode(res.stdout.replaceAll("\\s+", ""), Base64.DEFAULT);
                copy = BitmapFactory.decodeByteArray(pngBytes, 0, pngBytes.length);
                if (copy != null) {
                    latestFrameAt = System.currentTimeMillis();
                    PolarisOverlayService.updateVirtualPreviewBitmap(copy);
                }
            }
        }
        if (copy == null) {
            synchronized (frameLock) {
                if (latestFrame != null && !latestFrame.isRecycled()) {
                    copy = latestFrame.copy(Bitmap.Config.ARGB_8888, false);
                }
            }
        }
        if (copy == null) {
            throw new IllegalStateException("虚拟副屏暂无渲染帧（可能目标应用尚未渲染或被系统限制），请稍候或改用主屏接管");
        }
        boolean blackFrame = isMostlyBlack(copy);
        try {
            int limit = Math.max(320, Math.min(1080, maxEdge));
            int q = Math.max(40, Math.min(92, quality));
            int w = copy.getWidth();
            int h = copy.getHeight();
            Bitmap scaled = copy;
            int maxDim = Math.max(w, h);
            if (maxDim > limit) {
                float ratio = limit / (float) maxDim;
                scaled = Bitmap.createScaledBitmap(copy, Math.max(1, Math.round(w * ratio)), Math.max(1, Math.round(h * ratio)), true);
            }
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            scaled.compress(Bitmap.CompressFormat.JPEG, q, bos);
            String b64 = Base64.encodeToString(bos.toByteArray(), Base64.NO_WRAP);
            int sw = scaled.getWidth();
            int sh = scaled.getHeight();
            if (scaled != copy) scaled.recycle();
            return new JSONObject()
                    .put("mime", "image/jpeg")
                    .put("data", b64)
                    .put("dataUrl", "data:image/jpeg;base64," + b64)
                    .put("width", sw)
                    .put("height", sh)
                    .put("screenW", vdWidth)
                    .put("screenH", vdHeight)
                    .put("displayId", displayId)
                    .put("package", currentPkg)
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

    /** 采样检查是否为 FLAG_SECURE 黑屏帧（银行/支付/密码页） */
    private static boolean isMostlyBlack(Bitmap bmp) {
        int w = bmp.getWidth();
        int h = bmp.getHeight();
        if (w < 16 || h < 16) return true;
        int samples = 0;
        int dark = 0;
        int stepX = Math.max(1, w / 12);
        int stepY = Math.max(1, h / 12);
        for (int y = stepY; y < h - stepY; y += stepY) {
            for (int x = stepX; x < w - stepX; x += stepX) {
                int c = bmp.getPixel(x, y);
                int r = (c >> 16) & 0xff;
                int g = (c >> 8) & 0xff;
                int b = c & 0xff;
                samples++;
                if (r < 8 && g < 8 && b < 8) dark++;
            }
        }
        return samples > 0 && (dark * 100 / samples) >= 96;
    }

    /** 剥离冗长 Java 堆栈，翻译成清晰的一句中文诊断原因（避免满屏堆栈遮挡界面） */
    private static String formatCleanVdError(String daemonErr, String shellErr) {
        String s = (shellErr == null ? "" : shellErr).trim();
        String firstLine = s.isEmpty() ? "" : s.split("\\r?\\n")[0].trim();
        if (firstLine.length() > 140) firstLine = firstLine.substring(0, 140) + "…";
        String lower = (s + " " + daemonErr).toLowerCase(Locale.ROOT);
        if (lower.contains("securityexception") || lower.contains("permission denial") || lower.contains("settingsservice")) {
            return "系统安全策略拦截了虚拟副屏操作（小米/HyperOS 请在开发者选项同时打开「USB 调试（安全设置）」，OPPO/vivo 请关闭「权限监控」后重试）。"
                    + (daemonErr != null && !daemonErr.isEmpty() ? (" 详情：" + daemonErr.split("\\r?\\n")[0]) : "");
        }
        if (daemonErr != null && !daemonErr.isEmpty()) {
            return daemonErr.split("\\r?\\n")[0];
        }
        return firstLine.isEmpty() ? "创建虚拟副屏失败，请先点击「一键重连激活」后再试" : ("创建虚拟副屏失败：" + firstLine);
    }
}
