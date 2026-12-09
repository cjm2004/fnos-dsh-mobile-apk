package com.dshmobile.app;

import android.app.Notification;
import android.app.NotificationManager;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.util.Log;

import org.json.JSONObject;

/**
 * 审批通知上「同意 / 拒绝」动作的处理者（v3 可选能力）。
 *
 * bridge 提供 GET /m/interactions 时才可能被触发（见 Interactions）；
 * 这里只负责 goAsync + 后台线程 POST /m/interactions/<id>/answer {"optionId":...}，
 * 然后回一条结果通知。bridge 没有该接口时这条链路永远不会被调用，行为与 v2 一致。
 */
public class ApprovalReceiver extends BroadcastReceiver {

    private static final String TAG = "DshApproval";

    public static final String ACTION_ANSWER = "com.dshmobile.app.INTERACTION_ANSWER";
    public static final String EXTRA_INTERACTION_ID = "interactionId";
    public static final String EXTRA_OPTION_ID = "optionId";
    public static final String EXTRA_OPTION_LABEL = "optionLabel";
    public static final String EXTRA_SESSION_ID = "sessionId";
    public static final String EXTRA_NOTIFY_ID = "notifyId";
    public static final String EXTRA_ANSWER_TEXT = "answerText";

    @Override
    public void onReceive(final Context context, Intent intent) {
        if (intent == null) return;
        final String interactionId = intent.getStringExtra(EXTRA_INTERACTION_ID);
        final String optionId = intent.getStringExtra(EXTRA_OPTION_ID);
        final String label = intent.getStringExtra(EXTRA_OPTION_LABEL);
        final String sessionId = intent.getStringExtra(EXTRA_SESSION_ID);
        final int notifyId = intent.getIntExtra(EXTRA_NOTIFY_ID, 0);
        final String text = intent.getStringExtra(EXTRA_ANSWER_TEXT);

        if (interactionId == null || interactionId.isEmpty() || optionId == null || optionId.isEmpty()) {
            Log.i(TAG, "approval action ignored: missing interactionId/optionId");
            return;
        }

        final PendingResult pending = goAsync();
        Thread t = new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    deliver(context, interactionId, optionId, sessionId, notifyId, label, text);
                } catch (Throwable e) {
                    Log.w(TAG, "deliver approval failed", e);
                } finally {
                    try { pending.finish(); } catch (Throwable ignored) { }
                }
            }
        }, "dsh-approval");
        t.setDaemon(true);
        t.start();
    }

    /** 后台线程直接提交（供 DshHost / 测试复用同一条链路） */
    static void submitAnswer(Context context, String interactionId, String optionId,
                             String sessionId, int notifyId, String label, String text) {
        try {
            deliver(context.getApplicationContext(), interactionId, optionId, sessionId,
                    notifyId, label, text);
        } catch (Throwable e) {
            Log.w(TAG, "submitAnswer failed", e);
        }
    }

    private static void deliver(Context ctx, String interactionId, String optionId,
                                String sessionId, int notifyId, String label, String text) {
        Notifications.ensureChannels(ctx);
        SharedPreferences p = DshHost.prefs(ctx);
        String base = HttpUtil.trimSlash(p.getString(DshHost.K_SERVER_URL, ""));
        String token = p.getString(DshHost.K_TOKEN, "");
        int status = 0;
        String error = null;
        if (base.isEmpty()) {
            error = "未配置服务器地址";
        } else {
            try {
                String url = base + "/m/interactions/" + HttpUtil.encodePathSegment(interactionId) + "/answer";
                JSONObject body = new JSONObject();
                body.put("optionId", optionId);
                body.put("text", text == null ? "" : text);
                HttpUtil.Resp r = HttpUtil.postJson(url, token, body.toString());
                status = r.status;
                if (!r.ok()) error = r.errorSummary();
            } catch (Throwable t) {
                error = t.getClass().getSimpleName();
            }
        }
        boolean ok = status >= 200 && status < 300 && error == null;
        int resultId = (notifyId != 0) ? notifyId
                : MonitorService.notifyIdFor(sessionId == null ? interactionId : sessionId, 3);
        String heading = ok ? ctx.getString(R.string.notify_approval_sent)
                : ctx.getString(R.string.notify_approval_failed);
        if (label != null && !label.isEmpty()) heading = heading + " · " + label;
        String body = ok ? (sessionId == null ? interactionId : sessionId)
                : (error == null ? "未知错误" : error);
        Notification n = Notifications.buildSimple(ctx,
                ok ? Notifications.CH_REPLIES : Notifications.CH_ALERTS,
                resultId, heading, body, sessionId);
        Notifications.notify(ctx, resultId, n);
        Log.i(TAG, "answer " + interactionId + "/" + optionId + " -> " + (ok ? "ok" : "fail " + error));
    }
}
