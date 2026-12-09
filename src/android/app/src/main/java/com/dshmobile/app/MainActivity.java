package com.dshmobile.app;

import android.Manifest;
import android.app.Activity;
import android.app.NotificationManager;
import android.content.ClipData;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Insets;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.util.Log;
import android.view.View;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowManager;
import android.webkit.ConsoleMessage;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebChromeClient.FileChooserParams;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;

import java.util.ArrayList;

/**
 * 单 Activity + WebView 壳。
 * 加载 file:///android_asset/www/index.html，注入 window.DshHost。
 *
 * JS 侧可用钩子（全部可选，UI 未实现也不会崩）：
 *   window.onOpenSession(sessionId)      通知点击跳转会话
 *   window.onAndroidBack()               返回键（返回 true 表示 UI 已处理）
 *   window.onHostVisibility(visible)     App 前后台切换
 *   window.onHostInsets(top,bottom,left,right)  系统栏/输入法尺寸
 *   window.onHostHttp(requestId,status,body)    DshHost.httpRequest 回调
 *   window.onHostDownload(requestId,ok,text)    DshHost.download 回调
 *   window.onHostFilePick(requestId,json)       DshHost.pickFile 回调
 */
public class MainActivity extends Activity {

    private static final String TAG = "DshMain";
    public static final String EXTRA_SESSION_ID = "sessionId";
    private static final int REQ_POST_NOTIFICATIONS = 1001;
    /** WebView <input type=file> 的选择结果 */
    private static final int REQ_FILE_CHOOSER = 1002;
    /** DshHost.pickFile 原生选择器 */
    private static final int REQ_PICK_FILES = 1003;
    /** API 28 及以下下载到公共 Downloads 目录需要写外部存储 */
    static final int REQ_WRITE_STORAGE = 1004;
    private static final String START_URL = "file:///android_asset/www/index.html";
    private static final String CHOOSER_TITLE = "选择文件";

    /** 通知服务据此判断"用户正在用 App"，避免前台重复弹通知 */
    private static volatile boolean foreground = false;

    public static boolean isForeground() {
        return foreground;
    }

    private WebView webView;
    private DshHost host;
    private boolean pageLoaded = false;
    private String pendingSessionId = null;
    private int lastInsetsTop = -1, lastInsetsBottom = -1;
    /** chooser 期间持有 WebView 的回调，结果一回来立刻清空（防泄漏） */
    private ValueCallback<Uri[]> pendingFileCallback = null;
    /** DshHost.pickFile 等待中的 requestId */
    private String pendingPickRequestId = null;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        Log.i(TAG, "onCreate");

        getWindow().setBackgroundDrawable(new android.graphics.drawable.ColorDrawable(
                systemDark() ? 0xFF0B0F14 : 0xFFF5F6F8));
        applyEdgeToEdge();
        Notifications.ensureChannels(this);

        webView = new WebView(this);
        host = new DshHost(this, webView);
        setupWebView();

        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(systemDark() ? 0xFF0B0F14 : 0xFFF5F6F8);
        root.addView(webView, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
        applyInsets(root, webView);
        setContentView(root);

        ensureNotificationPermission();
        handleIntent(getIntent());
        webView.loadUrl(START_URL);
    }

    // ------------------------------------------------------------------
    // 布局 / edge-to-edge
    // ------------------------------------------------------------------

    /** 系统是否深色（用于冷启动首帧底色，避免浅色用户看到一闪黑底） */
    private boolean systemDark() {
        int mode = getResources().getConfiguration().uiMode & android.content.res.Configuration.UI_MODE_NIGHT_MASK;
        return mode == android.content.res.Configuration.UI_MODE_NIGHT_YES;
    }

    /** 系统深浅色变化时通知页面（manifest 已声明 uiMode 由本 Activity 处理，不会重建） */
    @Override
    public void onConfigurationChanged(android.content.res.Configuration newConfig) {
        super.onConfigurationChanged(newConfig);
        boolean dark = (newConfig.uiMode & android.content.res.Configuration.UI_MODE_NIGHT_MASK)
                == android.content.res.Configuration.UI_MODE_NIGHT_YES;
        if (webView != null) {
            webView.evaluateJavascript("window.onHostUiMode && window.onHostUiMode(" + dark + ")", null);
        }
    }

    private void applyEdgeToEdge() {
        Window w = getWindow();
        w.setStatusBarColor(Color.TRANSPARENT);
        w.setNavigationBarColor(Color.TRANSPARENT);
        if (Build.VERSION.SDK_INT >= 29) {
            w.setStatusBarContrastEnforced(false);
            w.setNavigationBarContrastEnforced(false);
        }
        if (Build.VERSION.SDK_INT >= 30) {
            w.setDecorFitsSystemWindows(false);
        } else {
            w.getDecorView().setSystemUiVisibility(
                    View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                            | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                            | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION);
        }
        w.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
    }

