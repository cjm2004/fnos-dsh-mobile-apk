package com.dshmobile.app;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.content.res.XmlResourceParser;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;
import android.util.Log;

import org.xmlpull.v1.XmlPullParser;

import java.io.File;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/**
 * 极简 FileProvider（无 Gradle / 不带 androidx，仅用系统 API 实现）。
 *
 * Android 7.0 起禁止把 file:// Uri 传给别的 App（FileUriExposedException），
 * 所以 DshHost.installApk 把下载好的 APK 通过 content:// 交给系统安装器：
 *   content://<包名>.files/apk_external_cache/dsh-mobile-1.4.0.apk
 * 配合 Intent 上的 FLAG_GRANT_READ_URI_PERMISSION，安装器（另一个 UID）就有临时读权限。
 *
 * 可分享的目录严格来自 res/xml/file_paths.xml：
 *   cache-path / external-cache-path / files-path 的 apk/ 子目录（见 file_paths.xml）。
 * 解析失败时退回内置默认（cache/apk 与 external-cache/apk），保证安装流程不会因为资源问题挂掉。
 *
 * 只读：insert/update/delete 一律不支持。
 */
public class ApkFileProvider extends ContentProvider {

    private static final String TAG = "DshApkFiles";
    /** Manifest 里 authorities = 包名 + 这个后缀 */
    public static final String AUTHORITY_SUFFIX = ".files";
    public static final String MIME_APK = "application/vnd.android.package-archive";
    private static final String MIME_BINARY = "application/octet-stream";

    /** 一条可分享目录：name 是 Uri 的第一段，dir 是真实目录 */
    private static final class Root {
        final String name;
        final File dir;

        Root(String name, File dir) {
            this.name = name;
            this.dir = dir;
        }
    }

    private Context appCtx;

    public ApkFileProvider() { }

    public static String authority(Context c) {
        return c.getPackageName() + AUTHORITY_SUFFIX;
    }

    @Override
    public boolean onCreate() {
        Context c = getContext();
        appCtx = (c == null) ? null : c.getApplicationContext();
        // 预热一次，尽早暴露 file_paths.xml 的解析问题（只记日志，不阻塞）
        if (appCtx != null) {
            List<Root> roots = loadRoots(appCtx);
            Log.i(TAG, "provider ready, roots=" + roots.size() + " authority=" + authority(appCtx));
        }
        return true;
    }

    // =================================================================
    // 目录白名单（res/xml/file_paths.xml）
    // =================================================================

    private static List<Root> loadRoots(Context c) {
        ArrayList<Root> out = new ArrayList<>();
        if (c == null) return out;
        XmlResourceParser p = null;
        try {
            p = c.getResources().getXml(R.xml.file_paths);
            int ev;
            while ((ev = p.next()) != XmlPullParser.END_DOCUMENT) {
                if (ev != XmlPullParser.START_TAG) continue;
                String tag = p.getName();
                if (tag == null) continue;
                File base = baseFor(c, tag);
                if (base == null) continue;
                String nameAttr = p.getAttributeValue(null, "name");
                String pathAttr = p.getAttributeValue(null, "path");
                File dir = (pathAttr == null || pathAttr.isEmpty()) ? base : new File(base, pathAttr);
                out.add(new Root((nameAttr == null || nameAttr.isEmpty()) ? tag : nameAttr, dir));
            }
        } catch (Throwable t) {
            Log.w(TAG, "读取 file_paths.xml 失败，退回内置默认目录", t);
        } finally {
            if (p != null) {
                try { p.close(); } catch (Throwable ignored) { }
            }
        }
        if (out.isEmpty()) {
            File cache = safeCacheDir(c);
            if (cache != null) out.add(new Root("apk_cache", new File(cache, "apk")));
            File ext = safeExternalCacheDir(c);
            if (ext != null) out.add(new Root("apk_external_cache", new File(ext, "apk")));
        }
        return out;
    }

    private static File baseFor(Context c, String tag) {
        if ("cache-path".equals(tag)) return safeCacheDir(c);
        if ("external-cache-path".equals(tag)) return safeExternalCacheDir(c);
        if ("files-path".equals(tag)) {
            try { return c.getFilesDir(); } catch (Throwable t) { return null; }
        }
        if ("external-files-path".equals(tag)) {
            try { return c.getExternalFilesDir(null); } catch (Throwable t) { return null; }
        }
        // 其余 tag（external-media-path / external-path / ...）不支持：只暴露应用私有目录，最小权限
        return null;
    }

