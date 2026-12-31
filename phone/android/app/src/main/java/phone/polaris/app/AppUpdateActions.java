package phone.polaris.app;

import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.regex.Pattern;

/** App 内更新：检查 → 下载 → SHA-256 校验 → 系统安装器。 */
final class AppUpdateActions {
    static final String[] ACTIONS = {
            "app.update.status", "app.update.check", "app.update.run", "app.update.open_settings"
    };

    /**
     * 更新清单按发行版各发一份：轻量版读 phone-update.json，完整版读 phone-update-full.json。
     * 两者内容互不兼容（variant 字段不同），App 只认与自身类型一致的那份，禁止静默跨类型安装。
     */
    private static final String MANIFEST_BASE =
            "https://github.com/misxzaiz/Polaris/releases/latest/download/";
    private static final String MANIFEST_URL_LIGHT = MANIFEST_BASE + "phone-update.json";
    private static final String MANIFEST_URL_FULL = MANIFEST_BASE + "phone-update-full.json";
    /** 完整版清单尚未发布或读到异类型清单时，给用户的一次性手工升级出口。 */
    private static final String MANUAL_UPDATE_URL =
            "https://github.com/misxzaiz/Polaris/releases/latest";
    private static final Pattern SHA256_RE = Pattern.compile("^[0-9a-fA-F]{64}$");
    private static final int MAX_MANIFEST_BYTES = 64 * 1024;
    private static final int MAX_APK_BYTES = 64 * 1024 * 1024;

    private final Context context;
    private final Events events;
    private final ExecutorService io;
    private final AtomicBoolean running = new AtomicBoolean();
    private volatile JSONObject lastManifest;

    AppUpdateActions(Context context, Events events, ExecutorService io) {
        this.context = context.getApplicationContext();
        this.events = events;
        this.io = io;
    }

    boolean handle(String action, JSONObject args, NativeActions.Callback cb) {
        if (action.equals("app.update.status")) {
            io.execute(() -> status(cb));
        } else if (action.equals("app.update.check")) {
            io.execute(() -> check(cb));
        } else if (action.equals("app.update.run")) {
            io.execute(() -> run(args, cb));
        } else if (action.equals("app.update.open_settings")) {
            io.execute(() -> openSettings(cb));
        } else {
            return false;
        }
        return true;
    }

