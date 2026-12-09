package com.dshmobile.app;

import android.app.Notification;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.RemoteInput;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.Bundle;
import android.util.Log;

/**
 * 通知栏「回复」动作的处理者：goAsync + 后台线程 -> POST /m/session/<id>/prompt，
 * 成功 / 失败各回一条结果通知。
 */
public class ReplyReceiver extends BroadcastReceiver {

    private static final String TAG = "DshReply";

    public static final String ACTION_REPLY = "com.dshmobile.app.REPLY";
    public static final String EXTRA_SESSION_ID = "sessionId";
    public static final String EXTRA_NOTIFY_ID = "notifyId";
    public static final String EXTRA_SESSION_TITLE = "sessionTitle";
    public static final String KEY_REPLY_TEXT = "dsh_reply_text";

    @Override
    public void onReceive(final Context context, Intent intent) {
        if (intent == null) return;

        final String sessionId = intent.getStringExtra(EXTRA_SESSION_ID);
        final int notifyId = intent.getIntExtra(EXTRA_NOTIFY_ID, 0);
        final String title = intent.getStringExtra(EXTRA_SESSION_TITLE);

        String replyText = null;
        try {
            Bundle results = RemoteInput.getResultsFromIntent(intent);
            if (results != null) {
                CharSequence cs = results.getCharSequence(KEY_REPLY_TEXT);
                if (cs != null) replyText = cs.toString();
            }
        } catch (Throwable t) {
            Log.w(TAG, "read remote input failed", t);
        }
        if (replyText == null || replyText.trim().isEmpty()) {
            Log.i(TAG, "empty reply ignored");
            if (notifyId != 0) cancelNotification(context, notifyId);
            return;
        }

        final String text = replyText.trim();
        final PendingResult pending = goAsync();
        final Context appCtx = context.getApplicationContext();
        Thread t = new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    deliver(appCtx, sessionId, text, notifyId, title);
                } catch (Throwable e) {
                    Log.w(TAG, "deliver failed", e);
                } finally {
                    try { pending.finish(); } catch (Throwable ignored) { }
                }
            }
        }, "dsh-reply");
        t.setDaemon(true);
        t.start();
    }

    /** 供 DshHost.replyFromNotification 复用同一条链路 */
    public static void submitReply(Context context, String sessionId, String text, int notifyId, String title) {
        final Context appCtx = context.getApplicationContext();
        final String sid = sessionId;
        final String body = text;
        final int nid = notifyId;
        final String t = title;
        Thread th = new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    deliver(appCtx, sid, body, nid, t);
                } catch (Throwable e) {
                    Log.w(TAG, "submitReply failed", e);
                }
            }
        }, "dsh-reply-host");
        th.setDaemon(true);
        th.start();
    }

    static void deliver(Context ctx, String sessionId, String text, int notifyId, String title) {
        if (sessionId == null || sessionId.isEmpty() || text == null || text.trim().isEmpty()) return;
        Notifications.ensureChannels(ctx);

        // 原「回复」通知先收起，结果用同一个 id 顶上，避免残留
        if (notifyId != 0) cancelNotification(ctx, notifyId);

        SharedPrefsHolder cfg = new SharedPrefsHolder(ctx);
        String base = cfg.serverUrl();
        int status = 0;
        String error = null;
        if (base.isEmpty()) {
            error = "未配置服务器地址";
        } else {
            try {
                String url = base + "/m/session/" + HttpUtil.encodePathSegment(sessionId) + "/prompt";
                String payload = "{\"text\":" + quote(text) + ",\"mode\":\"queue\"}";
                HttpUtil.Resp r = HttpUtil.postJson(url, cfg.token(), payload);
                status = r.status;
                if (!r.ok()) error = r.errorSummary();
            } catch (Throwable t) {
                error = t.getClass().getSimpleName();
            }
        }

        boolean ok = status >= 200 && status < 300 && error == null;
        int resultId = notifyId != 0 ? notifyId : MonitorService.notifyIdFor(sessionId, 2);
        String label = ctx.getString(ok ? R.string.notify_sent : R.string.notify_send_failed);
        String heading = title == null || title.isEmpty() ? label : label + " · " + title;
        String body = ok ? Notifications.truncate(text, 120) : (error == null ? "未知错误" : error);

        Notification n = Notifications.buildSimple(ctx,
                ok ? Notifications.CH_REPLIES : Notifications.CH_ALERTS,
                resultId, heading, body, sessionId);
        Notifications.notify(ctx, resultId, n);
        Log.i(TAG, "reply to " + sessionId + " -> " + (ok ? "ok" : ("fail " + error)));
    }

    private static void cancelNotification(Context ctx, int id) {
        try {
            NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) nm.cancel(id);
        } catch (Throwable ignored) { }
    }

    private static String quote(String s) {
        try {
            return org.json.JSONObject.quote(s);
        } catch (Throwable t) {
            return "\"\"";
        }
    }

    private static final class SharedPrefsHolder {
        private final String base;
        private final String token;

        SharedPrefsHolder(Context ctx) {
            android.content.SharedPreferences p = DshHost.prefs(ctx);
            this.base = HttpUtil.trimSlash(p.getString(DshHost.K_SERVER_URL, ""));
            this.token = p.getString(DshHost.K_TOKEN, "");
        }

        String serverUrl() { return base; }

        String token() { return token; }
    }
}
