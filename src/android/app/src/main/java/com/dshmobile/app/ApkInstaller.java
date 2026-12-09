package com.dshmobile.app;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Build;
import android.util.Log;
import android.widget.Toast;

import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * v3 应用内安装 APK（docs/CONTRACT-v3.md 第八节）。
 *
 * 全部逻辑从 DshHost 拆出来，DshHost 只负责 JS 桥接与回调派发：
 *   1. Android 8.0+ 先检查「安装未知应用」授权，没有就跳到
 *      Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES(package:<包名>) 引导，并立刻回调 ok=false；
 *   2. 后台线程下载（自动带 X-Auth；url 自带 ?t= 或用 X-Auth 都行），
 *      下载中回调 window.onHostInstallProgress(requestId, received, total)；
 *   3. 校验：前 4 字节必须是 PK 03 04（zip/APK 魔数）、大小 > 0、与 Content-Length 一致；
 *   4. ApkFileProvider 生成 content://<包名>.files/<root>/<file>，
 *      API 29+ -> ACTION_VIEW + application/vnd.android.package-archive，
 *      API 26~28 -> ACTION_INSTALL_PACKAGE，带 FLAG_GRANT_READ_URI_PERMISSION；
 *   5. 拉起系统安装器成功 -> window.onHostInstall(requestId, true, "已打开系统安装器…")。
 *
 * 失败一律回调 ok=false + 明确文案；下载用 .part 临时文件，失败不会留下半截 APK。
 */
final class ApkInstaller {

    private static final String TAG = "DshInstall";

    /** 单个安装包上限 200MB */
    private static final long MAX_APK_BYTES = 200L * 1024 * 1024;
    private static final String APK_MIME = ApkFileProvider.MIME_APK;
    private static final int CONNECT_TIMEOUT_MS = 15000;
    private static final int READ_TIMEOUT_MS = 60000;

    /** 回调给 DshHost（由它 evalJs 到 WebView） */
    interface Host {
        /** window.onHostInstallProgress(requestId, received, total) */
        void installProgress(String requestId, long received, long total);

        /** window.onHostInstall(requestId, ok, text) */
        void installResult(String requestId, boolean ok, String text);

        /** 宿主是否已销毁（销毁后不再拉安装器） */
        boolean isReleased();
    }

    private final Activity activity;
    private final Context context;
    private final ExecutorService pool;
    private final Host host;

    private final AtomicBoolean busy = new AtomicBoolean(false);
    /** 上次成功下载的安装包：同一 url 直接复用，避免「去设置授权 -> 回来再点一次」重复下载 */
    private volatile String cachedUrl = null;
    private volatile File cachedFile = null;

    ApkInstaller(Activity activity, Context context, ExecutorService pool, Host host) {
        this.activity = activity;
        this.context = context;
        this.pool = pool;
        this.host = host;
    }

    // =================================================================
    // 入口
    // =================================================================

    void install(String url, String requestId) {
        final String u = url == null ? "" : url.trim();
        if (u.isEmpty()) {
            host.installResult(requestId, false, "安装包地址为空");
            return;
        }
        if (!u.startsWith("http://") && !u.startsWith("https://")) {
            host.installResult(requestId, false, "只支持 http/https 安装包地址");
            return;
        }
        if (!busy.compareAndSet(false, true)) {
            host.installResult(requestId, false, "正在下载上一个安装包，请稍候再试");
            return;
        }
        if (host.isReleased()) {
            busy.set(false);
            host.installResult(requestId, false, "宿主已释放");
            return;
        }
        // 先查授权再下载，避免下完几十 MB 才发现要跳设置页
        if (needsUnknownAppSources()) {
            busy.set(false);
            guideUnknownAppSources(requestId);
            return;
        }
        try {
            pool.execute(new Runnable() {
                @Override
                public void run() {
                    try {
                        doInstall(u, requestId);
                    } catch (Throwable t) {
                        Log.w(TAG, "installApk failed: " + u, t);
                        host.installResult(requestId, false, installError(t));
                    } finally {
                        busy.set(false);
                    }
                }
            });
        } catch (RejectedExecutionException ex) {
            busy.set(false);
            host.installResult(requestId, false, "executor rejected");
        }
    }

    /** 后台线程：复用缓存 / 下载 / 校验 / 拉起安装器 */
    private void doInstall(String url, String requestId) throws IOException {
        File apk = cachedApkFor(url);
        if (apk == null) {
            apk = download(url, requestId);
            cachedUrl = url;
            cachedFile = apk;
        } else {
            long len = apk.length();
            host.installProgress(requestId, len, len);
        }
        // 下载这几秒里权限可能被收回：拉起安装器前再查一次
        if (needsUnknownAppSources()) {
            guideUnknownAppSources(requestId);
            return;
        }
        Uri uri = ApkFileProvider.uriFor(context, apk);
        if (uri == null) {
            host.installResult(requestId, false, "安装包不在可分享的缓存目录里（"
                    + apk.getAbsolutePath() + "）");
            return;
        }
        launchInstaller(uri, apk, requestId);
    }

