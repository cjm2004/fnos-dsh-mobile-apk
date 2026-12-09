package com.dshmobile.app;

import android.Manifest;
import android.app.Activity;
import android.app.DownloadManager;
import android.app.NotificationManager;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.os.VibratorManager;
import android.util.Base64;
import android.util.Log;
import android.webkit.JavascriptInterface;
import android.webkit.MimeTypeMap;
import android.webkit.WebView;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Iterator;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadFactory;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * 注入到 WebView 的原生桥：window.DshHost。
 *
 * 契约接口（docs/CONTRACT.md 第 3 节）：
 *   getConfig() / saveConfig(json) / httpRequest(method,url,body,requestId)
 *   startMonitor() / stopMonitor() / isMonitorRunning() / toast(text) / vibrate()
 *   openExternal(url) / getAppInfo() / replyFromNotification(sessionId,text)
 * 额外扩展：
 *   httpRequestEx(method,url,body,headersJson,requestId)  自定义请求头
 *   httpRequestExT(method,url,body,headersJson,requestId,timeoutMs)  自定义读超时
 *   log(text) / clearNotifications() / isNetworkAvailable()
 * v2 新增：
 *   download(url,fileName,requestId)     系统 DownloadManager 下载（自动带 X-Auth）
 *                                        回调 window.onHostDownload(requestId,ok,text)
 *   copy(text)                           复制到剪贴板
 *   pickFile(accept,multiple,requestId)  原生文件选择器（读 <=12MB）
 *                                        回调 window.onHostFilePick(requestId,[{name,mime,base64,size}])
 * v3 新增：
 *   installApk(url,requestId)            应用内安装 APK：后台下载 -> 校验 ZIP 头 -> ApkFileProvider
 *                                        生成 content://<包名>.files/... -> 拉起系统安装器
 *                                        （API<29 用 ACTION_INSTALL_PACKAGE，API>=29 用 ACTION_VIEW）；
 *                                        未授予「安装未知应用」时先引导到系统设置页。
 *                                        回调 window.onHostInstall(requestId,ok,text)
 *                                             window.onHostInstallProgress(requestId,received,total)
 *   getVersionInfo()                     {versionName,versionCode,packageName,sdkInt,canInstallPackages,
 *                                         apkProviderAuthority}，UI 用来对比 /m/version
 *
 * 所有回调都 post 到 WebView 所在的 UI 线程，然后 evaluateJavascript。
 */
public class DshHost {

    private static final String TAG = "DshHost";

    // ---- SharedPreferences（配置） ----
    public static final String PREFS = "dsh_config";
    public static final String K_SERVER_URL = "serverUrl";
    public static final String K_TOKEN = "token";
    public static final String K_NOTIFY = "notifyEnabled";
    public static final String K_POLL = "pollSeconds";
    public static final String K_THEME = "theme";
    /** 前端整份配置 JSON（v1.7.1 起，用于持久化主题色/主题模式等前端字段） */
    public static final String K_CONFIG_JSON = "config_json";

    /** 默认 Bridge 地址（可在设置页修改） */
    public static final String DEFAULT_SERVER_URL = "http://192.168.2.240:18765";
    public static final int DEFAULT_POLL_SECONDS = 15;
    public static final int CONNECT_TIMEOUT_MS = 10000;
    public static final int READ_TIMEOUT_MS = 15000;
    /** 大 body（附件上传）单独放宽读超时，避免服务端处理慢就超时 */
    public static final int UPLOAD_READ_TIMEOUT_MS = 120000;
    /** POST body 上限：32MB（base64 附件 ~16MB 解码前） */
    public static final int MAX_BODY_BYTES = 32 * 1024 * 1024;
    /** 超过这个长度的 body 视为"上传"，使用 UPLOAD_READ_TIMEOUT_MS */
    private static final int LARGE_BODY_THRESHOLD = 1024 * 1024;
    /** pickFile 单次读取上限 12MB */
    private static final long MAX_PICK_BYTES = 12L * 1024 * 1024;

    private final Activity activity;
    private final Context context;
    private final WebView webView;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService pool;
    private volatile boolean released = false;
    /** API 28 及以下：等 WRITE_EXTERNAL_STORAGE 权限的下载任务 */
    private final List<PendingDownload> storageGated = new CopyOnWriteArrayList<>();
    /** v3：应用内安装 APK 的全部逻辑（下载/校验/FileProvider/安装器） */
    private final ApkInstaller installer;

    /** 一次等待存储权限的下载请求 */
    private static final class PendingDownload {
        final String url;
        final String name;
        final String requestId;

        PendingDownload(String url, String name, String requestId) {
            this.url = url;
            this.name = name;
            this.requestId = requestId;
        }
    }