    private void applyInsets(FrameLayout root, final WebView view) {
        root.setOnApplyWindowInsetsListener(new View.OnApplyWindowInsetsListener() {
            @Override
            public WindowInsets onApplyWindowInsets(View v, WindowInsets insets) {
                int top = 0, bottom = 0, left = 0, right = 0;
                if (Build.VERSION.SDK_INT >= 30) {
                    Insets bars = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
                    Insets ime = insets.getInsets(WindowInsets.Type.ime());
                    top = bars.top;
                    left = bars.left;
                    right = bars.right;
                    bottom = Math.max(bars.bottom, ime.bottom);
                } else {
                    top = insets.getSystemWindowInsetTop();
                    bottom = insets.getSystemWindowInsetBottom();
                    left = insets.getSystemWindowInsetLeft();
                    right = insets.getSystemWindowInsetRight();
                }
                view.setPadding(left, top, right, bottom);
                if (top != lastInsetsTop || bottom != lastInsetsBottom) {
                    lastInsetsTop = top;
                    lastInsetsBottom = bottom;
                    host.evalJs("window.onHostInsets&&window.onHostInsets(" + top + "," + bottom + "," + left + "," + right + ")");
                }
                return insets;
            }
        });
    }

    // ------------------------------------------------------------------
    // WebView
    // ------------------------------------------------------------------

