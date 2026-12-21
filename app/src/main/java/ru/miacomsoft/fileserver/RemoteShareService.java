package ru.miacomsoft.fileserver;

import android.util.Log;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.nio.file.NoSuchFileException;
import java.security.SecureRandom;
import java.security.cert.X509Certificate;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

import javax.net.ssl.HostnameVerifier;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLSession;
import javax.net.ssl.TrustManager;
import javax.net.ssl.X509TrustManager;

/**
 * RemoteShareService — прокси к удалённому FileServer.
 *
 * Адаптировано под Android:
 *   • TrustManager, принимающий самоподписанные сертификаты (как в AndroidBridge);
 *   • потоковая передача без буферизации в память;
 *   • увеличенные таймауты (мобильные сети);
 *   • session-кэш в памяти (теряется при kill процесса — это нормально,
 *     при первом обращении будет relogin).
 */
public class RemoteShareService {

    private static final String TAG = "RemoteShareService";

    private static final int  CONNECT_TIMEOUT_MS = 15000;
    private static final int  READ_TIMEOUT_MS    = 120000;
    private static final int  BUF                = 65536;
    private static final long TOKEN_MIN_TTL_MS   = 60_000L;

    // Кэш токенов: "url|user|pass" → session
    private static final Map<String, RemoteSession> SESSIONS = new ConcurrentHashMap<>();

    private static class RemoteSession {
        String baseUrl;
        String token;
        long   expiresAt;
    }

    // ============================================================
    // SSL — как в AndroidBridge: доверяем любым сертификатам
    // ============================================================

    private static volatile SSLContext sTrustAllSslContext;
    private static volatile HostnameVerifier sTrustAllHostnameVerifier;

    private static SSLContext getTrustAllSslContext() {
        SSLContext ctx = sTrustAllSslContext;
        if (ctx != null) return ctx;
        synchronized (RemoteShareService.class) {
            if (sTrustAllSslContext != null) return sTrustAllSslContext;
            try {
                SSLContext sc = SSLContext.getInstance("TLS");
                sc.init(null, new TrustManager[]{ new X509TrustManager() {
                    @Override public void checkClientTrusted(X509Certificate[] chain, String authType) {}
                    @Override public void checkServerTrusted(X509Certificate[] chain, String authType) {}
                    @Override public X509Certificate[] getAcceptedIssuers() { return new X509Certificate[0]; }
                }}, new SecureRandom());
                sTrustAllSslContext = sc;
                return sc;
            } catch (Exception e) {
                Log.w(TAG, "Cannot create trust-all SSLContext: " + e.getMessage());
                return null;
            }
        }
    }

    private static HostnameVerifier getTrustAllHostnameVerifier() {
        HostnameVerifier hv = sTrustAllHostnameVerifier;
        if (hv != null) return hv;
        synchronized (RemoteShareService.class) {
            if (sTrustAllHostnameVerifier != null) return sTrustAllHostnameVerifier;
            sTrustAllHostnameVerifier = new HostnameVerifier() {
                @Override public boolean verify(String hostname, SSLSession session) { return true; }
            };
            return sTrustAllHostnameVerifier;
        }
    }

    private static void configureHttps(HttpURLConnection conn) {
        if (conn instanceof HttpsURLConnection) {
            HttpsURLConnection hc = (HttpsURLConnection) conn;
            try {
                SSLContext sc = getTrustAllSslContext();
                if (sc != null) hc.setSSLSocketFactory(sc.getSocketFactory());
                hc.setHostnameVerifier(getTrustAllHostnameVerifier());
            } catch (Exception e) {
                Log.w(TAG, "SSL setup failed: " + e.getMessage());
            }
        }
    }

    private static HttpURLConnection open(HttpURLConnection conn) {
        configureHttps(conn);
        return conn;
    }

    // ============================================================
    // Sessions
    // ============================================================

    private static String sessionKey(Config.Share share) {
        String u = share.remoteUser == null ? "" : share.remoteUser;
        String p = share.remotePass == null ? "" : share.remotePass;
        return share.remoteUrl + "|" + u + "|" + p;
    }

    private static RemoteSession getSession(Config.Share share, boolean forceRelogin)
            throws IOException {
        String key = sessionKey(share);
        if (!forceRelogin) {
            RemoteSession s = SESSIONS.get(key);
            if (s != null && s.expiresAt - System.currentTimeMillis() > TOKEN_MIN_TTL_MS) {
                return s;
            }
        }
        return login(share);
    }