    public DshHost(Activity activity, WebView webView) {
        this.activity = activity;
        this.context = activity.getApplicationContext();
        this.webView = webView;
        final AtomicInteger seq = new AtomicInteger(1);
        this.pool = Executors.newFixedThreadPool(4, new ThreadFactory() {
            @Override
            public Thread newThread(Runnable r) {
                Thread t = new Thread(r, "dsh-http-" + seq.getAndIncrement());
                t.setDaemon(true);
                return t;
            }
        });
        this.installer = new ApkInstaller(activity, this.context, pool, new ApkInstaller.Host() {
            @Override
            public void installProgress(String requestId, long received, long total) {
                dispatchInstallProgress(requestId, received, total);
            }

            @Override
            public void installResult(String requestId, boolean ok, String text) {
                dispatchInstall(requestId, ok, text);
            }

            @Override
            public boolean isReleased() {
                return released;
            }
        });
    }

    public static SharedPreferences prefs(Context c) {
        return c.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    // =====================================================================
    // 配置
    // =====================================================================

    @JavascriptInterface
    public String getConfig() {
        try {
            SharedPreferences p = prefs(context);
            /* 整包优先：v1.7.1 起 saveConfig 会把前端整份 JSON 落盘，
             * 这样 themeColor / themeMode / showSubagents 等前端字段都能持久化。
             * 老数据（没有整包）继续用白名单字段兜底，保证向后兼容。 */
            JSONObject o = new JSONObject();
            String blob = p.getString(K_CONFIG_JSON, "");
            if (blob != null && blob.length() > 1) {
                try { o = new JSONObject(blob); } catch (Throwable ignored) { o = new JSONObject(); }
            }
            if (!o.has(K_SERVER_URL)) o.put(K_SERVER_URL, p.getString(K_SERVER_URL, DEFAULT_SERVER_URL));
            if (!o.has(K_TOKEN)) o.put(K_TOKEN, p.getString(K_TOKEN, ""));
            if (!o.has(K_NOTIFY)) o.put(K_NOTIFY, p.getBoolean(K_NOTIFY, true));
            if (!o.has(K_POLL)) o.put(K_POLL, p.getInt(K_POLL, DEFAULT_POLL_SECONDS));
            if (!o.has(K_THEME)) o.put(K_THEME, p.getString(K_THEME, "dark"));
            o.put("monitorRunning", MonitorService.isRunning());
            o.put("versionName", appVersionName());
            return o.toString();
        } catch (Throwable t) {
            Log.w(TAG, "getConfig failed", t);
            return "{}";
        }
    }

    @JavascriptInterface
    public void saveConfig(String jsonString) {
        if (jsonString == null) return;
        try {
            JSONObject o = new JSONObject(jsonString);
            SharedPreferences.Editor e = prefs(context).edit();
            /* 整包保存：前端配置里的非白名单字段（主题色/主题模式等）不能丢 */
            e.putString(K_CONFIG_JSON, jsonString);
            if (o.has(K_SERVER_URL)) {
                String url = o.optString(K_SERVER_URL, "").trim();
                e.putString(K_SERVER_URL, url);
            }
            if (o.has(K_TOKEN)) e.putString(K_TOKEN, o.optString(K_TOKEN, "").trim());
            if (o.has(K_NOTIFY)) e.putBoolean(K_NOTIFY, o.optBoolean(K_NOTIFY, true));
            if (o.has(K_POLL)) {
                int secs = o.optInt(K_POLL, DEFAULT_POLL_SECONDS);
                if (secs < 5) secs = 5;
                if (secs > 3600) secs = 3600;
                e.putInt(K_POLL, secs);
            }
            if (o.has(K_THEME)) e.putString(K_THEME, o.optString(K_THEME, "dark"));
            e.apply();
        } catch (Throwable t) {
            Log.w(TAG, "saveConfig failed: " + jsonString, t);
        }
    }

    // =====================================================================
    // HTTP（异步 + 线程池，结果回调 window.onHostHttp(requestId, status, body)）
    // =====================================================================

    @JavascriptInterface
    public void httpRequest(String method, String url, String body, String requestId) {
        doHttpRequest(method, url, body, null, requestId, 0);
    }

    /** httpRequestEx 的别名，语义相同，便于 UI 侧按名字区分 */
    @JavascriptInterface
    public void httpRequestWithHeaders(String method, String url, String body,
                                       String headersJson, String requestId) {
        doHttpRequest(method, url, body, headersJson, requestId, 0);
    }

    /** headersJson: 形如 {"X-Auth":"abc","Content-Type":"application/json"}，可为 null/空 */
    @JavascriptInterface
    public void httpRequestEx(final String method, final String url, final String body,
                              final String headersJson, final String requestId) {
        doHttpRequest(method, url, body, headersJson, requestId, 0);
    }

    /**
     * 可指定读超时的版本（毫秒）。
     * timeoutMs <= 0 时按 body 长度自适应：body > 1MB 用 120s，否则用默认 15s。
     * 单独一个方法名（不是重载）：@JavascriptInterface 的同名重载在 JS 侧解析有歧义。
     * JS 里 timeoutMs 用数字即可（内部按 double 接收，NaN/无穷会退化成自适应）。
     */
    @JavascriptInterface
    public void httpRequestExT(String method, String url, String body, String headersJson,
                               String requestId, double timeoutMs) {
        int t = 0;
        if (timeoutMs > 0 && timeoutMs < 600000) t = (int) timeoutMs;
        doHttpRequest(method, url, body, headersJson, requestId, t);
    }

    private void doHttpRequest(final String method, final String url, final String body,
                               final String headersJson, final String requestId,
                               final int timeoutMs) {
        if (url == null || url.trim().isEmpty()) {
            dispatchHttp(requestId, 0, errorJson("empty url"));
            return;
        }
        try {
            pool.execute(new Runnable() {
                @Override
                public void run() {
                    doHttp(method, url.trim(), body, headersJson, requestId, timeoutMs);
                }
            });
        } catch (RejectedExecutionException ex) {
            dispatchHttp(requestId, 0, errorJson("executor rejected"));
        }
    }

    private void doHttp(String method, String url, String body, String headersJson,
                        String requestId, int timeoutMs) {
        HttpURLConnection conn = null;
        int status = 0;
        String text = "";
        try {
            String m = (method == null || method.trim().isEmpty()) ? "GET" : method.trim().toUpperCase();

            // body 一次性编码成完整 byte[]（向量化写出，不做 8KB 分块拼接，因此不会截断）；
            // 大 body 同时决定读超时：上传慢/服务端处理慢时用 120s。
            byte[] payload = null;
            if (body != null && !"GET".equals(m) && !"HEAD".equals(m)) {
                payload = body.getBytes(StandardCharsets.UTF_8);
            }
            if (payload != null && payload.length > MAX_BODY_BYTES) {
                dispatchHttp(requestId, 0, errorJson("body too large: " + payload.length
                        + " bytes > " + MAX_BODY_BYTES));
                return;
            }
            int readTimeout = READ_TIMEOUT_MS;
            if (payload != null && payload.length > LARGE_BODY_THRESHOLD) {
                readTimeout = UPLOAD_READ_TIMEOUT_MS;
            }
            if (timeoutMs > 0) readTimeout = timeoutMs;

            URL u = new URL(url);
            conn = (HttpURLConnection) u.openConnection();
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(readTimeout);
            conn.setRequestMethod(m);
            conn.setInstanceFollowRedirects(true);
            conn.setUseCaches(false);
            conn.setRequestProperty("Accept", "application/json, text/plain, */*");
            conn.setRequestProperty("Accept-Encoding", "identity");
            conn.setRequestProperty("User-Agent", "DSHMobile/" + appVersionName() + " (Android)");

            // 默认鉴权头（自定义 headers 可覆盖）
            String token = prefs(context).getString(K_TOKEN, "");
            if (token != null && !token.isEmpty()) {
                conn.setRequestProperty("X-Auth", token);
            }
            applyHeaders(conn, headersJson);

            if (payload != null) {
                conn.setDoOutput(true);
                if (conn.getRequestProperty("Content-Type") == null) {
                    conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
                }
                conn.setFixedLengthStreamingMode(payload.length);
                OutputStream os = conn.getOutputStream();
                try {
                    os.write(payload);
                } finally {
                    try { os.flush(); } catch (Throwable ignored) { }
                    os.close();
                }
            }

            status = conn.getResponseCode();
            InputStream is = (status >= 400) ? conn.getErrorStream() : conn.getInputStream();
            text = readAll(is);
            if (text == null) text = "";
        } catch (Throwable t) {
            status = 0; // 0 = 网络错误/超时/协议错误
            text = errorJson(t.getClass().getSimpleName() + ": " + String.valueOf(t.getMessage()));
        } finally {
            if (conn != null) {
                try { conn.disconnect(); } catch (Throwable ignored) { }
            }
        }
        dispatchHttp(requestId, status, text);
    }

    private void applyHeaders(HttpURLConnection conn, String headersJson) {
        if (headersJson == null || headersJson.trim().isEmpty()) return;
        try {
            JSONObject h = new JSONObject(headersJson);
            Iterator<String> it = h.keys();
            while (it.hasNext()) {
                String k = it.next();
                Object v = h.opt(k);
                if (k == null || v == null) continue;
                String val = String.valueOf(v);
                // 允许用 null 值显式去掉默认头（空字符串）
                conn.setRequestProperty(k, val);
            }
        } catch (Throwable t) {
            Log.w(TAG, "bad headersJson: " + headersJson, t);
        }
    }

    /** 结果统一 post 到主线程，再回调 JS */
    private void dispatchHttp(final String requestId, final int status, final String bodyText) {
        main.post(new Runnable() {
            @Override
            public void run() {
                evalJs("window.onHostHttp&&window.onHostHttp(" + jsStr(requestId) + "," + status + ","
                        + jsStr(bodyText) + ")");
            }
        });
    }

    // =====================================================================
    // 前台通知服务
    // =====================================================================

    @JavascriptInterface
    public void startMonitor() {
        try {
            Intent i = new Intent(context, MonitorService.class);
            i.setAction(MonitorService.ACTION_START);
            if (Build.VERSION.SDK_INT >= 26) {
                context.startForegroundService(i);
            } else {
                context.startService(i);
            }
        } catch (Throwable t) {
            Log.w(TAG, "startMonitor failed", t);
            toast("启动监听失败: " + t.getClass().getSimpleName());
        }
    }

    @JavascriptInterface
    public void stopMonitor() {
        try {
            Intent i = new Intent(context, MonitorService.class);
            i.setAction(MonitorService.ACTION_STOP);
            context.startService(i);
        } catch (Throwable t) {
            Log.w(TAG, "stopMonitor failed", t);
            try { context.stopService(new Intent(context, MonitorService.class)); } catch (Throwable ignored) { }
        }
    }

    @JavascriptInterface
    public String isMonitorRunning() {
        return MonitorService.isRunning() ? "true" : "false";
    }

    // =====================================================================
    // v2：下载 / 剪贴板 / 原生文件选择
    // =====================================================================

    /**
     * 用系统 DownloadManager 下载（自动带 X-Auth 头），保存到公共 Downloads 目录。
     * 入队成功 -> window.onHostDownload(requestId, true, "已开始下载…")
     * 任何失败 -> window.onHostDownload(requestId, false, 原因)
     */
    /**
     * 深浅色主题：状态栏/导航栏与窗口底色跟随页面主题。
     * @param isDark 页面是否为深色主题
     * @param accentHex 主题色（深色模式用来染状态栏；浅色模式用近白底+深色图标）
     */
    @JavascriptInterface
    public void setUiMode(final boolean isDark, final String accentHex) {
        final int accent;
        int parsed = 0;
        try {
            String h = accentHex == null ? "" : accentHex.trim();
            if (h.startsWith("#")) h = h.substring(1);
            if (h.length() == 8) h = h.substring(2);
            if (h.length() == 6) parsed = (int) Long.parseLong(h, 16);
        } catch (Throwable ignored) { }
        accent = parsed;
        runOnUi(new Runnable() {
            @Override
            public void run() {
                if (released) return;
                try {
                    android.view.Window w = activity.getWindow();
                    android.view.View decor = w.getDecorView();
                    int bg = isDark ? 0xFF0B0F14 : 0xFFF5F6F8;
                    int bar;
                    if (isDark) {
                        if (accent != 0) {
                            int r = (int) (((accent >> 16) & 0xFF) * 0.42f);
                            int g = (int) (((accent >> 8) & 0xFF) * 0.42f);
                            int b = (int) ((accent & 0xFF) * 0.42f);
                            bar = 0xFF000000 | (r << 16) | (g << 8) | b;
                        } else {
                            bar = bg;
                        }
                    } else {
                        bar = 0xFFF5F6F8;
                    }
                    w.setStatusBarColor(bar);
                    w.setNavigationBarColor(bar);
                    if (Build.VERSION.SDK_INT >= 30) {
                        android.view.WindowInsetsController c = w.getInsetsController();
                        if (c != null) {
                            int mask = android.view.WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                                    | android.view.WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
                            c.setSystemBarsAppearance(isDark ? 0 : mask, mask);
                        }
                    } else {
                        int vis = decor.getSystemUiVisibility();
                        int flag = android.view.View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
                        decor.setSystemUiVisibility(isDark ? (vis & ~flag) : (vis | flag));
                    }
                    if (android.os.Build.VERSION.SDK_INT >= 21) {
                        activity.getWindow().setBackgroundDrawable(
                                new android.graphics.drawable.ColorDrawable(bg));
                    }
                } catch (Throwable ignored) {
                }
            }
        });
    }

    /**
     * 跟随主题色：把状态栏/导航栏染成主题色的暗色版本（保持浅色图标可读）。
     * @param hex 形如 #4f8cff 或 4f8cff（也接受 #AARRGGBB）
     */
    @JavascriptInterface
    public void setStatusBarColor(final String hex) {
        final int base;
        try {
            String h = hex == null ? "" : hex.trim();
            if (h.startsWith("#")) h = h.substring(1);
            if (h.length() == 8) h = h.substring(2);
            if (h.length() != 6) return;
            base = (int) Long.parseLong(h, 16);
        } catch (Throwable t) {
            return;
        }
        runOnUi(new Runnable() {
            @Override
            public void run() {
                if (released) return;
                try {
                    int r = (int) (((base >> 16) & 0xFF) * 0.42f);
                    int g = (int) (((base >> 8) & 0xFF) * 0.42f);
                    int b = (int) ((base & 0xFF) * 0.42f);
                    int dark = 0xFF000000 | (r << 16) | (g << 8) | b;
                    android.view.Window w = activity.getWindow();
                    w.setStatusBarColor(dark);
                    w.setNavigationBarColor(dark);
                } catch (Throwable ignored) {
                }
            }
        });
    }
    @JavascriptInterface
    public void download(final String url, final String fileName, final String requestId) {
        final String u = url == null ? "" : url.trim();
        if (u.isEmpty()) {
            dispatchDownload(requestId, false, "下载地址为空");
            return;
        }
        if (!u.startsWith("http://") && !u.startsWith("https://")) {
            dispatchDownload(requestId, false, "只支持 http/https 链接");
            return;
        }
        final String name = sanitizeFileName(fileName);
        runOnUi(new Runnable() {
            @Override
            public void run() {
                if (released) {
                    dispatchDownload(requestId, false, "宿主已释放");
                    return;
                }
                if (needsStoragePermission()) {
                    // API 28 及以下：先要写外部存储权限，授予后再入队
                    storageGated.add(new PendingDownload(u, name, requestId));
                    requestStoragePermission();
                    return;
                }
                enqueueDownload(u, name, requestId);
            }
        });
    }

    /** API 29+ 写公共 Downloads 目录不需要权限 */
    private boolean needsStoragePermission() {
        if (Build.VERSION.SDK_INT >= 29) return false;
        try {
            return activity == null
                    || activity.checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE)
                    != PackageManager.PERMISSION_GRANTED;
        } catch (Throwable t) {
            return true;
        }
    }

