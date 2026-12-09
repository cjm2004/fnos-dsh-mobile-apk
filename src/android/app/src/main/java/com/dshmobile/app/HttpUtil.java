package com.dshmobile.app;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/** 服务端（Bridge）调用的小工具：同步 HTTP + 统一超时 + X-Auth。 */
final class HttpUtil {

    static final int CONNECT_TIMEOUT_MS = 10000;
    static final int READ_TIMEOUT_MS = 15000;
    /** 大 body（附件上传）单独放宽读超时：服务端处理慢不至于立刻失败 */
    static final int UPLOAD_READ_TIMEOUT_MS = 120000;
    /** 超过 1MB 的 body 视为"上传" */
    static final int LARGE_BODY_THRESHOLD = 1024 * 1024;

    static final class Resp {
        final int status;
        final String body;

        Resp(int status, String body) {
            this.status = status;
            this.body = body == null ? "" : body;
        }

        boolean ok() {
            return status >= 200 && status < 300;
        }

        String errorSummary() {
            if (ok()) return "";
            String snippet = body.length() > 200 ? body.substring(0, 200) : body;
            return "HTTP " + status + (snippet.isEmpty() ? "" : " " + snippet);
        }
    }

    private HttpUtil() { }

    static String trimSlash(String url) {
        if (url == null) return "";
        String s = url.trim();
        while (s.endsWith("/")) s = s.substring(0, s.length() - 1);
        return s;
    }

    static Resp get(String url, String token) {
        return request("GET", url, token, null, null);
    }

    static Resp postJson(String url, String token, String bodyJson) {
        return request("POST", url, token, null, bodyJson);
    }

    static Resp postJson(String url, String token, String bodyJson, int readTimeoutMs) {
        return request("POST", url, token, null, bodyJson, readTimeoutMs);
    }

    static Resp request(String method, String url, String token, String extraHeaders,
                        String bodyJson) {
        return request(method, url, token, extraHeaders, bodyJson, 0);
    }

    /**
     * readTimeoutMs <= 0 时按 body 长度自适应：body > 1MB 用 120s，否则用默认 15s。
     * body 一次性编码成完整 byte[] 后用固定长度流写出——不做 8KB 分块拼接，因此不会截断。
     */
    static Resp request(String method, String url, String token, String extraHeaders,
                        String bodyJson, int readTimeoutMs) {
        HttpURLConnection conn = null;
        try {
            byte[] payload = bodyJson == null ? null : bodyJson.getBytes(StandardCharsets.UTF_8);
            int timeout = readTimeoutMs;
            if (timeout <= 0) {
                timeout = (payload != null && payload.length > LARGE_BODY_THRESHOLD)
                        ? UPLOAD_READ_TIMEOUT_MS : READ_TIMEOUT_MS;
            }
            conn = (HttpURLConnection) new URL(url).openConnection();
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(timeout);
            conn.setRequestMethod(method);
            conn.setUseCaches(false);
            conn.setInstanceFollowRedirects(true);
            conn.setRequestProperty("Accept", "application/json");
            conn.setRequestProperty("Accept-Encoding", "identity");
            if (token != null && !token.isEmpty()) conn.setRequestProperty("X-Auth", token);
            if (payload != null) {
                conn.setDoOutput(true);
                conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
                conn.setFixedLengthStreamingMode(payload.length);
                OutputStream os = conn.getOutputStream();
                try {
                    os.write(payload);
                } finally {
                    try { os.flush(); } catch (Throwable ignored) { }
                    os.close();
                }
            }
            int status = conn.getResponseCode();
            InputStream in = (status >= 400) ? conn.getErrorStream() : conn.getInputStream();
            return new Resp(status, readAll(in));
        } catch (Throwable t) {
            return new Resp(0, "{\"error\":" + JSONObject.quote(String.valueOf(t)) + "}");
        } finally {
            if (conn != null) {
                try { conn.disconnect(); } catch (Throwable ignored) { }
            }
        }
    }

    static String readAll(InputStream in) {
        if (in == null) return "";
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        try {
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) > 0) bos.write(buf, 0, n);
            return new String(bos.toByteArray(), StandardCharsets.UTF_8);
        } catch (Throwable t) {
            return new String(bos.toByteArray(), StandardCharsets.UTF_8);
        } finally {
            try { in.close(); } catch (Throwable ignored) { }
        }
    }

    /** 路径段编码（空格用 %20，避免目录拼接出错） */
    static String encodePathSegment(String s) {
        try {
            return java.net.URLEncoder.encode(s, "UTF-8").replace("+", "%20");
        } catch (Throwable t) {
            return s;
        }
    }
}
