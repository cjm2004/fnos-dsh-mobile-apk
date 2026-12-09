package com.dshmobile.app;

import android.content.Context;
import android.content.SharedPreferences;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;

/**
 * v3 可选能力：/m/interactions（审批/提问应答）。
 *
 * bridge 侧尚未提供该接口（GET /m/capabilities 里 approvals=false 或直接 404）时，
 * approvalsEnabled() 返回 false，MonitorService 就照 v2 那样只弹普通提醒，一切行为不变。
 * 一旦 bridge 支持，审批类等待会带上「同意 / 拒绝」按钮（ApprovalReceiver 负责 POST）。
 */
final class Interactions {

    private static final String TAG = "DshInteract";
    private static final String PREFS = "dsh_caps";
    private static final long CAPS_TTL_MS = 10L * 60 * 1000;
    private static final long CAPS_TTL_FAIL_MS = 60L * 1000;

    private Interactions() { }

    /** 是否支持审批应答（结果缓存：成功 10 分钟 / 探测失败 1 分钟） */
    static boolean approvalsEnabled(Context c) {
        SharedPreferences p = c.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        long at = p.getLong("approvalsAt", 0L);
        long ttl = p.getLong("approvalsTtl", CAPS_TTL_MS);
        if (at > 0 && System.currentTimeMillis() - at < ttl) {
            return p.getBoolean("approvals", false);
        }
        boolean supported = false;
        long nextTtl = CAPS_TTL_FAIL_MS;
        try {
            String base = base(c);
            if (!base.isEmpty()) {
                HttpUtil.Resp r = HttpUtil.get(base + "/m/capabilities", token(c));
                if (r.ok()) {
                    JSONObject o = new JSONObject(r.body);
                    supported = o.optBoolean("approvals", false);
                    if (supported) nextTtl = CAPS_TTL_MS;
                } else {
                    Log.i(TAG, "capabilities not available: " + r.status);
                }
            }
        } catch (Throwable t) {
            Log.i(TAG, "capabilities probe failed: " + t);
        }
        p.edit().putLong("approvalsAt", System.currentTimeMillis())
                .putLong("approvalsTtl", nextTtl)
                .putBoolean("approvals", supported).apply();
        Log.i(TAG, "approvals supported = " + supported);
        return supported;
    }

    /** 找某个会话当前的审批项；没有返回 null */
    static JSONObject findApproval(Context c, String sessionId) {
        if (sessionId == null || sessionId.isEmpty()) return null;
        try {
            String base = base(c);
            if (base.isEmpty()) return null;
            HttpUtil.Resp r = HttpUtil.get(base + "/m/interactions", token(c));
            if (!r.ok()) return null;
            JSONObject root = new JSONObject(r.body);
            JSONArray items = root.optJSONArray("items");
            if (items == null) return null;
            for (int i = 0; i < items.length(); i++) {
                JSONObject it = items.optJSONObject(i);
                if (it == null) continue;
                if (!sessionId.equals(it.optString("sessionId", ""))) continue;
                if (!"approval".equals(it.optString("kind", ""))) continue;
                if (it.optString("id", "").isEmpty()) continue;
                return it;
            }
        } catch (Throwable t) {
            Log.i(TAG, "findApproval failed: " + t);
        }
        return null;
    }

    /** 审批项的可选项（最多 max 个，只保留有真实 optionId 的） */
    static List<Notifications.ApprovalOption> options(JSONObject item, int max) {
        ArrayList<Notifications.ApprovalOption> out = new ArrayList<>();
        if (item == null) return out;
        JSONArray arr = item.optJSONArray("options");
        if (arr != null) {
            for (int i = 0; i < arr.length() && out.size() < max; i++) {
                JSONObject o = arr.optJSONObject(i);
                if (o == null) continue;
                String id = o.optString("id", "");
                if (id.isEmpty()) continue;
                out.add(new Notifications.ApprovalOption(id, o.optString("label", ""),
                        o.optString("kind", "")));
            }
        }
        if (out.isEmpty()) Log.i(TAG, "approval item has no usable options, fall back to plain notify");
        return out;
    }

    static String interactionId(JSONObject item) {
        return item == null ? "" : item.optString("id", "");
    }

    private static String base(Context c) {
        try {
            return HttpUtil.trimSlash(DshHost.prefs(c).getString(DshHost.K_SERVER_URL, ""));
        } catch (Throwable t) {
            return "";
        }
    }

    private static String token(Context c) {
        try {
            return DshHost.prefs(c).getString(DshHost.K_TOKEN, "");
        } catch (Throwable t) {
            return "";
        }
    }
}
