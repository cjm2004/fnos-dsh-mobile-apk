package com.dshmobile.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.RemoteInput;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.drawable.Icon;
import android.os.Build;
import android.util.Log;

/**
 * 通知渠道 + 通知构造的集中处。
 *   dsh_replies  默认重要性（会话回复 / 运行结束 / 发送结果）
 *   dsh_alerts   高重要性（等待你的输入）
 *   dsh_service  低重要性（前台常驻）
 */
public final class Notifications {

    private static final String TAG = "DshNotify";

    public static final String CH_REPLIES = "dsh_replies";
    public static final String CH_ALERTS = "dsh_alerts";
    public static final String CH_SERVICE = "dsh_service";

    private static final int COLOR_ACCENT = 0xFF4EA1FF;

    private Notifications() { }

    public static void ensureChannels(Context c) {
        NotificationManager nm = (NotificationManager) c.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;

        if (nm.getNotificationChannel(CH_REPLIES) == null) {
            NotificationChannel ch = new NotificationChannel(CH_REPLIES,
                    c.getString(R.string.channel_replies), NotificationManager.IMPORTANCE_DEFAULT);
            ch.setDescription(c.getString(R.string.channel_replies_desc));
            ch.enableVibration(true);
            nm.createNotificationChannel(ch);
        }
        if (nm.getNotificationChannel(CH_ALERTS) == null) {
            NotificationChannel ch = new NotificationChannel(CH_ALERTS,
                    c.getString(R.string.channel_alerts), NotificationManager.IMPORTANCE_HIGH);
            ch.setDescription(c.getString(R.string.channel_alerts_desc));
            ch.enableVibration(true);
            ch.enableLights(true);
            ch.setShowBadge(true);
            nm.createNotificationChannel(ch);
        }
        if (nm.getNotificationChannel(CH_SERVICE) == null) {
            NotificationChannel ch = new NotificationChannel(CH_SERVICE,
                    c.getString(R.string.channel_service), NotificationManager.IMPORTANCE_LOW);
            ch.setDescription(c.getString(R.string.channel_service_desc));
            ch.setShowBadge(false);
            ch.setSound(null, null);
            ch.enableVibration(false);
            nm.createNotificationChannel(ch);
        }
    }