    private void requestStoragePermission() {
        if (activity == null) {
            onStoragePermissionResult(false);
            return;
        }
        try {
            activity.requestPermissions(new String[]{Manifest.permission.WRITE_EXTERNAL_STORAGE},
                    MainActivity.REQ_WRITE_STORAGE);
        } catch (Throwable t) {
            Log.w(TAG, "request WRITE_EXTERNAL_STORAGE failed", t);
            onStoragePermissionResult(false);
        }
    }

    /** MainActivity.onRequestPermissionsResult 转发过来的结果 */
    public void onStoragePermissionResult(final boolean granted) {
        final List<PendingDownload> pending = new ArrayList<>(storageGated);
        storageGated.clear();
        runOnUi(new Runnable() {
            @Override
            public void run() {
                for (PendingDownload p : pending) {
                    if (granted) {
                        enqueueDownload(p.url, p.name, p.requestId);
                    } else {
                        dispatchDownload(p.requestId, false, "未授予存储权限，无法保存到下载目录");
                    }
                }
            }
        });
    }

    private void enqueueDownload(String url, String name, String requestId) {
        try {
            DownloadManager dm = (DownloadManager) context.getSystemService(Context.DOWNLOAD_SERVICE);
            if (dm == null) {
                dispatchDownload(requestId, false, "系统下载服务不可用");
                return;
            }
            DownloadManager.Request req = new DownloadManager.Request(Uri.parse(url));
            req.setTitle(name);
            req.setDescription("DSH 手机端下载");
            req.setMimeType(guessMime(name));
            req.setNotificationVisibility(
                    DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
            req.setAllowedOverMetered(true);
            req.setAllowedOverRoaming(true);
            String token = prefs(context).getString(K_TOKEN, "");
            if (token != null && !token.isEmpty()) req.addRequestHeader("X-Auth", token);
            req.addRequestHeader("User-Agent", "DSHMobile/" + appVersionName() + " (Android)");
            req.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name);
            long id = dm.enqueue(req);
            dispatchDownload(requestId, true, "已开始下载：" + name + "（id " + id + "）");
        } catch (Throwable t) {
            Log.w(TAG, "download enqueue failed: " + url, t);
            String msg = t.getClass().getSimpleName();
            if (t.getMessage() != null && !t.getMessage().isEmpty()) msg = msg + ": " + t.getMessage();
            dispatchDownload(requestId, false, "下载失败：" + msg);
        }
    }