    private static File safeCacheDir(Context c) {
        try { return c.getCacheDir(); } catch (Throwable t) { return null; }
    }

    private static File safeExternalCacheDir(Context c) {
        try { return c.getExternalCacheDir(); } catch (Throwable t) { return null; }
    }

    // =================================================================
    // File -> content://（DshHost 用）
    // =================================================================

    /** 把白名单目录里的文件转成 content:// Uri；不在白名单里返回 null */
    public static Uri uriFor(Context c, File file) {
        if (c == null || file == null) return null;
        String canonical;
        try {
            canonical = file.getCanonicalPath();
        } catch (IOException e) {
            canonical = file.getAbsolutePath();
        }
        for (Root r : loadRoots(c)) {
            String base;
            try {
                base = r.dir.getCanonicalPath();
            } catch (IOException e) {
                continue;
            }
            if (canonical.equals(base)) continue;              // 目录本身不给访问
            if (!canonical.startsWith(base + File.separator)) continue;
            String rel = canonical.substring(base.length() + 1);
            Uri.Builder b = new Uri.Builder()
                    .scheme("content")
                    .authority(authority(c))
                    .appendPath(r.name);
            for (String seg : rel.split("/")) {
                if (seg != null && !seg.isEmpty()) b.appendPath(seg);
            }
            return b.build();
        }
        Log.w(TAG, "文件不在允许分享的目录里: " + canonical);
        return null;
    }

    /** content:// -> File（严格规范化 + 目录前缀校验，防 ../ 穿越） */
    private File resolveFile(Uri uri) {
        Context c = getContext();
        if (c == null || uri == null) return null;
        List<String> segs = uri.getPathSegments();
        if (segs == null || segs.size() < 2) return null;
        String rootName = segs.get(0);
        Root root = null;
        for (Root r : loadRoots(c)) {
            if (r.name.equals(rootName)) {
                root = r;
                break;
            }
        }
        if (root == null) return null;
        File f = root.dir;
        for (int i = 1; i < segs.size(); i++) {
            String seg = segs.get(i);
            if (seg == null || seg.isEmpty()) return null;
            if (seg.contains("..") || seg.contains("/") || seg.contains("\\")) return null;
            f = new File(f, seg);
        }
        try {
            String base = root.dir.getCanonicalPath();
            String canonical = f.getCanonicalPath();
            if (canonical.equals(base)) return null;
            if (!canonical.startsWith(base + File.separator)) return null;
            return new File(canonical);
        } catch (IOException e) {
            return null;
        }
    }

    // =================================================================
    // ContentProvider 实现
    // =================================================================

    @Override
    public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        if (mode != null && mode.contains("w")) {
            throw new FileNotFoundException("只读 provider: " + uri);
        }
        File f = resolveFile(uri);
        if (f == null) throw new FileNotFoundException("未授权的路径: " + uri);
        if (!f.isFile() || !f.exists()) throw new FileNotFoundException("文件不存在: " + uri);
        return ParcelFileDescriptor.open(f, ParcelFileDescriptor.MODE_READ_ONLY);
    }

    @Override
    public String getType(Uri uri) {
        String last = uri == null ? null : uri.getLastPathSegment();
        if (last != null && last.toLowerCase(Locale.US).endsWith(".apk")) return MIME_APK;
        return MIME_BINARY;
    }

    @Override
    public Cursor query(Uri uri, String[] projection, String selection, String[] selectionArgs,
                        String sortOrder) {
        File f = resolveFile(uri);
        if (f == null || !f.isFile()) return null;
        String[] cols = (projection != null && projection.length > 0) ? projection
                : new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE};
        MatrixCursor cursor = new MatrixCursor(cols, 1);
        Object[] row = new Object[cols.length];
        for (int i = 0; i < cols.length; i++) {
            String col = cols[i];
            if (OpenableColumns.DISPLAY_NAME.equals(col)) row[i] = f.getName();
            else if (OpenableColumns.SIZE.equals(col)) row[i] = f.length();
            else row[i] = null;
        }
        cursor.addRow(row);
        return cursor;
    }

    @Override
    public Uri insert(Uri uri, ContentValues values) {
        throw new UnsupportedOperationException("只读 provider: " + uri);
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