    @SuppressWarnings("SetJavaScriptEnabled")
    private void setupWebView() {
        WebView.setWebContentsDebuggingEnabled(true);

        WebSettings s = webView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setAllowFileAccess(true);
        s.setAllowContentAccess(true);
        s.setBuiltInZoomControls(false);
        s.setSupportZoom(false);
        s.setDisplayZoomControls(false);
        s.setTextZoom(100);
        s.setUseWideViewPort(true);
        s.setLoadWithOverviewMode(false);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        s.setJavaScriptCanOpenWindowsAutomatically(false);
        s.setDefaultTextEncodingName("UTF-8");

        webView.setBackgroundColor(systemDark() ? 0xFF0B0F14 : 0xFFF5F6F8);
        webView.setOverScrollMode(View.OVER_SCROLL_NEVER);
        webView.setVerticalScrollBarEnabled(false);
        webView.setHorizontalScrollBarEnabled(false);
        webView.addJavascriptInterface(host, "DshHost");

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onConsoleMessage(ConsoleMessage cm) {
                if (cm != null) {
                    Log.i(TAG, "[web] " + cm.message() + " @" + cm.sourceId() + ":" + cm.lineNumber());
                }
                return true;
            }

            /**
             * <input type=file> 必须走这里，否则 WebView 里点选择文件没反应。
             * 支持 multiple / accept（image/*、* 通配、多段 MIME），用 ACTION_GET_CONTENT + CATEGORY_OPENABLE。
             */
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> filePathCallback,
                                             FileChooserParams fileChooserParams) {
                // 同一时刻只保留一个选择请求：旧的未决请求先按"取消"收尾
                if (pendingFileCallback != null) {
                    try {
                        pendingFileCallback.onReceiveValue(null);
                    } catch (Throwable ignored) { }
                    pendingFileCallback = null;
                }
                if (filePathCallback == null) return false;

                boolean multiple = false;
                String[] mimes;
                try {
                    multiple = fileChooserParams != null
                            && fileChooserParams.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE;
                    mimes = normalizeMimes(fileChooserParams == null ? null : fileChooserParams.getAcceptTypes());
                } catch (Throwable t) {
                    multiple = false;
                    mimes = new String[]{"*/*"};
                }

                Intent intent = buildChooserIntent(mimes, multiple);
                if (intent == null) {
                    try {
                        filePathCallback.onReceiveValue(null);
                    } catch (Throwable ignored) { }
                    return false;
                }
                pendingFileCallback = filePathCallback;
                try {
                    startActivityForResult(intent, REQ_FILE_CHOOSER);
                    return true;
                } catch (Throwable t) {
                    Log.w(TAG, "startActivityForResult(file chooser) failed", t);
                    pendingFileCallback = null;
                    try {
                        filePathCallback.onReceiveValue(null);
                    } catch (Throwable ignored) { }
                    return false;
                }
            }
        });

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, android.webkit.WebResourceRequest request) {
                if (request == null) return false;
                android.net.Uri uri = request.getUrl();
                if (uri == null) return false;
                String scheme = uri.getScheme();
                if ("file".equals(scheme) || "about".equals(scheme) || "data".equals(scheme)
                        || "blob".equals(scheme) || "javascript".equals(scheme)) {
                    return false;
                }
                host.openExternal(uri.toString());
                return true;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                pageLoaded = true;
                Log.i(TAG, "pageFinished: " + url);
                host.evalJs("window.onHostReady&&window.onHostReady()");
                if (lastInsetsTop >= 0) {
                    host.evalJs("window.onHostInsets&&window.onHostInsets(" + lastInsetsTop + ","
                            + lastInsetsBottom + ",0,0)");
                }
                if (foreground) {
                    host.evalJs("window.onHostVisibility&&window.onHostVisibility(true)");
                }
                if (pendingSessionId != null) {
                    dispatchOpenSession(pendingSessionId);
                    pendingSessionId = null;
                }
            }

            @Override
            public void onReceivedError(WebView view, int errorCode, String description, String failingUrl) {
                Log.w(TAG, "web error " + errorCode + " " + description + " @ " + failingUrl);
            }
        });
    }

    // ------------------------------------------------------------------
    // 文件选择：<input type=file> 与 DshHost.pickFile 共用这条回填链路
    // ------------------------------------------------------------------

    /**
     * 供 DshHost.pickFile 调用（调用方已确保在 UI 线程）。
     * 返回 true 表示选择器已弹出，结果会通过 host.onPickedUris(...) 回调。
     */
    public boolean requestFilePick(String accept, boolean multiple, String requestId) {
        if (webView == null || host == null || isFinishing()) return false;
        // 上一次选择还没回来：先按"取消"收尾，避免 JS 侧回调悬挂
        if (pendingPickRequestId != null) {
            String stale = pendingPickRequestId;
            pendingPickRequestId = null;
            host.onPickedUris(stale, null);
        }
        Intent intent = buildChooserIntent(normalizeMimes(accept), multiple);
        if (intent == null) return false;
        pendingPickRequestId = requestId;
        try {
            startActivityForResult(intent, REQ_PICK_FILES);
            return true;
        } catch (Throwable t) {
            Log.w(TAG, "startActivityForResult(pick file) failed", t);
            pendingPickRequestId = null;
            return false;
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);

        if (requestCode == REQ_FILE_CHOOSER) {
            // 先把引用摘下来，保证无论回调抛什么异常都不会泄漏
            ValueCallback<Uri[]> cb = pendingFileCallback;
            pendingFileCallback = null;
            Uri[] uris = null;
            if (resultCode == RESULT_OK) {
                try {
                    uris = extractUris(data);
                } catch (Throwable t) {
                    Log.w(TAG, "extract chooser uris failed", t);
                }
            }
            if (cb != null) {
                try {
                    cb.onReceiveValue(uris == null || uris.length == 0 ? null : uris);
                } catch (Throwable t) {
                    Log.w(TAG, "file chooser callback failed", t);
                }
            }
            return;
        }

        if (requestCode == REQ_PICK_FILES) {
            String requestId = pendingPickRequestId;
            pendingPickRequestId = null;
            Uri[] uris = (resultCode == RESULT_OK) ? extractUris(data) : null;
            if (host != null) host.onPickedUris(requestId, uris);
        }
    }

    /** 多选时结果在 ClipData，单选时在 data.getData() */
    private static Uri[] extractUris(Intent data) {
        if (data == null) return null;
        ClipData clip = data.getClipData();
        if (clip != null && clip.getItemCount() > 0) {
            Uri[] out = new Uri[clip.getItemCount()];
            for (int i = 0; i < out.length; i++) {
                out[i] = clip.getItemAt(i).getUri();
            }
            return out;
        }
        Uri single = data.getData();
        return single == null ? null : new Uri[]{single};
    }

    /** "image/*,application/pdf" -> ["image/*","application/pdf"]；空则返回通配 MIME */
    private static String[] normalizeMimes(String accept) {
        if (accept == null) return new String[]{"*/*"};
        return normalizeMimes(accept.split("[,\\s]+"));
    }

    private static String[] normalizeMimes(String[] raw) {
        ArrayList<String> out = new ArrayList<>();
        if (raw != null) {
            for (String a : raw) {
                if (a == null) continue;
                String t = a.trim();
                int semi = t.indexOf(';');
                if (semi >= 0) t = t.substring(0, semi).trim();
                if (t.isEmpty() || t.startsWith(".")) continue;   // ".png" 这类扩展名写法交给通配
                if (t.indexOf('/') < 0) continue;
                if (!out.contains(t)) out.add(t);
            }
        }
        if (out.isEmpty()) out.add("*/*");
        return out.toArray(new String[0]);
    }

    /** ACTION_GET_CONTENT + CATEGORY_OPENABLE，允许多选与任意 MIME */
    private static Intent buildChooserIntent(String[] mimes, boolean multiple) {
        try {
            boolean anyMime = false;
            for (String m : mimes) {
                if ("*/*".equals(m)) anyMime = true;
            }
            Intent intent = new Intent(Intent.ACTION_GET_CONTENT);
            intent.addCategory(Intent.CATEGORY_OPENABLE);
            if (mimes.length == 1) {
                intent.setType(mimes[0]);
            } else {
                intent.setType("*/*");
                if (!anyMime) intent.putExtra(Intent.EXTRA_MIME_TYPES, mimes);
            }
            if (multiple) intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
            return Intent.createChooser(intent, CHOOSER_TITLE);
        } catch (Throwable t) {
            Log.w(TAG, "build chooser intent failed", t);
            return null;
        }
    }

    // ------------------------------------------------------------------
    // 通知点击 / 会话跳转
    // ------------------------------------------------------------------

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleIntent(intent);
    }

    private void handleIntent(Intent intent) {
        if (intent == null) return;
        String sessionId = intent.getStringExtra(EXTRA_SESSION_ID);
        if (sessionId == null || sessionId.trim().isEmpty()) return;
        intent.removeExtra(EXTRA_SESSION_ID);
        if (pageLoaded) {
            dispatchOpenSession(sessionId);
        } else {
            pendingSessionId = sessionId;
        }
    }

    private void dispatchOpenSession(String sessionId) {
        // 契约钩子是 window.onOpenSession；同时兼容 Web UI 现有的别名（dshOpenSession 等）
        final String id = DshHost.jsStr(sessionId);
        host.evalJs("(function(){try{var id=" + id + ";"
                + "var fs=[window.onOpenSession,window.dshOpenSession,window.openSession,window.DshHostOpenSession];"
                + "for(var i=0;i<fs.length;i++){if(typeof fs[i]==='function'){fs[i](id);return;}}}catch(e){}})()");
    }

    // ------------------------------------------------------------------
    // 返回键
    // ------------------------------------------------------------------

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        // 先问 UI：window.onAndroidBack() 返回 true 表示自己处理了（关闭弹层/返回列表）；
        // 兼容 Web UI 的 dshGoBack（非根路由时自行返回上一级，根路由返回 '0' 交给原生退出）
        webView.evaluateJavascript(
                "(function(){try{"
                        + "if(typeof window.onAndroidBack==='function'){return window.onAndroidBack()?'1':'0';}"
                        + "var h=String(location.hash||'');"
                        + "if(h.indexOf('#/list')!==0&&h.indexOf('#/connect')!==0"
                        + "&&typeof window.dshGoBack==='function'){window.dshGoBack();return '1';}"
                        + "return '0';"
                        + "}catch(e){return '0'}})()",
                new android.webkit.ValueCallback<String>() {
                    @Override
                    public void onReceiveValue(String value) {
                        if (value != null && value.contains("1")) {
                            return;
                        }
                        backToSystem();
                    }
                });
    }

    private void backToSystem() {
        if (isTaskRoot()) {
            finish();
        } else {
            moveTaskToBack(true);
        }
    }

    // ------------------------------------------------------------------
    // 权限
    // ------------------------------------------------------------------

    private void ensureNotificationPermission() {
        if (Build.VERSION.SDK_INT < 33) return;
        if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) return;
        try {
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, REQ_POST_NOTIFICATIONS);
        } catch (Throwable t) {
            Log.w(TAG, "request notification permission failed", t);
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQ_POST_NOTIFICATIONS) {
            boolean granted = grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED;
            host.evalJs("window.onHostNotificationPermission&&window.onHostNotificationPermission(" + granted + ")");
            return;
        }
        if (requestCode == REQ_WRITE_STORAGE) {
            boolean granted = grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED;
            if (host != null) host.onStoragePermissionResult(granted);
        }
    }

    // ------------------------------------------------------------------
    // 生命周期
    // ------------------------------------------------------------------

    @Override
    protected void onResume() {
        super.onResume();
        foreground = true;
        if (webView != null) webView.onResume();
        host.evalJs("window.onHostVisibility&&window.onHostVisibility(true)");
        try {
            NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            if (nm != null) nm.cancelAll();
        } catch (Throwable ignored) { }
    }

    @Override
    protected void onPause() {
        foreground = false;
        if (webView != null) webView.onPause();
        host.evalJs("window.onHostVisibility&&window.onHostVisibility(false)");
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        Log.i(TAG, "onDestroy");
        foreground = false;
        // 未决的文件选择回调必须收尾，否则 WebView / 本 Activity 都会泄漏
        if (pendingFileCallback != null) {
            try {
                pendingFileCallback.onReceiveValue(null);
            } catch (Throwable ignored) { }
            pendingFileCallback = null;
        }
        pendingPickRequestId = null;
        if (webView != null) {
            try {
                webView.removeJavascriptInterface("DshHost");
                webView.loadUrl("about:blank");
                webView.stopLoading();
                webView.setWebChromeClient(null);
                webView.setWebViewClient(null);
                webView.destroy();
            } catch (Throwable ignored) { }
            webView = null;
        }
        if (host != null) host.release();
        super.onDestroy();
    }
}