    private static RemoteSession login(Config.Share share) throws IOException {
        String url = share.remoteUrl + "/api/login";

        HttpURLConnection conn;
        try {
            conn = open((HttpURLConnection) new URL(url).openConnection());
        } catch (IOException e) {
            throw new IOException("Remote login: cannot connect to " + url
                    + " (" + e.getMessage() + ")", e);
        }
        conn.setRequestMethod("POST");
        conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
        conn.setReadTimeout(READ_TIMEOUT_MS);
        conn.setDoOutput(true);
        conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");

        JSONObject req = new JSONObject();
        try {
            req.put("user", share.remoteUser == null ? "" : share.remoteUser);
            req.put("pass", share.remotePass == null ? "" : share.remotePass);
        } catch (Exception ignored) {}

        try (OutputStream os = conn.getOutputStream()) {
            os.write(req.toString().getBytes(StandardCharsets.UTF_8));
        } catch (IOException e) {
            conn.disconnect();
            throw new IOException("Remote login: cannot send request: " + e.getMessage(), e);
        }

        int code = conn.getResponseCode();
        if (code != 200) {
            String err = readError(conn);
            conn.disconnect();
            throw new IOException("Remote login failed: HTTP " + code
                    + (err.isEmpty() ? "" : ": " + err));
        }

        String body = readAll(conn.getInputStream());
        conn.disconnect();

        JSONObject resp;
        try {
            resp = new JSONObject(body);
        } catch (Exception e) {
            throw new IOException("Remote login: invalid JSON response", e);
        }

        String token = resp.optString("token", "");
        if (token.isEmpty()) {
            throw new IOException("Remote login: no token in response");
        }
        long expiresAt = resp.optLong("expiresAt",
                System.currentTimeMillis() + 24L * 3600 * 1000);

        RemoteSession s = new RemoteSession();
        s.baseUrl = share.remoteUrl;
        s.token = token;
        s.expiresAt = expiresAt;
        SESSIONS.put(sessionKey(share), s);
        return s;
    }

    private static void invalidateSession(Config.Share share) {
        SESSIONS.remove(sessionKey(share));
    }

    public static void clearAllSessions() {
        SESSIONS.clear();
    }

    // ============================================================
    // Path building
    // ============================================================

    public static String buildRemotePath(Config.Share share, String relPath) {
        String phys = FileService.normalize(share.physical == null ? "" : share.physical);
        String rel  = FileService.normalize(relPath == null ? "" : relPath);
        if (phys.isEmpty()) return rel;
        if (rel.isEmpty())  return phys;
        return phys + "/" + rel;
    }

    private static String encodePath(String path) {
        if (path == null) return "";
        try {
            return URLEncoder.encode(path, "UTF-8").replace("+", "%20");
        } catch (Exception e) {
            return path;
        }
    }

    // ============================================================
    // LIST
    // ============================================================

    public static JSONObject list(Config.Share share, String relPath, boolean recursive)
            throws IOException {
        String remotePath = buildRemotePath(share, relPath);

        for (int attempt = 0; attempt < 2; attempt++) {
            RemoteSession s = getSession(share, attempt > 0);
            String url = share.remoteUrl + "/api/list?path=" + encodePath(remotePath)
                    + "&recursive=" + (recursive ? "1" : "0");

            HttpURLConnection conn = open((HttpURLConnection) new URL(url).openConnection());
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(READ_TIMEOUT_MS);
            conn.setRequestProperty("Authorization", "Bearer " + s.token);

            int code = conn.getResponseCode();
            if (code == 401 && attempt == 0) {
                conn.disconnect();
                invalidateSession(share);
                continue;
            }
            if (code == 404) {
                conn.disconnect();
                throw new NoSuchFileException(remotePath);
            }
            if (code == 403) {
                conn.disconnect();
                throw new SecurityException("Remote access denied: " + remotePath);
            }
            if (code != 200) {
                String err = readError(conn);
                conn.disconnect();
                throw new IOException("Remote list returned " + code
                        + (err.isEmpty() ? "" : ": " + err));
            }
            String body = readAll(conn.getInputStream());
            conn.disconnect();
            try {
                return new JSONObject(body);
            } catch (Exception e) {
                throw new IOException("Remote list: invalid JSON response", e);
            }
        }
        throw new IOException("Remote list failed after retry");
    }

    // ============================================================
    // STAT
    // ============================================================

