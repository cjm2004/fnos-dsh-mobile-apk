package com.dshmobile.app;

import android.app.Notification;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ThreadFactory;
import java.util.concurrent.TimeUnit;

/**
 * 前台服务：每 pollSeconds 拉 GET {serverUrl}/m/state（X-Auth），对比上一轮状态发系统通知。
 *
 * 通知规则：
 *   running true -> false（或 turnFinishedAt 变新）  -> 会话标题 + 最后回复（截断 120 字）
 *   lastAssistantTime 变新                          -> 同上
 *   needsInput false -> true                        -> 高优先级「等待你的输入」
 * 去重：同一会话同一 lastAssistantTime 只通知一次（SharedPreferences 持久化，服务重启也不重复）。
 */
public class MonitorService extends Service {

    private static final String TAG = "DshMonitor";

    public static final String ACTION_START = "com.dshmobile.app.START_MONITOR";
    public static final String ACTION_STOP = "com.dshmobile.app.STOP_MONITOR";
    public static final String ACTION_POLL_NOW = "com.dshmobile.app.POLL_NOW";

    static final int SERVICE_NOTIFY_ID = 0x1000;
    static final String STATE_PREFS = "dsh_monitor_state";

    private static volatile boolean running = false;

    public static boolean isRunning() {
        return running;
    }

    private static final class Snap {
        boolean running;
        long lastAssistantTime;
        boolean needsInput;
    }

    private ScheduledExecutorService scheduler;
    private final Map<String, Snap> snapshots = new HashMap<>();
    private volatile boolean stopping = false;
    private String lastServiceText = null;

    // =====================================================================
    // 生命周期
    // =====================================================================

    @Override
    public void onCreate() {
        super.onCreate();
        Log.i(TAG, "onCreate");
        Notifications.ensureChannels(this);
        scheduler = Executors.newSingleThreadScheduledExecutor(new ThreadFactory() {
            @Override
            public Thread newThread(Runnable r) {
                Thread t = new Thread(r, "dsh-monitor-poll");
                t.setDaemon(true);
                return t;
            }
        });
        startForegroundCompat();
        running = true;
        scheduleNext(500);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent == null ? null : intent.getAction();
        if (ACTION_STOP.equals(action)) {
            Log.i(TAG, "stop requested");
            stopSelf();
            return START_NOT_STICKY;
        }
        if (!running) {
            startForegroundCompat();
            running = true;
        }
        if (ACTION_POLL_NOW.equals(action)) {
            scheduleNext(0);
        }
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        Log.i(TAG, "onDestroy");
        stopping = true;
        running = false;
        if (scheduler != null) {
            scheduler.shutdownNow();
            scheduler = null;
        }
        snapshots.clear();
        try {
            stopForeground(true);
        } catch (Throwable ignored) { }
        super.onDestroy();
    }