    private void status(NativeActions.Callback cb) {
        try {
            PackageInfo info = packageInfo();
            JSONObject out = new JSONObject()
                    .put("versionName", info.versionName)
                    .put("versionCode", info.getLongVersionCode())
                    .put("variant", variant())
                    .put("canInstallPackages", canInstallPackages());
            cb.ok(out);
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, "读取当前版本失败：" + e.getMessage());
        }
    }

    private void check(NativeActions.Callback cb) {
        try {
            JSONObject manifest = readManifest();
            PackageInfo info = packageInfo();
            long remoteCode = manifest.getLong("versionCode");
            if (remoteCode <= info.getLongVersionCode()) {
                cb.fail(NativeActions.UNAVAILABLE, "当前已是最新版本");
                return;
            }
            lastManifest = manifest;
            JSONObject out = new JSONObject()
                    .put("version", manifest.optString("version"))
                    .put("versionCode", remoteCode)
                    .put("size", manifest.getLong("size"))
                    .put("notes", manifest.optString("notes"));
            cb.ok(out);
        } catch (VariantMismatchException | ManifestNotFoundException e) {
            // 旧完整版装机：按当前类型找不到清单（或读到异类型清单）时，不静默跨类型安装，
            // 明确给出一次性的手工升级说明，让用户自己去 Release 页下载对应类型的 APK。
            lastManifest = null;
            cb.fail(NativeActions.UNAVAILABLE, e.getMessage()
                    + "。请手动下载安装：应用内不支持跨类型自动更新（轻量版/完整版需分开安装），"
                    + "完整版 APK 见 " + MANUAL_UPDATE_URL);
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, "检查更新失败：" + e.getMessage());
        }
    }

    private void run(JSONObject args, NativeActions.Callback cb) {
        if (!running.compareAndSet(false, true)) {
            cb.fail(NativeActions.FAILED, "已有更新任务在进行中");
            return;
        }
        io.execute(() -> {
            try {
                JSONObject manifest = args != null && args.optJSONObject("manifest") != null
                        ? args.optJSONObject("manifest") : lastManifest;
                if (manifest == null) manifest = readManifest();
                validateManifest(manifest);
                long remoteCode = manifest.getLong("versionCode");
                PackageInfo info = packageInfo();
                if (remoteCode <= info.getLongVersionCode()) throw new IOException("当前已是最新版本");
                if (!canInstallPackages()) {
                    lastManifest = manifest;
                    throw new SecurityException("请先允许 Polaris 安装未知来源应用");
                }
                File apk = download(manifest);
                install(apk);
                lastManifest = manifest;
                cb.ok(new JSONObject().put("launched", true));
            } catch (Exception e) {
                cb.fail(NativeActions.FAILED, "更新失败：" + e.getMessage());
            } finally {
                running.set(false);
            }
        });
    }

    private void openSettings(NativeActions.Callback cb) {
        try {
            Intent intent;
            if (Build.VERSION.SDK_INT >= 26) {
                intent = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + context.getPackageName()));
            } else {
                intent = new Intent(Settings.ACTION_SECURITY_SETTINGS);
            }
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            context.startActivity(intent);
            cb.ok(new JSONObject().put("opened", true));
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, "无法打开系统安装设置");
        }
    }

    private PackageInfo packageInfo() throws PackageManager.NameNotFoundException {
        if (Build.VERSION.SDK_INT >= 28) {
            return context.getPackageManager().getPackageInfo(context.getPackageName(),
                    PackageManager.GET_SIGNING_CERTIFICATES);
        }
        return context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
    }

    private String variant() {
        return context.getResources().getBoolean(R.bool.phone_full) ? "full" : "light";
    }

    private boolean canInstallPackages() {
        return Build.VERSION.SDK_INT < 26 || context.getPackageManager().canRequestPackageInstalls();
    }

    private JSONObject readManifest() throws Exception {
        HttpURLConnection conn = open(new URL(manifestUrl()), "GET");
        try {
            int code = conn.getResponseCode();
            if (code / 100 != 2) {
                if (code == 404) throw new ManifestNotFoundException("HTTP 404");
                throw new IOException("HTTP " + code);
            }
            byte[] raw = readLimited(conn.getInputStream(), MAX_MANIFEST_BYTES);
            JSONObject manifest = new JSONObject(new String(raw, "UTF-8"));
            validateManifest(manifest);
            return manifest;
        } finally {
            conn.disconnect();
        }
    }

    /** 当前发行版对应的清单地址；与 {@link #variant()} 一致，读错清单必然被 validateManifest 拒绝。 */
    private String manifestUrl() {
        return "full".equals(variant()) ? MANIFEST_URL_FULL : MANIFEST_URL_LIGHT;
    }

    private void validateManifest(JSONObject manifest) throws Exception {
        if (manifest == null || manifest.optInt("schema") != 1) throw new IOException("更新清单 schema 不支持");
        if (!manifest.optString("variant").equals(variant())) {
            throw new VariantMismatchException("更新清单与当前发行版不匹配（清单 variant="
                    + manifest.optString("variant") + "，本机 variant=" + variant() + "）");
        }
        if (manifest.optLong("versionCode", -1) <= 0) throw new IOException("更新清单 versionCode 无效");
        if (!SHA256_RE.matcher(manifest.optString("sha256")).matches()) throw new IOException("更新清单 sha256 无效");
        long size = manifest.optLong("size", -1);
        if (size <= 0 || size > MAX_APK_BYTES) throw new IOException("更新包大小无效");
        Uri uri = Uri.parse(manifest.optString("apkUrl"));
        if (!"https".equalsIgnoreCase(uri.getScheme()) || uri.getHost() == null) throw new IOException("更新包地址必须为 HTTPS");
    }

    /** 清单 variant 与本机发行版类型不一致：拒绝跨类型安装，提示用户走手工升级。 */
    private static final class VariantMismatchException extends IOException {
        VariantMismatchException(String message) {
            super(message);
        }
    }

    /** 当前类型的更新清单还不存在（如旧完整版装机、full 清单尚未发布）：同样走手工升级提示。 */
    private static final class ManifestNotFoundException extends IOException {
        ManifestNotFoundException(String message) {
            super(message);
        }
    }

    private File download(JSONObject manifest) throws Exception {
        String expected = manifest.optString("sha256").toLowerCase(Locale.ROOT);
        long size = manifest.getLong("size");
        File dir = new File(context.getCacheDir(), "update");
        if (!dir.isDirectory() && !dir.mkdirs()) throw new IOException("无法创建更新缓存目录");
        File out = new File(dir, "polaris-phone-" + manifest.optLong("versionCode") + ".apk");
        File tmp = new File(dir, "polaris-phone-" + manifest.optLong("versionCode") + ".apk.part");
        HttpURLConnection conn = open(new URL(manifest.optString("apkUrl")), "GET");
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        try {
            if (conn.getResponseCode() / 100 != 2) throw new IOException("下载失败：HTTP " + conn.getResponseCode());
            try (InputStream in = conn.getInputStream(); OutputStream os = new FileOutputStream(tmp)) {
                byte[] buf = new byte[16 * 1024];
                long done = 0;
                int n;
                while ((n = in.read(buf)) >= 0) {
                    if (done + n > size) throw new IOException("下载内容超过清单声明大小");
                    os.write(buf, 0, n);
                    digest.update(buf, 0, n);
                    done += n;
                    emitProgress(done, size);
                }
                if (done != size) throw new IOException("下载不完整");
            }
            String actual = hex(digest.digest());
            if (!actual.equals(expected)) throw new IOException("SHA-256 校验失败");
            if (!tmp.renameTo(out) && !(out.isFile() && out.delete() && tmp.renameTo(out))) {
                throw new IOException("无法保存更新包");
            }
            return out;
        } catch (Exception e) {
            if (tmp.isFile()) tmp.delete();
            throw e;
        } finally {
            conn.disconnect();
        }
    }

    private void install(File apk) throws IOException {
        Uri uri = new Uri.Builder()
                .scheme("content")
                .authority(CameraFileProvider.AUTHORITY)
                .appendPath("update")
                .appendPath(apk.getName())
                .build();
        Intent intent = new Intent(Intent.ACTION_INSTALL_PACKAGE)
                .setDataAndType(uri, "application/vnd.android.package-archive")
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
        if (context.getPackageManager().queryIntentActivities(intent, 0).isEmpty()) {
            throw new IOException("这台设备没有系统安装器");
        }
        context.startActivity(intent);
    }

    private HttpURLConnection open(URL url, String method) throws IOException {
        HttpURLConnection conn = (HttpURLConnection) url.openConnection();
        conn.setConnectTimeout(15_000);
        conn.setReadTimeout(30_000);
        conn.setRequestMethod(method);
        conn.setInstanceFollowRedirects(true);
        return conn;
    }

    private byte[] readLimited(InputStream in, int max) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[4096];
        int n;
        while ((n = in.read(buf)) >= 0) {
            if (out.size() + n > max) throw new IOException("内容超过大小限制");
            out.write(buf, 0, n);
        }
        return out.toByteArray();
    }

    private void emitProgress(long done, long total) {
        try {
            JSONObject data = new JSONObject()
                    .put("stage", "downloading")
                    .put("done", done)
                    .put("total", total)
                    .put("percent", (int) (done * 100 / Math.max(1, total)));
            events.emit(Events.APP_UPDATE, data);
        } catch (Exception ignored) {
        }
    }

    private static String hex(byte[] bytes) {
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) sb.append(String.format(Locale.ROOT, "%02x", b & 0xff));
        return sb.toString();
    }
}