    public static JSONObject stat(Config.Share share, String relPath) throws IOException {
        String remotePath = buildRemotePath(share, relPath);

        for (int attempt = 0; attempt < 2; attempt++) {
            RemoteSession s = getSession(share, attempt > 0);
            String url = share.remoteUrl + "/api/stat?path=" + encodePath(remotePath);

            HttpURLConnection conn = open((HttpURLConnection) new URL(url).openConnection());
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(READ_TIMEOUT_MS);
            conn.setRequestProperty("Authorization", "Bearer " + s.token);

            int code = conn.getResponseCode();
            if (code == 401 && attempt == 0) {
                conn.disconnect();
                invalidateSession(share);
                continue;
            }
            if (code == 404) {
                conn.disconnect();
                throw new NoSuchFileException(remotePath);
            }
            if (code == 403) {
                conn.disconnect();
                throw new SecurityException("Remote access denied: " + remotePath);
            }
            if (code != 200) {
                String err = readError(conn);
                conn.disconnect();
                throw new IOException("Remote stat returned " + code
                        + (err.isEmpty() ? "" : ": " + err));
            }
            String body = readAll(conn.getInputStream());
            conn.disconnect();
            try {
                return new JSONObject(body);
            } catch (Exception e) {
                throw new IOException("Remote stat: invalid JSON response", e);
            }
        }
        throw new IOException("Remote stat failed after retry");
    }

    // ============================================================
    // READ (streaming, Range)
    // ============================================================

    public static class ReadResult {
        public int status;
        public String contentType;
        public long contentLength;
        public String contentRange;
        public String acceptRanges;
        public InputStream body;
        HttpURLConnection _conn;

        public void close() {
            if (body != null) {
                try { body.close(); } catch (IOException ignored) {}
            }
            if (_conn != null) {
                try { _conn.disconnect(); } catch (Exception ignored) {}
            }
        }
    }

    public static ReadResult read(Config.Share share, String relPath, String rangeHeader)
            throws IOException {
        String remotePath = buildRemotePath(share, relPath);

        for (int attempt = 0; attempt < 2; attempt++) {
            RemoteSession s = getSession(share, attempt > 0);
            String url = share.remoteUrl + "/api/read?path=" + encodePath(remotePath);

            HttpURLConnection conn = open((HttpURLConnection) new URL(url).openConnection());
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(READ_TIMEOUT_MS);
            conn.setRequestProperty("Authorization", "Bearer " + s.token);
            if (rangeHeader != null && !rangeHeader.isEmpty()) {
                conn.setRequestProperty("Range", rangeHeader);
            }

            int code = conn.getResponseCode();
            if (code == 401 && attempt == 0) {
                conn.disconnect();
                invalidateSession(share);
                continue;
            }
            if (code == 404) {
                conn.disconnect();
                throw new NoSuchFileException(remotePath);
            }
            if (code == 403) {
                conn.disconnect();
                throw new SecurityException("Remote access denied: " + remotePath);
            }
            if (code != 200 && code != 206) {
                String err = readError(conn);
                conn.disconnect();
                throw new IOException("Remote read returned " + code
                        + (err.isEmpty() ? "" : ": " + err));
            }

            ReadResult r = new ReadResult();
            r.status = code;
            r.contentType = conn.getContentType();
            r.contentLength = conn.getContentLengthLong();
            r.acceptRanges = conn.getHeaderField("Accept-Ranges");
            r.contentRange = conn.getHeaderField("Content-Range");
            r.body = conn.getInputStream();
            r._conn = conn;
            return r;
        }
        throw new IOException("Remote read failed after retry");
    }

    // ============================================================
    // WRITE (streaming PUT)
    // ============================================================

