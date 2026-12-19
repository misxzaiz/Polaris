package phone.polaris.app;

import android.content.ContentResolver;
import android.content.Context;
import android.database.Cursor;
import android.net.Uri;
import android.provider.OpenableColumns;
import android.util.Log;
import android.webkit.MimeTypeMap;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.security.SecureRandom;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;

/**
 * 暂存「要交给页面的文件」：别的应用分享进来的、自己拍下来的。
 * 文件放在应用私有的缓存目录里，页面凭随机编号取回（GET /~file/编号），取不到就是被系统清理了。
 */
final class ShareFiles {
    private static final String TAG = "PolarisFiles";
    private static final long MAX_FILE_BYTES = 100L * 1024 * 1024;
    private static final SecureRandom RANDOM = new SecureRandom();

    private final ContentResolver resolver;
    private final File dir;
    private final Map<String, File> files = new HashMap<>();

    ShareFiles(Context context) {
        resolver = context.getContentResolver();
        dir = new File(context.getCacheDir(), "shared");
    }

    /** 每次启动、每次收到新分享时调用：上一批没人要的文件删掉。 */
    void reset() {
        synchronized (this) {
            files.clear();
            deleteAll(dir);
        }
    }

    private static void deleteAll(File d) {
        File[] list = d.listFiles();
        if (list == null) return;
        for (File f : list) {
            if (f.isDirectory()) deleteAll(f);
            if (!f.delete()) Log.w(TAG, "删不掉缓存文件：" + f);
        }
    }

    synchronized File get(String id) {
        return files.get(id);
    }

    /**
     * 登记一个已经落在缓存目录里的文件，返回页面能看懂的条目：{ name, url, mime, size }。
     * name 给人看（保留原名），缓存里的实际文件名只是为了不撞名。
     */
    JSONObject register(File file, String name, String mime) throws JSONException {
        String id;
        synchronized (this) {
            do {
                id = randomId();
            } while (files.containsKey(id));
            files.put(id, file);
        }
        return new JSONObject()
                .put("name", name)
                .put("url", "/~file/" + id)
                .put("mime", mime == null ? "application/octet-stream" : mime)
                .put("size", file.length());
    }

    /**
     * 把别的应用交给我们的内容复制进私有缓存。对方给的读取权限只在这一次有效，所以要马上复制。
     * 复制不了（对方不给读、太大、是空的）时返回 null。
     */
    JSONObject copy(Uri uri) {
        String original = displayName(uri);
        String mime = resolver.getType(uri);
        File target = new File(dir, "share-" + randomId() + extensionOf(original, mime));
        try {
            if (!dir.isDirectory() && !dir.mkdirs()) return null;
            try (InputStream in = resolver.openInputStream(uri); OutputStream out = new FileOutputStream(target)) {
                if (in == null) return null;
                byte[] buf = new byte[32 * 1024];
                long total = 0;
                int n;
                while ((n = in.read(buf)) >= 0) {
                    total += n;
                    if (total > MAX_FILE_BYTES) {
                        Log.w(TAG, "分享进来的文件太大，放弃：" + original);
                        target.delete();
                        return null;
                    }
                    out.write(buf, 0, n);
                }
                if (total == 0) {
                    target.delete();
                    return null;
                }
            }
        } catch (Exception e) {
            Log.w(TAG, "读取分享内容失败：" + uri, e);
            target.delete();
            return null;
        }
        try {
            return register(target, safeName(original), mime);
        } catch (JSONException impossible) {
            return null;
        }
    }

    private String displayName(Uri uri) {
        Cursor c = null;
        try {
            c = resolver.query(uri, new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null);
            if (c != null && c.moveToFirst() && !c.isNull(0)) return c.getString(0);
        } catch (Exception e) {
            // 有的提供方不支持查询，用下面的兜底
        } finally {
            if (c != null) c.close();
        }
        String last = uri.getLastPathSegment();
        return last == null || last.isEmpty() ? "文件" : last;
    }

    /** 去掉路径分隔符和控制字符，名字里不能夹带路径。 */
    private static String safeName(String name) {
        String s = name == null ? "" : name.replaceAll("[\\p{Cntrl}/\\\\]", "_").trim();
        if (s.isEmpty()) return "文件";
        return s.length() > 200 ? s.substring(s.length() - 200) : s;
    }

    private static String extensionOf(String name, String mime) {
        int dot = name == null ? -1 : name.lastIndexOf('.');
        if (dot >= 0 && dot < name.length() - 1 && name.length() - dot <= 16) {
            String ext = name.substring(dot).toLowerCase(Locale.ROOT).replaceAll("[^a-z0-9.]", "");
            if (ext.length() > 1) return ext;
        }
        // 名字里没有扩展名时按类型补一个
        if (mime == null) return "";
        switch (mime.toLowerCase(Locale.ROOT)) {
            case "image/jpeg": return ".jpg";
            case "image/png": return ".png";
            case "image/webp": return ".webp";
            case "image/gif": return ".gif";
            case "audio/mpeg": return ".mp3";
            case "video/mp4": return ".mp4";
            case "application/pdf": return ".pdf";
            case "text/plain": return ".txt";
            case "text/csv": return ".csv";
            case "application/json": return ".json";
            default: {
                String e = MimeTypeMap.getSingleton().getExtensionFromMimeType(mime);
                return e == null ? "" : "." + e;
            }
        }
    }

    static String randomId() {
        byte[] raw = new byte[12];
        RANDOM.nextBytes(raw);
        StringBuilder sb = new StringBuilder(24);
        for (byte b : raw) sb.append(String.format(Locale.ROOT, "%02x", b & 0xff));
        return sb.toString();
    }
}