    /** 复制到系统剪贴板 */
    @JavascriptInterface
    public void copy(final String text) {
        if (text == null) return;
        runOnUi(new Runnable() {
            @Override
            public void run() {
                try {
                    ClipboardManager cm =
                            (ClipboardManager) context.getSystemService(Context.CLIPBOARD_SERVICE);
                    if (cm == null) {
                        toast("剪贴板不可用");
                        return;
                    }
                    cm.setPrimaryClip(ClipData.newPlainText("DSH", text));
                    if (!text.isEmpty()) toast("已复制");
                } catch (Throwable t) {
                    Log.w(TAG, "copy failed", t);
                    toast("复制失败");
                }
            }
        });
    }

    /**
     * 原生文件选择器（可选能力）。
     * accept: "image/*"、"image/*,application/pdf"、通配（任意类型）或空。
     * 回调 window.onHostFilePick(requestId, [{name,mime,base64,size}])；
     * 取消 -> []；失败或超过 12MB -> {error:"…"}。
     */
    @JavascriptInterface
    public void pickFile(final String accept, final String multiple, final String requestId) {
        // JS 传布尔 / 1 / "true" 都能识别（WebView 会把非字符串参数转成字符串）
        final String flag = multiple == null ? "" : multiple.trim();
        final boolean multi = flag.equalsIgnoreCase("true") || flag.startsWith("1")
                || flag.equalsIgnoreCase("yes");
        runOnUi(new Runnable() {
            @Override
            public void run() {
                boolean started = false;
                if (activity instanceof MainActivity) {
                    try {
                        started = ((MainActivity) activity).requestFilePick(accept, multi, requestId);
                    } catch (Throwable t) {
                        Log.w(TAG, "requestFilePick failed", t);
                    }
                }
                if (!started) {
                    dispatchFilePick(requestId, filePickError("无法打开系统文件选择器"));
                }
            }
        });
    }