    public static long write(Config.Share share, String relPath,
                             InputStream in, long contentLength, String contentType)
            throws IOException, QuotaService.QuotaExceededException {
        String remotePath = buildRemotePath(share, relPath);

        for (int attempt = 0; attempt < 2; attempt++) {
            RemoteSession s = getSession(share, attempt > 0);
            String url = share.remoteUrl + "/api/write?path=" + encodePath(remotePath);

            HttpURLConnection conn = open((HttpURLConnection) new URL(url).openConnection());
            conn.setRequestMethod("PUT");
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(READ_TIMEOUT_MS);
            conn.setDoOutput(true);
            conn.setRequestProperty("Authorization", "Bearer " + s.token);
            conn.setRequestProperty("Content-Type",
                    contentType == null || contentType.isEmpty()
                            ? "application/octet-stream" : contentType);

            if (contentLength >= 0) {
                conn.setFixedLengthStreamingMode(contentLength);
            } else {
                conn.setChunkedStreamingMode(BUF);
            }

            long total = 0;
            try (OutputStream os = conn.getOutputStream()) {
                byte[] buf = new byte[BUF];
                int n;
                while ((n = in.read(buf)) > 0) {
                    os.write(buf, 0, n);
                    total += n;
                }
            } catch (IOException io) {
                conn.disconnect();
                throw io;
            }

            int code;
            try {
                code = conn.getResponseCode();
            } catch (IOException io) {
                conn.disconnect();
                throw new IOException("Remote write: cannot read response: " + io.getMessage(), io);
            }

            if (code == 401 && attempt == 0) {
                conn.disconnect();
                invalidateSession(share);
                throw new IOException("Remote write: unauthorized (retry not possible)");
            }
            if (code == 507) {
                String body = readError(conn);
                conn.disconnect();
                throw parseQuotaExceeded(body);
            }
            if (code != 200) {
                String err = readError(conn);
                conn.disconnect();
                throw new IOException("Remote write returned " + code
                        + (err.isEmpty() ? "" : ": " + err));
            }
            conn.disconnect();
            return total;
        }
        throw new IOException("Remote write failed after retry");
    }

    // ============================================================
    // MKDIR / DELETE / MOVE / COPY
    // ============================================================

    public static void mkdir(Config.Share share, String relPath) throws IOException {
        String remotePath = buildRemotePath(share, relPath);
        simpleRequest(share, "POST", "/api/mkdir?path=" + encodePath(remotePath), "mkdir");
    }

    public static void delete(Config.Share share, String relPath) throws IOException {
        String remotePath = buildRemotePath(share, relPath);
        simpleRequest(share, "DELETE", "/api/delete?path=" + encodePath(remotePath), "delete");
    }

    public static void move(Config.Share share, String fromRel, String toRel) throws IOException {
        String fromP = buildRemotePath(share, fromRel);
        String toP   = buildRemotePath(share, toRel);
        String path  = "/api/move?from=" + encodePath(fromP) + "&to=" + encodePath(toP);
        simpleRequest(share, "POST", path, "move");
    }

    public static void copy(Config.Share share, String fromRel, String toRel) throws IOException {
        String fromP = buildRemotePath(share, fromRel);
        String toP   = buildRemotePath(share, toRel);
        String path  = "/api/copy?from=" + encodePath(fromP) + "&to=" + encodePath(toP);
        simpleRequest(share, "POST", path, "copy");
    }

    public static void moveBetween(Config.Share shareFrom, String fromRel,
                                   Config.Share shareTo, String toRel) throws IOException {
        if (!shareFrom.remoteUrl.equals(shareTo.remoteUrl)) {
            throw new IOException("Cannot move between different remote servers");
        }
        String fromP = buildRemotePath(shareFrom, fromRel);
        String toP   = buildRemotePath(shareTo, toRel);
        String path  = "/api/move?from=" + encodePath(fromP) + "&to=" + encodePath(toP);
        simpleRequest(shareFrom, "POST", path, "move");
    }

    public static void copyBetween(Config.Share shareFrom, String fromRel,
                                   Config.Share shareTo, String toRel) throws IOException {
        if (!shareFrom.remoteUrl.equals(shareTo.remoteUrl)) {
            throw new IOException("Cannot copy between different remote servers");
        }
        String fromP = buildRemotePath(shareFrom, fromRel);
        String toP   = buildRemotePath(shareTo, toRel);
        String path  = "/api/copy?from=" + encodePath(fromP) + "&to=" + encodePath(toP);
        simpleRequest(shareFrom, "POST", path, "copy");
    }

    // ============================================================
    // Helpers
    // ============================================================

    private static void simpleRequest(Config.Share share, String method,
                                      String pathAndQuery, String op) throws IOException {
        for (int attempt = 0; attempt < 2; attempt++) {
            RemoteSession s = getSession(share, attempt > 0);
            String url = share.remoteUrl + pathAndQuery;

            HttpURLConnection conn = open((HttpURLConnection) new URL(url).openConnection());
            conn.setRequestMethod(method);
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(READ_TIMEOUT_MS);
            conn.setRequestProperty("Authorization", "Bearer " + s.token);

            int code = conn.getResponseCode();
            if (code == 401 && attempt == 0) {
                conn.disconnect();
                invalidateSession(share);
                continue;
            }
            if (code == 404) {
                String err = readError(conn);
                conn.disconnect();
                if ("DELETE".equals(method)) return;
                throw new NoSuchFileException(err);
            }
            if (code == 403) {
                conn.disconnect();
                throw new SecurityException("Remote access denied: " + pathAndQuery);
            }
            if (code != 200) {
                String err = readError(conn);
                conn.disconnect();
                throw new IOException("Remote " + op + " returned " + code
                        + (err.isEmpty() ? "" : ": " + err));
            }
            try { readAll(conn.getInputStream()); } catch (Exception ignored) {}
            conn.disconnect();
            return;
        }
        throw new IOException("Remote " + op + " failed after retry");
    }