    public static boolean canNotify(Context c) {
        try {
            if (Build.VERSION.SDK_INT >= 33
                    && c.checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS)
                    != PackageManager.PERMISSION_GRANTED) {
                return false;
            }
            NotificationManager nm = (NotificationManager) c.getSystemService(Context.NOTIFICATION_SERVICE);
            return nm != null && nm.areNotificationsEnabled();
        } catch (Throwable t) {
            return false;
        }
    }

    public static void notify(Context c, int id, Notification n) {
        if (!canNotify(c)) {
            Log.i(TAG, "notification suppressed (no permission) id=" + id);
            return;
        }
        try {
            NotificationManager nm = (NotificationManager) c.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) nm.notify(id, n);
        } catch (Throwable t) {
            Log.w(TAG, "notify failed id=" + id, t);
        }
    }

    /** 公共部分：图标 / 标题 / 正文 / 点击进入会话 / 渠道 / 优先级（动作由调用方自行追加） */
    private static Notification.Builder baseBuilder(Context c, String channelId, int notifyId,
                                                    String title, String text, String sessionId,
                                                    boolean ongoing) {
        Intent open = new Intent(c, MainActivity.class);
        open.setAction(Intent.ACTION_MAIN);
        open.addCategory(Intent.CATEGORY_LAUNCHER);
        open.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP
                | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        if (sessionId != null) open.putExtra(MainActivity.EXTRA_SESSION_ID, sessionId);
        int piFlags = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;
        PendingIntent contentIntent = PendingIntent.getActivity(c, notifyId, open, piFlags);

        Notification.Builder b = new Notification.Builder(c, channelId);
        b.setSmallIcon(R.drawable.ic_stat_dsh);
        b.setContentTitle(title == null || title.isEmpty() ? c.getString(R.string.session_fallback_title) : title);
        b.setContentText(text);
        b.setStyle(new Notification.BigTextStyle().bigText(text));
        b.setColor(COLOR_ACCENT);
        b.setAutoCancel(true);
        b.setWhen(System.currentTimeMillis());
        b.setShowWhen(true);
        b.setContentIntent(contentIntent);
        b.setCategory(Notification.CATEGORY_MESSAGE);
        b.setOngoing(ongoing);
        b.setPriority(channelId.equals(CH_ALERTS) ? Notification.PRIORITY_HIGH : Notification.PRIORITY_DEFAULT);

        return b;
    }

    /** 会话提醒（可带"回复"RemoteInput 动作） */
    public static Notification buildSessionNotification(Context c, String channelId, int notifyId,
                                                        String title, String text, String sessionId,
                                                        boolean withReply, boolean ongoing) {
        Notification.Builder b = baseBuilder(c, channelId, notifyId, title, text, sessionId, ongoing);
        if (withReply && sessionId != null && !sessionId.isEmpty()) {
            Intent replyIntent = new Intent(c, ReplyReceiver.class);
            replyIntent.setAction(ReplyReceiver.ACTION_REPLY);
            replyIntent.putExtra(ReplyReceiver.EXTRA_SESSION_ID, sessionId);
            replyIntent.putExtra(ReplyReceiver.EXTRA_NOTIFY_ID, notifyId);
            replyIntent.putExtra(ReplyReceiver.EXTRA_SESSION_TITLE, title);
            int replyFlags = PendingIntent.FLAG_UPDATE_CURRENT;
            if (Build.VERSION.SDK_INT >= 31) {
                replyFlags |= PendingIntent.FLAG_MUTABLE; // RemoteInput 需要可变 PendingIntent
            }
            PendingIntent replyPi = PendingIntent.getBroadcast(c, notifyId + 7, replyIntent, replyFlags);

            RemoteInput remoteInput = new RemoteInput.Builder(ReplyReceiver.KEY_REPLY_TEXT)
                    .setLabel(c.getString(R.string.notify_reply_hint))
                    .build();
            Notification.Action action = new Notification.Action.Builder(
                    Icon.createWithResource(c, R.drawable.ic_stat_dsh),
                    c.getString(R.string.notify_reply_action),
                    replyPi)
                    .addRemoteInput(remoteInput)
                    .setAllowGeneratedReplies(true)
                    .build();
            b.addAction(action);
        }
        return b.build();
    }

    /** 审批/提问的可选项（bridge /m/interactions 返回的 options 子集） */
    public static final class ApprovalOption {
        public final String id;
        public final String label;
        public final String kind;   // allow | deny | answer

        public ApprovalOption(String id, String label, String kind) {
            this.id = id == null ? "" : id;
            this.label = label == null ? "" : label;
            this.kind = kind == null ? "" : kind;
        }
    }

    /**
     * 审批提醒：带「同意 / 拒绝」动作按钮（v3 可选能力）。
     * 只有 bridge 提供 /m/interactions 且拿到真实 optionId 时才构造；
     * 否则 MonitorService 退回普通提醒（见 Interactions）。
     */
    public static Notification buildApprovalNotification(Context c, int notifyId, String title,
                                                         String text, String sessionId,
                                                         String interactionId,
                                                         java.util.List<ApprovalOption> options) {
        Notification.Builder b = baseBuilder(c, CH_ALERTS, notifyId, title, text, sessionId, false);
        if (options == null) return b.build();
        int added = 0;
        for (ApprovalOption opt : options) {
            if (opt == null || opt.id.isEmpty()) continue;
            Intent answer = new Intent(c, ApprovalReceiver.class);
            answer.setAction(ApprovalReceiver.ACTION_ANSWER);
            answer.putExtra(ApprovalReceiver.EXTRA_INTERACTION_ID, interactionId);
            answer.putExtra(ApprovalReceiver.EXTRA_OPTION_ID, opt.id);
            answer.putExtra(ApprovalReceiver.EXTRA_OPTION_LABEL, opt.label);
            answer.putExtra(ApprovalReceiver.EXTRA_SESSION_ID, sessionId);
            answer.putExtra(ApprovalReceiver.EXTRA_NOTIFY_ID, notifyId);
            int flags = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;
            PendingIntent pi = PendingIntent.getBroadcast(c, notifyId + 16 + added, answer, flags);
            String label = opt.label.isEmpty()
                    ? (opt.kind.equals("deny") ? c.getString(R.string.notify_deny_action)
                        : c.getString(R.string.notify_approve_action))
                    : opt.label;
            b.addAction(new Notification.Action.Builder(
                    Icon.createWithResource(c, R.drawable.ic_stat_dsh), label, pi).build());
            added++;
            if (added >= 3) break;
        }
        return b.build();
    }

    /** 前台常驻通知 */
    public static Notification buildServiceNotification(Context c, String text, boolean alertOnly) {
        Intent open = new Intent(c, MainActivity.class);
        open.setAction(Intent.ACTION_MAIN);
        open.addCategory(Intent.CATEGORY_LAUNCHER);
        open.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP
                | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        int piFlags = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;
        PendingIntent contentIntent = PendingIntent.getActivity(c, 1, open, piFlags);

        Notification.Builder b = new Notification.Builder(c, CH_SERVICE);
        b.setSmallIcon(R.drawable.ic_stat_dsh);
        b.setContentTitle(c.getString(R.string.app_name));
        b.setContentText(text);
        b.setColor(COLOR_ACCENT);
        b.setOngoing(true);
        b.setOnlyAlertOnce(alertOnly);
        b.setShowWhen(false);
        b.setContentIntent(contentIntent);
        b.setCategory(Notification.CATEGORY_SERVICE);
        b.setPriority(Notification.PRIORITY_LOW);
        return b.build();
    }

    /** 普通文本通知（发送结果等），不带动作 */
    public static Notification buildSimple(Context c, String channelId, int notifyId,
                                           String title, String text, String sessionId) {
        return buildSessionNotification(c, channelId, notifyId, title, text, sessionId, false, false);
    }

    /**
     * 通知正文用：先去掉 Markdown 标记（**、`、#、|、列表符、链接语法）再截断，
     * 避免手机通知栏里出现 "执行到此**必须停下**——" 这类原始标记。
     */
    public static String plain(String text, int max) {
        if (text == null) return "";
        String s = text;
        s = s.replaceAll("(?s)```[a-zA-Z0-9+#-]*", " ");        // 代码块围栏
        s = s.replaceAll("<[^>]{1,120}>", " ");                     // 简易 HTML 标签
        s = s.replace("`", "").replace("**", "").replace("__", "");
        s = s.replaceAll("(?m)^\\s{0,3}#{1,6}\\s*", " ");          // 标题
        s = s.replaceAll("(?m)^\\s{0,3}>\\s?", " ");               // 引用
        s = s.replaceAll("(?m)^\\s{0,3}[-*+]\\s+", " ");           // 无序列表
        s = s.replaceAll("(?m)^\\s{0,3}\\d+[.)]\\s+", " ");        // 有序列表
        s = s.replace("|", " ").replace("---", " ");
        s = s.replaceAll("!?\\[([^\\]]{0,80})\\]\\([^)]{0,200}\\)", "$1"); // 链接/图片
        return truncate(s, max);
    }

    /** 正文截断（按字符，不破坏代理对），并压缩空白 */
    public static String truncate(String text, int max) {
        if (text == null) return "";
        String s = text.replace('\r', ' ').replace('\n', ' ').replace('\t', ' ').trim();
        while (s.contains("  ")) s = s.replace("  ", " ");
        if (s.codePointCount(0, s.length()) <= max) return s;
        int end = s.offsetByCodePoints(0, max);
        return s.substring(0, end) + "…";
    }
}
