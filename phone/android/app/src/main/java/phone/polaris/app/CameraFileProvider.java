package phone.polaris.app;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;

import java.io.File;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.util.List;
import java.util.Locale;

/**
 * 私有文件出口：把应用缓存目录里的一个子目录以 content:// 的形式借给相机/系统安装器
 * （系统相机只接受 content:// 地址，不接受别人的 file:// 路径）。
 * 只有本应用主动授权出去的那个文件能被打开；对外导出是关着的，拿不到授权谁也打不开。
 */
public class CameraFileProvider extends ContentProvider {
    static final String AUTHORITY = "phone.polaris.app.files";

    /** 只认 content://…/目录名/文件名 这一种形状，两段都不允许夹带路径。rec 指向私有录屏目录，其余指向 cache 子目录。 */
    private File resolve(Uri uri) {
        List<String> seg = uri.getPathSegments();
        if (seg == null || seg.size() != 2) return null;
        if (!seg.get(0).matches("[a-z]{1,32}") || !seg.get(1).matches("[A-Za-z0-9._-]{1,128}")) return null;
        File dir = "rec".equals(seg.get(0))
                ? new File(getContext().getFilesDir(), "recordings")
                : new File(getContext().getCacheDir(), seg.get(0));
        File file = new File(dir, seg.get(1));
        try {
            if (!file.getCanonicalPath().startsWith(dir.getCanonicalPath() + File.separator)) return null;
        } catch (IOException e) {
            return null;
        }
        return file;
    }

    @Override
    public boolean onCreate() {
        return true;
    }

    @Override
    public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        File f = resolve(uri);
        if (f == null) throw new FileNotFoundException("不支持的文件地址");
        File parent = f.getParentFile();
        if (parent != null && !parent.isDirectory() && !parent.mkdirs()) throw new FileNotFoundException("建不了目录");
        try {
            if (!f.exists() && !f.createNewFile()) throw new FileNotFoundException("建不了文件");
        } catch (IOException e) {
            throw new FileNotFoundException("建不了文件");
        }
        return ParcelFileDescriptor.open(f, ParcelFileDescriptor.parseMode(mode));
    }

    @Override
    public String getType(Uri uri) {
        File f = resolve(uri);
        if (f == null) return "application/octet-stream";
        String n = f.getName().toLowerCase(Locale.ROOT);
        if (n.endsWith(".jpg") || n.endsWith(".jpeg")) return "image/jpeg";
        if (n.endsWith(".mp4")) return "video/mp4";
        if (n.endsWith(".srt")) return "application/x-subrip";
        if (n.endsWith(".apk")) return "application/vnd.android.package-archive";
        return "application/octet-stream";
    }

    @Override
    public Cursor query(Uri uri, String[] projection, String selection, String[] selectionArgs, String sortOrder) {
        File f = resolve(uri);
        if (f == null) return null;
        String[] cols = projection == null ? new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE} : projection;
        Object[] row = new Object[cols.length];
        for (int i = 0; i < cols.length; i++) {
            String c = cols[i];
            row[i] = OpenableColumns.DISPLAY_NAME.equals(c) ? f.getName() : OpenableColumns.SIZE.equals(c) ? f.length() : null;
        }
        MatrixCursor cursor = new MatrixCursor(cols, 1);
        cursor.addRow(row);
        return cursor;
    }

    // 这个出口只用来写照片，不提供增删改

    @Override
    public Uri insert(Uri uri, ContentValues values) {
        return null;
    }

    @Override
    public int delete(Uri uri, String selection, String[] selectionArgs) {
        return 0;
    }

    @Override
    public int update(Uri uri, ContentValues values, String selection, String[] selectionArgs) {
        return 0;
    }
}