    /** Android 15+ 对 dataSync 前台服务有 6 小时超时，收到就收尾 */
    @Override
    public void onTimeout(int startId) {
        Log.w(TAG, "foreground service timeout, stopping");
        stopSelf();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private void startForegroundCompat() {
        try {
            Notification n = Notifications.buildServiceNotification(this,
                    getString(R.string.notify_monitor_running), true);
            if (Build.VERSION.SDK_INT >= 29) {
                startForeground(SERVICE_NOTIFY_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
            } else {
                startForeground(SERVICE_NOTIFY_ID, n);
            }
        } catch (Throwable t) {
            Log.w(TAG, "startForeground failed", t);
        }
    }

    // =====================================================================
    // 轮询
    // =====================================================================

    private void scheduleNext(long explicitDelayMs) {
        if (stopping || scheduler == null) return;
        long delay = explicitDelayMs;
        if (delay < 0) {
            int secs = DshHost.prefs(this).getInt(DshHost.K_POLL, DshHost.DEFAULT_POLL_SECONDS);
            if (secs < 5) secs = 5;
            if (secs > 3600) secs = 3600;
            delay = secs * 1000L;
        }
        try {
            scheduler.schedule(new Runnable() {
                @Override
                public void run() {
                    try {
                        pollOnce();
                    } catch (Throwable t) {
                        Log.w(TAG, "poll error", t);
                    } finally {
                        scheduleNext(-1);
                    }
                }
            }, delay, TimeUnit.MILLISECONDS);
        } catch (RejectedExecutionException ignored) {
            // 服务正在销毁
        }
    }

    private void pollOnce() {
        if (stopping) return;
        SharedPreferences cfg = DshHost.prefs(this);
        String base = HttpUtil.trimSlash(cfg.getString(DshHost.K_SERVER_URL, ""));
        String token = cfg.getString(DshHost.K_TOKEN, "");
        if (base.isEmpty()) {
            updateServiceText("未配置服务器地址");
            return;
        }

        HttpUtil.Resp resp = HttpUtil.get(base + "/m/state?limit=80", token);
        if (!resp.ok()) {
            updateServiceText("连接失败 · " + shortError(resp));
            return;
        }

        JSONArray arr;
        try {
            JSONObject root = new JSONObject(resp.body);
            arr = root.optJSONArray("sessions");
        } catch (Throwable t) {
            updateServiceText("数据格式错误");
            return;
        }
        if (arr == null) {
            updateServiceText("数据格式错误");
            return;
        }

        SharedPreferences st = getSharedPreferences(STATE_PREFS, MODE_PRIVATE);
        boolean seeded = st.getBoolean("seeded", false);
        boolean appForeground = MainActivity.isForeground();
        SharedPreferences.Editor ed = st.edit();

        int runningCount = 0;
        int handled = 0;

        for (int i = 0; i < arr.length(); i++) {
            JSONObject s = arr.optJSONObject(i);
            if (s == null) continue;
            String id = s.optString("id", "");
            if (id.isEmpty()) continue;
            if (s.optBoolean("archived", false)) continue;

            boolean curRunning = s.optBoolean("running", false);
            // v3 起 needsInput 可能是数组（approval/question/other），空数组不代表"需要输入"；
            // 优先读 needsInputBool 兼容字段，再退回数组长度，最后才看旧布尔。
            boolean curNeedsInput = s.optBoolean("needsInputBool", false);
            if (!curNeedsInput) {
                JSONArray ni = s.optJSONArray("needsInput");
                if (ni != null) {
                    curNeedsInput = ni.length() > 0;
                } else {
                    curNeedsInput = s.optBoolean("needsInput", false);
                }
            }
            long lastAt = s.optLong("lastAssistantTime", 0L);
            long turnFinishedAt = s.optLong("turnFinishedAt", 0L);
            String title = s.optString("title", "");
            if (title == null || title.trim().isEmpty()) title = getString(R.string.session_fallback_title);
            String text = s.optString("lastAssistantText", "");

            if (curRunning) runningCount++;

            boolean seenRunning = st.getBoolean("rn_" + id, false);
            long seenLastAt = st.getLong("lat_" + id, 0L);
            boolean seenNeedsInput = st.getBoolean("ni_" + id, false);
            long seenTurnFinished = st.getLong("tf_" + id, 0L);

            Snap prev = snapshots.get(id);
            boolean wasRunning = prev != null ? prev.running : seenRunning;

            boolean finishedNow = (wasRunning && !curRunning)
                    || (seeded && turnFinishedAt > 0 && turnFinishedAt > seenTurnFinished);
            boolean newReply = seeded && lastAt > 0 && lastAt > seenLastAt;
            boolean newInput = seeded && curNeedsInput && !seenNeedsInput;

            if (seeded && !appForeground) {
                if (newInput) {
                    notifyNeedsInput(id, title, text);
                    handled++;
                } else if (finishedNow || newReply) {
                    notifyReply(id, title, text);
                    handled++;
                }
            }

            Snap cur = new Snap();
            cur.running = curRunning;
            cur.lastAssistantTime = lastAt;
            cur.needsInput = curNeedsInput;
            snapshots.put(id, cur);

            ed.putBoolean("rn_" + id, curRunning);
            ed.putBoolean("ni_" + id, curNeedsInput);
            if (lastAt > seenLastAt) ed.putLong("lat_" + id, lastAt);
            if (turnFinishedAt > seenTurnFinished) ed.putLong("tf_" + id, turnFinishedAt);
        }

        if (!seeded) {
            ed.putBoolean("seeded", true);
            Log.i(TAG, "baseline recorded, notifications start from next poll");
        }
        ed.putLong("lastPollAt", System.currentTimeMillis());
        ed.apply();

        String time = new SimpleDateFormat("HH:mm", Locale.getDefault()).format(new Date());
        updateServiceText("监听中 · " + time + " · " + runningCount + " 个运行中"
                + (handled > 0 ? " · 新通知 " + handled : ""));
    }

    // =====================================================================
    // 通知
    // =====================================================================

    private void notifyReply(String sessionId, String title, String text) {
        int notifyId = notifyIdFor(sessionId, 0);
        String body = Notifications.plain(text, 120);
        if (body.isEmpty()) body = "会话有新的回复";
        Notification n = Notifications.buildSessionNotification(this, Notifications.CH_REPLIES,
                notifyId, title, body, sessionId, true, false);
        Notifications.notify(this, notifyId, n);
        Log.i(TAG, "notify reply: " + sessionId + " / " + title);
    }

    private void notifyNeedsInput(String sessionId, String title, String text) {
        int notifyId = notifyIdFor(sessionId, 1);
        String body = Notifications.plain(text, 100);
        String content = body.isEmpty() ? title : title + " · " + body;

        // v3 可选：bridge 提供 /m/interactions 时，审批类等待直接给「同意 / 拒绝」按钮；
        // 没有该接口（404 / capabilities.approvals=false）时这一段整体跳过，行为与 v2 完全一致。
        Notification n = buildApprovalIfSupported(sessionId, notifyId, content);
        if (n == null) {
            n = Notifications.buildSessionNotification(this, Notifications.CH_ALERTS,
                    notifyId, getString(R.string.notify_needs_input_title), content, sessionId, true, false);
        }
        Notifications.notify(this, notifyId, n);
        Log.i(TAG, "notify needsInput: " + sessionId);
    }

    /** 审批通知（带动作按钮）；不具备条件时返回 null，由调用方退回普通提醒 */
    private Notification buildApprovalIfSupported(String sessionId, int notifyId, String content) {
        try {
            if (!Interactions.approvalsEnabled(this)) return null;
            JSONObject item = Interactions.findApproval(this, sessionId);
            if (item == null) return null;
            List<Notifications.ApprovalOption> options = Interactions.options(item, 3);
            if (options.isEmpty()) return null;
            Log.i(TAG, "approval actions enabled: " + Interactions.interactionId(item));
            return Notifications.buildApprovalNotification(this, notifyId,
                    getString(R.string.notify_approval_title), content, sessionId,
                    Interactions.interactionId(item), options);
        } catch (Throwable t) {
            Log.i(TAG, "approval notification skipped: " + t);
            return null;
        }
    }

    private void updateServiceText(String text) {
        if (text == null || text.equals(lastServiceText)) return;
        lastServiceText = text;
        try {
            Notification n = Notifications.buildServiceNotification(this, text, true);
            if (Build.VERSION.SDK_INT >= 29) {
                startForeground(SERVICE_NOTIFY_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
            } else {
                startForeground(SERVICE_NOTIFY_ID, n);
            }
        } catch (Throwable t) {
            Log.w(TAG, "update foreground notification failed", t);
        }
    }

    static int notifyIdFor(String sessionId, int kind) {
        int h = sessionId == null ? 0 : (sessionId.hashCode() & 0x7fffffff);
        return 0x100000 + (h % 900000) * 8 + kind;
    }

    private String shortError(HttpUtil.Resp r) {
        if (r.status == 0) return "网络错误";
        String s = r.errorSummary();
        return s.length() > 40 ? s.substring(0, 40) : s;
    }
}
