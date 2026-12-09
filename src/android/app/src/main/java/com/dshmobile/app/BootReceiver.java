package com.dshmobile.app;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;
import android.util.Log;

/**
 * 开机自启：若用户开启通知且已配置服务器，则拉起前台监听服务。
 * 注意：Android 15+ 禁止从 BOOT_COMPLETED 启动 dataSync 类型的前台服务，
 * 失败时静默忽略（用户下次打开 App 时 MainActivity 会重新拉起服务）。
 */
public class BootReceiver extends BroadcastReceiver {

    private static final String TAG = "DshBoot";

    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null) return;
        String action = intent.getAction();
        boolean boot = Intent.ACTION_BOOT_COMPLETED.equals(action)
                || "android.intent.action.QUICKBOOT_POWERON".equals(action)
                || Intent.ACTION_MY_PACKAGE_REPLACED.equals(action);
        if (!boot) return;

        SharedPreferences p = DshHost.prefs(context);
        if (!p.getBoolean(DshHost.K_NOTIFY, true)) {
            Log.i(TAG, "notify disabled, skip monitor start");
            return;
        }
        String serverUrl = p.getString(DshHost.K_SERVER_URL, "");
        if (serverUrl == null || serverUrl.trim().isEmpty()) {
            Log.i(TAG, "no server url configured, skip monitor start");
            return;
        }

        try {
            Intent svc = new Intent(context, MonitorService.class);
            svc.setAction(MonitorService.ACTION_START);
            if (Build.VERSION.SDK_INT >= 26) {
                context.startForegroundService(svc);
            } else {
                context.startService(svc);
            }
            Log.i(TAG, "monitor requested after " + action);
        } catch (Throwable t) {
            Log.w(TAG, "start monitor after boot failed: " + t);
        }
    }
}