    private File cachedApkFor(String url) {
        File f = cachedFile;
        String u = cachedUrl;
        if (f == null || u == null || url == null || !u.equals(url)) return null;
        if (!f.isFile() || f.length() <= 0) return null;
        return f;
    }

    // =================================================================
    // 下载 + 校验
    // =================================================================

    private File download(String url, String requestId) throws IOException {
        File dir = apkDir();
        if (dir == null) throw new IOException("缓存目录不可用");
        if (!dir.isDirectory() && !dir.mkdirs() && !dir.isDirectory()) {
            throw new IOException("无法创建缓存目录：" + dir.getAbsolutePath());
        }
        HttpURLConnection conn = null;
        long total = -1;
        File part = null;
        File target = null;
        String token = token();
        try {
            String finalUrl = withTokenParam(url, token);
            conn = (HttpURLConnection) new URL(finalUrl).openConnection();
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(READ_TIMEOUT_MS);
            conn.setInstanceFollowRedirects(true);
            conn.setUseCaches(false);
            conn.setRequestProperty("Accept",
                    "application/vnd.android.package-archive, application/octet-stream, */*");
            conn.setRequestProperty("Accept-Encoding", "identity");
            conn.setRequestProperty("User-Agent", "DSHMobile/" + versionName() + " (Android)");
            // 契约支持 ?t= 与 X-Auth：两种都带上，怎么配都通
            if (token != null && !token.isEmpty()) conn.setRequestProperty("X-Auth", token);

            int status = conn.getResponseCode();
            if (status < 200 || status >= 300) {
                throw new IOException("HTTP " + status + "（安装包下载失败）");
            }
            total = conn.getContentLengthLong();
            if (total > MAX_APK_BYTES) throw new IOException("安装包太大：" + total + " 字节");

            String name = apkFileName(url);
            String cdName = fileNameFromDisposition(conn.getHeaderField("Content-Disposition"));
            if (cdName != null) {
                String safe = DshHost.sanitizeFileName(cdName);
                if (safe.toLowerCase(Locale.US).endsWith(".apk")) name = safe;
            }
            target = new File(dir, name);
            part = new File(dir, name + ".part");
            if (part.exists() && !part.delete()) {
                throw new IOException("无法清理旧的临时文件：" + part.getAbsolutePath());
            }

            host.installProgress(requestId, 0, total);
            InputStream in = conn.getInputStream();
            if (in == null) throw new IOException("响应为空");
            OutputStream out = new FileOutputStream(part);
            try {
                byte[] head = new byte[4];
                int hn = readFully(in, head);
                if (hn < 4 || head[0] != 80 || head[1] != 75 || head[2] != 3 || head[3] != 4) {
                    throw new IOException("不是有效的 APK/ZIP：前 4 字节不是 PK 03 04");
                }
                out.write(head, 0, hn);
                long received = hn;
                byte[] buf = new byte[64 * 1024];
                long lastTick = 0;
                int n;
                while ((n = in.read(buf)) > 0) {
                    out.write(buf, 0, n);
                    received += n;
                    if (received > MAX_APK_BYTES) throw new IOException("安装包太大：超过 200MB");
                    long now = System.currentTimeMillis();
                    if (now - lastTick > 250 || (total > 0 && received >= total)) {
                        lastTick = now;
                        host.installProgress(requestId, received, total);
                    }
                }
                out.flush();
            } finally {
                try { out.close(); } catch (Throwable ignored) { }
                try { in.close(); } catch (Throwable ignored) { }
            }
        } finally {
            if (conn != null) {
                try { conn.disconnect(); } catch (Throwable ignored) { }
            }
        }

        if (part == null || target == null) throw new IOException("下载失败");
        long len = part.length();
        if (len <= 0) {
            part.delete();
            throw new IOException("下载到的安装包为空");
        }
        if (total > 0 && len != total) {
            part.delete();
            throw new IOException("下载不完整：" + len + "/" + total + " 字节");
        }
        if (target.exists() && !target.delete()) Log.i(TAG, "旧安装包删不掉: " + target.getAbsolutePath());
        if (!part.renameTo(target)) {
            copyFile(part, target);
            part.delete();
        }
        cleanupOldApks(dir, target);
        host.installProgress(requestId, len, len);
        Log.i(TAG, "apk downloaded: " + target.getAbsolutePath() + " (" + len + " bytes)");
        return target;
    }