    /** MainActivity 选完文件后回填；uris 为 null 表示用户取消。读取放到后台线程。 */
    public void onPickedUris(final String requestId, final Uri[] uris) {
        if (requestId == null) return;
        if (uris == null || uris.length == 0) {
            dispatchFilePick(requestId, "[]");
            return;
        }
        try {
            pool.execute(new Runnable() {
                @Override
                public void run() {
                    deliverFilePick(requestId, uris);
                }
            });
        } catch (RejectedExecutionException ex) {
            dispatchFilePick(requestId, filePickError("executor rejected"));
        }
    }

    private void deliverFilePick(String requestId, Uri[] uris) {
        try {
            JSONArray arr = new JSONArray();
            long total = 0;
            for (Uri uri : uris) {
                if (uri == null) continue;
                byte[] bytes = readUriBytes(uri, MAX_PICK_BYTES - total);
                total += bytes.length;
                JSONObject item = new JSONObject();
                item.put("name", displayName(uri));
                item.put("mime", mimeOf(uri));
                item.put("base64", Base64.encodeToString(bytes, Base64.NO_WRAP));
                item.put("size", bytes.length);
                arr.put(item);
            }
            dispatchFilePick(requestId, arr.toString());
        } catch (Throwable t) {
            Log.w(TAG, "read picked file failed", t);
            dispatchFilePick(requestId, filePickError(
                    t.getMessage() == null ? t.getClass().getSimpleName() : t.getMessage()));
        }
    }