    private static String readAll(InputStream is) throws IOException {
        if (is == null) return "";
        try (BufferedReader br = new BufferedReader(
                new InputStreamReader(is, StandardCharsets.UTF_8))) {
            StringBuilder sb = new StringBuilder();
            String line;
            while ((line = br.readLine()) != null) sb.append(line).append('\n');
            return sb.toString();
        }
    }

    private static String readError(HttpURLConnection conn) {
        try (InputStream es = conn.getErrorStream()) {
            if (es == null) return "";
            ByteArrayOutputStream baos = new ByteArrayOutputStream();
            byte[] buf = new byte[2048];
            int n;
            while ((n = es.read(buf)) > 0) baos.write(buf, 0, n);
            String s = baos.toString("utf-8").trim();
            return s.length() > 200 ? s.substring(0, 200) + "…" : s;
        } catch (Exception e) {
            return "";
        }
    }

    private static QuotaService.QuotaExceededException parseQuotaExceeded(String body) {
        try {
            JSONObject o = new JSONObject(body);
            return new QuotaService.QuotaExceededException(
                    o.optString("error", "Quota exceeded"),
                    o.optString("scope", "remote"),
                    o.optLong("quotaMb", -1),
                    o.optLong("usedBytes", 0),
                    o.optLong("freeBytes", 0),
                    o.optLong("deltaBytes", 0));
        } catch (Exception e) {
            return new QuotaService.QuotaExceededException(
                    "Quota exceeded on remote", "remote", -1, 0, 0, 0);
        }
    }

    // ============================================================
    // Отдача файла в HttpExchange (streaming + Range)
    // ============================================================

    public static void serveToHttpExchange(com.sun.net.httpserver.HttpExchange ex,
                                           Config.Share share, String relPath)
            throws Exception {
        String method = ex.getRequestMethod().toUpperCase();
        boolean isHead = "HEAD".equals(method);
        if (!isHead && !"GET".equals(method)) {
            FileServer.sendError(ex, 405, "Method not allowed");
            return;
        }

        String rangeHeader = ex.getRequestHeaders().getFirst("Range");

        ReadResult rr;
        try {
            rr = read(share, relPath, rangeHeader);
        } catch (NoSuchFileException e) {
            FileServer.sendError(ex, 404, "Not a file");
            return;
        } catch (SecurityException e) {
            FileServer.sendError(ex, 403, "Forbidden: " + e.getMessage());
            return;
        } catch (IOException e) {
            FileServer.sendError(ex, 502, "Remote error: " + e.getMessage());
            return;
        }

        try {
            FileServer.handleCors(ex);
            String ct = rr.contentType;
            if (ct == null || ct.isEmpty()) ct = "application/octet-stream";
            ex.getResponseHeaders().set("Content-Type", ct);
            if (rr.acceptRanges != null && !rr.acceptRanges.isEmpty()) {
                ex.getResponseHeaders().set("Accept-Ranges", rr.acceptRanges);
            } else {
                ex.getResponseHeaders().set("Accept-Ranges", "bytes");
            }
            ex.getResponseHeaders().set("Cache-Control", "no-cache");
            ex.getResponseHeaders().set("X-Content-Type-Options", "nosniff");
            if (rr.contentRange != null && !rr.contentRange.isEmpty()) {
                ex.getResponseHeaders().set("Content-Range", rr.contentRange);
            }

            long cl = rr.contentLength;
            if (isHead) {
                if (cl >= 0) ex.getResponseHeaders().set("Content-Length", String.valueOf(cl));
                ex.sendResponseHeaders(rr.status, -1);
                ex.close();
                return;
            }

            if (cl >= 0) {
                ex.sendResponseHeaders(rr.status, cl);
            } else {
                ex.sendResponseHeaders(rr.status, 0);
            }

            try (OutputStream os = ex.getResponseBody()) {
                byte[] buf = new byte[65536];
                int n;
                while ((n = rr.body.read(buf)) > 0) {
                    os.write(buf, 0, n);
                }
            }
        } finally {
            rr.close();
        }
    }
}