    /** cache/apk 或 external-cache/apk（与 res/xml/file_paths.xml 白名单一致） */
    private File apkDir() {
        File base = null;
        try { base = context.getExternalCacheDir(); } catch (Throwable ignored) { }
        if (base == null) {
            try { base = context.getCacheDir(); } catch (Throwable ignored) { }
        }
        return base == null ? null : new File(base, "apk");
    }

    /** URL 末段是 .apk 就用它，否则给稳定默认名（随后可被 Content-Disposition 覆盖） */
    private static String apkFileName(String url) {
        String name = "dsh-mobile-update.apk";
        try {
            String last = Uri.parse(url).getLastPathSegment();
            if (last != null && last.toLowerCase(Locale.US).endsWith(".apk")) {
                name = DshHost.sanitizeFileName(last);
            }
        } catch (Throwable ignored) { }
        if (!name.toLowerCase(Locale.US).endsWith(".apk")) name = name + ".apk";
        return name;
    }

    /** 解析 Content-Disposition: attachment; filename=xxx.apk 里的文件名 */
    private static String fileNameFromDisposition(String cd) {
        if (cd == null) return null;
        int i = cd.toLowerCase(Locale.US).indexOf("filename=");
        if (i < 0) return null;
        String s = cd.substring(i + 9).trim();
        if (s.startsWith("\"")) {
            int end = s.indexOf(34, 1);
            if (end > 0) s = s.substring(1, end);
        } else {
            int semi = s.indexOf(59);
            if (semi > 0) s = s.substring(0, semi);
        }
        s = s.trim();
        return s.isEmpty() ? null : s;
    }

    /** url 里没有 t= 时把 token 补成查询参数（bridge 同时支持 ?t= 和 X-Auth） */
    private static String withTokenParam(String url, String token) {
        if (url == null || token == null || token.isEmpty()) return url;
        if (url.contains("t=") || url.contains("token=")) return url;
        try {
            String v = java.net.URLEncoder.encode(token, "UTF-8");
            return url + (url.contains("?") ? "&" : "?") + "t=" + v;
        } catch (Throwable t) {
            return url;
        }
    }

    /** 只留最新一个安装包，避免缓存目录无限增长 */
    private static void cleanupOldApks(File dir, File keep) {
        try {
            File[] all = dir.listFiles();
            if (all == null) return;
            String keepPath = keep.getCanonicalPath();
            for (File f : all) {
                if (f == null || !f.isFile()) continue;
                String lower = f.getName().toLowerCase(Locale.US);
                if (!lower.endsWith(".apk") && !lower.endsWith(".apk.part")) continue;
                if (f.getCanonicalPath().equals(keepPath)) continue;
                if (!f.delete()) Log.i(TAG, "旧安装包删不掉: " + f.getAbsolutePath());
            }
        } catch (Throwable t) {
            Log.i(TAG, "cleanup old apks skipped: " + t);
        }
    }

    private static void copyFile(File from, File to) throws IOException {
        InputStream in = new FileInputStream(from);
        try {
            OutputStream out = new FileOutputStream(to);
            try {
                byte[] buf = new byte[64 * 1024];
                int n;
                while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
                out.flush();
            } finally {
                try { out.close(); } catch (Throwable ignored) { }
            }
        } finally {
            try { in.close(); } catch (Throwable ignored) { }
        }
    }

    private static int readFully(InputStream in, byte[] buf) throws IOException {
        int off = 0;
        while (off < buf.length) {
            int n = in.read(buf, off, buf.length - off);
            if (n < 0) break;
            off += n;
        }
        return off;
    }

    // =================================================================
    // 权限 / 安装器
    // =================================================================

    /** 8.0+：需要用户在系统设置里允许本应用「安装未知应用」 */
    boolean needsUnknownAppSources() {
        if (Build.VERSION.SDK_INT < 26) return false;
        try {
            return !context.getPackageManager().canRequestPackageInstalls();
        } catch (Throwable t) {
            return false;
        }
    }

    /** 引导到「安装未知应用」授权页，并明确告诉 UI：先授权，回来再点一次 */
    private void guideUnknownAppSources(final String requestId) {
        host.installResult(requestId, false, "未授予『安装未知应用』权限：已打开设置页，请允许「"
                + appLabel() + "」安装应用，返回后再点一次安装");
        mainThread(new Runnable() {
            @Override
            public void run() {
                Intent intent = new Intent(android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES);
                intent.setData(Uri.parse("package:" + context.getPackageName()));
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                if (tryStart(intent)) return;
                Intent fallback = new Intent(android.provider.Settings.ACTION_SECURITY_SETTINGS);
                fallback.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                if (tryStart(fallback)) return;
                toast("请到系统设置 -> 应用 -> 特殊权限里允许本应用安装应用");
            }
        });
    }