    /** 读完整个 Uri（流式循环读，不会截断）；超过 limit 立刻抛错，避免 OOM */
    private byte[] readUriBytes(Uri uri, long limit) throws java.io.IOException {
        InputStream in = context.getContentResolver().openInputStream(uri);
        if (in == null) throw new java.io.IOException("无法读取：" + uri);
        try {
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[16 * 1024];
            long read = 0;
            int n;
            while ((n = in.read(buf)) > 0) {
                read += n;
                if (read > limit) throw new java.io.IOException("文件超过 12MB 上限");
                bos.write(buf, 0, n);
            }
            return bos.toByteArray();
        } finally {
            try { in.close(); } catch (Throwable ignored) { }
        }
    }

    /** 取 ContentResolver 里的显示名（没有就退回路径末段） */
    private String displayName(Uri uri) {
        String name = null;
        try {
            android.database.Cursor c = context.getContentResolver().query(uri,
                    new String[]{android.provider.OpenableColumns.DISPLAY_NAME}, null, null, null);
            if (c != null) {
                try {
                    if (c.moveToFirst()) name = c.getString(0);
                } finally {
                    c.close();
                }
            }
        } catch (Throwable ignored) { }
        if (name == null || name.trim().isEmpty()) name = uri.getLastPathSegment();
        if (name == null || name.trim().isEmpty()) name = "file";
        return sanitizeFileName(name);
    }

    private String mimeOf(Uri uri) {
        String mime = null;
        try {
            mime = context.getContentResolver().getType(uri);
        } catch (Throwable ignored) { }
        if (mime == null || mime.isEmpty()) mime = guessMime(displayName(uri));
        return (mime == null || mime.isEmpty()) ? "application/octet-stream" : mime;
    }

    // ------------------------------------------------------------------
    // v2 回调 / 文件名与 MIME 工具
    // ------------------------------------------------------------------

    private void dispatchDownload(final String requestId, final boolean ok, final String msg) {
        main.post(new Runnable() {
            @Override
            public void run() {
                evalJs("window.onHostDownload&&window.onHostDownload(" + jsStr(requestId)
                        + "," + ok + "," + jsStr(msg) + ")");
            }
        });
    }