    /** 主线程拉起系统安装器；成功/失败都回调 JS */
    private void launchInstaller(final Uri uri, final File apk, final String requestId) {
        mainThread(new Runnable() {
            @Override
            public void run() {
                if (host.isReleased()) {
                    host.installResult(requestId, false, "宿主已释放");
                    return;
                }
                Intent intent = buildInstallIntent(uri);
                String err = null;
                boolean started = false;
                if (activity != null && !activity.isFinishing()) {
                    try {
                        activity.startActivity(intent);
                        started = true;
                    } catch (Throwable t) {
                        err = describe(t);
                        Log.w(TAG, "activity.startActivity(install) failed", t);
                    }
                }
                if (!started) {
                    try {
                        context.startActivity(intent);
                        started = true;
                    } catch (Throwable t) {
                        err = describe(t);
                        Log.w(TAG, "context.startActivity(install) failed", t);
                    }
                }
                if (started) {
                    host.installResult(requestId, true, "已打开系统安装器：" + apk.getName()
                            + "，请按提示完成安装");
                } else {
                    host.installResult(requestId, false, "无法打开系统安装器"
                            + (err == null ? "" : "（" + err + "）"));
                }
            }
        });
    }

    /** API 29+ 用 ACTION_VIEW + APK MIME；API 26~28 用旧的 ACTION_INSTALL_PACKAGE */
    private static Intent buildInstallIntent(Uri uri) {
        Intent intent;
        if (Build.VERSION.SDK_INT >= 29) {
            intent = new Intent(Intent.ACTION_VIEW);
            intent.setDataAndType(uri, APK_MIME);
        } else {
            intent = new Intent(Intent.ACTION_INSTALL_PACKAGE);
            intent.setData(uri);
        }
        // content:// 必须显式授予读权限，否则安装器（另一个 UID）打不开
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        return intent;
    }

    // =================================================================
    // 工具
    // =================================================================

    /** getVersionInfo()：{versionName,versionCode,packageName,sdkInt,...} */
    String versionInfo() {
        try {
            JSONObject o = new JSONObject();
            String pkg = context.getPackageName();
            android.content.pm.PackageInfo pi = context.getPackageManager().getPackageInfo(pkg, 0);
            long code = (Build.VERSION.SDK_INT >= 28) ? pi.getLongVersionCode() : pi.versionCode;
            o.put("versionName", pi.versionName == null ? "" : pi.versionName);
            o.put("versionCode", code);
            o.put("packageName", pkg);
            o.put("sdkInt", Build.VERSION.SDK_INT);
            o.put("canInstallPackages", !needsUnknownAppSources());
            o.put("apkProviderAuthority", ApkFileProvider.authority(context));
            return o.toString();
        } catch (Throwable t) {
            Log.w(TAG, "getVersionInfo failed", t);
            return "{}";
        }
    }

    private String versionName() {
        try {
            String pkg = context.getPackageName();
            android.content.pm.PackageInfo pi = context.getPackageManager().getPackageInfo(pkg, 0);
            return pi.versionName == null ? "1.0.0" : pi.versionName;
        } catch (Throwable t) {
            return "1.0.0";
        }
    }

    private String token() {
        try {
            SharedPreferences p = DshHost.prefs(context);
            return p.getString(DshHost.K_TOKEN, "");
        } catch (Throwable t) {
            return "";
        }
    }

    private String appLabel() {
        try {
            android.content.pm.ApplicationInfo ai = context.getApplicationInfo();
            CharSequence label = context.getPackageManager().getApplicationLabel(ai);
            if (label != null && label.length() > 0) return label.toString();
        } catch (Throwable ignored) { }
        return "DSH 手机端";
    }

    private boolean tryStart(Intent intent) {
        try {
            if (activity != null && !activity.isFinishing()) {
                activity.startActivity(intent);
            } else {
                context.startActivity(intent);
            }
            return true;
        } catch (Throwable t) {
            Log.w(TAG, "startActivity failed: " + intent, t);
            return false;
        }
    }

    private void mainThread(Runnable r) {
        if (android.os.Looper.myLooper() == android.os.Looper.getMainLooper()) {
            r.run();
        } else {
            new android.os.Handler(android.os.Looper.getMainLooper()).post(r);
        }
    }

    private void toast(final String text) {
        mainThread(new Runnable() {
            @Override
            public void run() {
                try {
                    Toast.makeText(context, text, Toast.LENGTH_LONG).show();
                } catch (Throwable ignored) { }
            }
        });
    }

    private static String describe(Throwable t) {
        String msg = t.getMessage();
        return t.getClass().getSimpleName() + (msg == null || msg.isEmpty() ? "" : ": " + msg);
    }

    private static String installError(Throwable t) {
        String msg = describe(t);
        if (msg.contains("前 4 字节")) return "下载到的文件不是 APK：" + msg;
        return "安装失败：" + msg;
    }
}