    private void dispatchFilePick(final String requestId, final String json) {
        final String payload = (json == null || json.trim().isEmpty()) ? "[]" : json;
        main.post(new Runnable() {
            @Override
            public void run() {
                evalJs("window.onHostFilePick&&window.onHostFilePick(" + jsStr(requestId)
                        + "," + payload + ")");
            }
        });
    }

    /** 失败回调体：{"error":"…"}（JS 侧不是数组即视为错误/取消之外的问题） */
    private static String filePickError(String message) {
        return "{" + jsStr("error") + ":" + jsStr(message == null ? "pick failed" : message) + "}";
    }

    /** 去掉路径分隔符 / 控制字符 / 危险片段，保证只能落到下载目录里的一个文件名 */
    static String sanitizeFileName(String raw) {
        String name = raw == null ? "" : raw.trim();
        int slash = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'));
        if (slash >= 0) name = name.substring(slash + 1);
        name = name.replaceAll("[\\x00-\\x1f\\x7f]", "");
        name = name.replaceAll("[\\\\/:*?\"<>|]", "_");
        name = name.replace("..", "_");
        while (name.startsWith(".")) name = name.substring(1);
        name = name.trim();
        if (name.isEmpty()) name = "dsh-download-" + System.currentTimeMillis();
        if (name.length() > 96) {
            int dot = name.lastIndexOf('.');
            String ext = (dot > 0 && name.length() - dot <= 12) ? name.substring(dot) : "";
            name = name.substring(0, Math.max(1, 96 - ext.length())) + ext;
        }
        return name;
    }

    static String guessMime(String fileName) {
        if (fileName == null) return "application/octet-stream";
        int dot = fileName.lastIndexOf('.');
        if (dot < 0 || dot == fileName.length() - 1) return "application/octet-stream";
        try {
            String ext = fileName.substring(dot + 1).toLowerCase(java.util.Locale.US);
            String mime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
            return (mime == null || mime.isEmpty()) ? "application/octet-stream" : mime;
        } catch (Throwable t) {
            return "application/octet-stream";
        }
    }

    // =====================================================================
    // v3：应用内安装 APK（逻辑在 ApkInstaller） / 自身版本信息
    // =====================================================================

    /**
     * 应用内安装 APK（docs/CONTRACT-v3.md 第八节）。
     *
     * 细节见 ApkInstaller：后台下载到 cache/apk 或 external-cache/apk，校验 PK 头，
     * 经 ApkFileProvider 生成 content://<包名>.files/...，再 ACTION_INSTALL_PACKAGE（API<29）
     * 或 ACTION_VIEW + application/vnd.android.package-archive（API>=29）拉起系统安装器。
     * 未授予「安装未知应用」时先跳 Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES，
     * 并回调 ok=false + 明确文案；用户授权回来后再点一次即可（同一 url 复用已下载的包）。
     *
     * 回调：window.onHostInstall(requestId, ok, text)
     *       window.onHostInstallProgress(requestId, received, total)
     */
    @JavascriptInterface
    public void installApk(String url, String requestId) {
        installer.install(url, requestId);
    }

    /** 自身版本信息，UI 用它对比 GET /m/version（返回 JSON 字符串） */
    @JavascriptInterface
    public String getVersionInfo() {
        return installer.versionInfo();
    }

    /** 安装结果回调：window.onHostInstall(requestId, ok, text) */
    private void dispatchInstall(final String requestId, final boolean ok, final String text) {
        main.post(new Runnable() {
            @Override
            public void run() {
                evalJs("window.onHostInstall&&window.onHostInstall("
                        + jsStr(requestId) + "," + ok + "," + jsStr(text) + ")");
            }
        });
    }

    /** 安装包下载进度：window.onHostInstallProgress(requestId, received, total) */
    private void dispatchInstallProgress(final String requestId, final long received, final long total) {
        main.post(new Runnable() {
            @Override
            public void run() {
                evalJs("window.onHostInstallProgress&&window.onHostInstallProgress("
                        + jsStr(requestId) + "," + received + "," + total + ")");
            }
        });
    }

    // =====================================================================
    // 杂项
    // =====================================================================

    @JavascriptInterface
    public void toast(final String text) {
        if (text == null) return;
        runOnUi(new Runnable() {
            @Override
            public void run() {
                Toast.makeText(context, text, Toast.LENGTH_SHORT).show();
            }
        });
    }

    @JavascriptInterface
    public void vibrate() {
        try {
            Vibrator v;
            if (Build.VERSION.SDK_INT >= 31) {
                VibratorManager vm = (VibratorManager) context.getSystemService(Context.VIBRATOR_MANAGER_SERVICE);
                v = vm != null ? vm.getDefaultVibrator() : null;
            } else {
                v = (Vibrator) context.getSystemService(Context.VIBRATOR_SERVICE);
            }
            if (v == null) return;
            if (Build.VERSION.SDK_INT >= 26) {
                v.vibrate(VibrationEffect.createOneShot(35, VibrationEffect.DEFAULT_AMPLITUDE));
            } else {
                v.vibrate(35);
            }
        } catch (Throwable t) {
            Log.w(TAG, "vibrate failed", t);
        }
    }

    @JavascriptInterface
    public void openExternal(String url) {
        if (url == null || url.isEmpty()) return;
        try {
            Intent i = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            context.startActivity(i);
        } catch (Throwable t) {
            toast("无法打开链接");
        }
    }

    @JavascriptInterface
    public String getAppInfo() {
        try {
            JSONObject o = new JSONObject();
            String pkg = context.getPackageName();
            android.content.pm.PackageInfo pi = context.getPackageManager().getPackageInfo(pkg, 0);
            long code = (Build.VERSION.SDK_INT >= 28) ? pi.getLongVersionCode() : pi.versionCode;
            o.put("versionName", pi.versionName == null ? "" : pi.versionName);
            o.put("versionCode", code);
            o.put("sdkInt", Build.VERSION.SDK_INT);
            o.put("packageName", pkg);
            o.put("device", Build.MANUFACTURER + " " + Build.MODEL);
            o.put("monitorRunning", MonitorService.isRunning());
            // v2：屏幕与深色模式（UI 用来适配安全区 / 主题）
            android.content.res.Resources res =
                    (activity != null) ? activity.getResources() : context.getResources();
            android.util.DisplayMetrics dm = res.getDisplayMetrics();
            o.put("screenWidth", dm.widthPixels);
            o.put("screenHeight", dm.heightPixels);
            o.put("density", (double) dm.density);
            o.put("densityDpi", dm.densityDpi);
            int uiMode = res.getConfiguration().uiMode
                    & android.content.res.Configuration.UI_MODE_NIGHT_MASK;
            boolean dark = uiMode == android.content.res.Configuration.UI_MODE_NIGHT_YES;
            o.put("darkMode", dark);
            o.put("nightMode", dark);
            return o.toString();
        } catch (Throwable t) {
            return "{}";
        }
    }

    /** 供 UI 测试通知栏回复通道：与 ReplyReceiver 走同一条链路 */
    @JavascriptInterface
    public void replyFromNotification(final String sessionId, final String text) {
        ReplyReceiver.submitReply(context, sessionId, text, 0, null);
    }

    @JavascriptInterface
    public void log(String msg) {
        Log.i(TAG, msg == null ? "null" : msg);
    }

    @JavascriptInterface
    public void clearNotifications() {
        try {
            NotificationManager nm = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) nm.cancelAll();
        } catch (Throwable ignored) { }
    }

    @JavascriptInterface
    public String isNetworkAvailable() {
        try {
            android.net.ConnectivityManager cm =
                    (android.net.ConnectivityManager) context.getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm == null) return "false";
            android.net.NetworkInfo ni = cm.getActiveNetworkInfo();
            return (ni != null && ni.isConnected()) ? "true" : "false";
        } catch (Throwable t) {
            return "false";
        }
    }

    // =====================================================================
    // 工具
    // =====================================================================

    public void evalJs(final String js) {
        runOnUi(new Runnable() {
            @Override
            public void run() {
                if (released || webView == null) return;
                try {
                    webView.evaluateJavascript(js, null);
                } catch (Throwable t) {
                    Log.w(TAG, "evaluateJavascript failed: " + js, t);
                }
            }
        });
    }

    private void runOnUi(Runnable r) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            r.run();
        } else {
            main.post(r);
        }
    }

    public void release() {
        released = true;
        pool.shutdownNow();
    }

    static String readAll(InputStream in) {
        if (in == null) return "";
        try {
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) > 0) bos.write(buf, 0, n);
            return new String(bos.toByteArray(), StandardCharsets.UTF_8);
        } catch (Throwable t) {
            return "";
        } finally {
            try { in.close(); } catch (Throwable ignored) { }
        }
    }

    static String errorJson(String message) {
        try {
            JSONObject o = new JSONObject();
            o.put("error", message == null ? "unknown error" : message);
            return o.toString();
        } catch (Throwable t) {
            return "{\"error\":\"unknown\"}";
        }
    }

    /** 把 Java 字符串安全地变成 JS 字面量 */
    static String jsStr(String s) {
        if (s == null) return "null";
        String q = JSONObject.quote(s);
        return q.replace("\u2028", "\\u2028").replace("\u2029", "\\u2029");
    }

    private String appVersionName() {
        try {
            String pkg = context.getPackageName();
            android.content.pm.PackageInfo pi = context.getPackageManager().getPackageInfo(pkg, 0);
            return pi.versionName == null ? "1.0.0" : pi.versionName;
        } catch (Throwable t) {
            return "1.0.0";
        }
    }
}
