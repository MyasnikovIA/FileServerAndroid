package ru.miacomsoft.fileserver;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.file.DirectoryStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.StandardOpenOption;
import java.security.SecureRandom;
import java.security.cert.X509Certificate;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

import javax.net.ssl.HostnameVerifier;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLSession;
import javax.net.ssl.TrustManager;
import javax.net.ssl.X509TrustManager;

public class ServerCopyService {

    private static final int  BUF              = 256 * 1024;   // 256 KB
    private static final int  CONNECT_TIMEOUT  = 15000;
    private static final int  READ_TIMEOUT     = 120000;
    private static final long PROGRESS_STEP    = 1024 * 1024;  // 1 MB
    private static final long PROGRESS_TIME_MS = 500;
    private static final int  PARALLEL_TASKS   = 2;

    private final Map<String, Task> tasks = new ConcurrentHashMap<>();
    private final ExecutorService exec =
            Executors.newFixedThreadPool(PARALLEL_TASKS, r -> {
                Thread t = new Thread(r, "ServerCopy");
                t.setDaemon(true);
                return t;
            });

    // ============================================================
    // SSL trust-all (для самоподписанных сертификатов на удалённых)
    // ============================================================

    private static volatile SSLContext sTrustAllSslContext;
    private static volatile HostnameVerifier sTrustAllHostnameVerifier;

    private static SSLContext getTrustAllSslContext() {
        SSLContext ctx = sTrustAllSslContext;
        if (ctx != null) return ctx;
        synchronized (ServerCopyService.class) {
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
                return null;
            }
        }
    }

    private static HostnameVerifier getTrustAllHostnameVerifier() {
        HostnameVerifier hv = sTrustAllHostnameVerifier;
        if (hv != null) return hv;
        synchronized (ServerCopyService.class) {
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
            } catch (Exception ignored) {}
        }
    }

    private static HttpURLConnection openHttp(String url) throws IOException {
        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        configureHttps(conn);
        return conn;
    }

    // ============================================================
    // Task
    // ============================================================

    public static class Task {
        public String id;
        /** "local" | "push" | "pull" | "relay" */
        public String mode;

        public String srcPath;
        public String srcUrl;
        public String srcToken;
        public String dstPath;
        public String dstUrl;
        public String dstToken;

        public String username;
        public boolean isAnonymous;

        public volatile String  status          = "queued";
        public volatile long    bytesDone       = 0;
        public volatile long    bytesTotal      = -1;
        public volatile String  error           = null;
        public volatile long    startedAt       = 0;
        public volatile long    finishedAt      = 0;
        public volatile boolean cancelRequested = false;

        public JSONObject toJson() {
            JSONObject o = new JSONObject();
            try {
                o.put("taskId", id);
                o.put("mode", mode);
                if (srcPath  != null) o.put("srcPath",  srcPath);
                if (srcUrl   != null) o.put("srcUrl",   srcUrl);
                if (dstPath  != null) o.put("dstPath",  dstPath);
                if (dstUrl   != null) o.put("dstUrl",   dstUrl);
                o.put("status",     status);
                o.put("bytesDone",  bytesDone);
                o.put("bytesTotal", bytesTotal);
                if (error != null) o.put("error", error);
                o.put("startedAt",  startedAt);
                o.put("finishedAt", finishedAt);
                if (bytesTotal > 0) {
                    o.put("percent", Math.min(100,
                            (int) (bytesDone * 100L / bytesTotal)));
                }
            } catch (Exception ignored) {}
            return o;
        }
    }

    // ============================================================
    // Публичный API
    // ============================================================

    public Task start(Task t) {
        t.id = UUID.randomUUID().toString().replace("-", "").substring(0, 16);
        t.status = "queued";
        tasks.put(t.id, t);
        broadcast("copy-start", t);
        exec.submit(() -> runTask(t));
        return t;
    }

    public Task get(String taskId)   { return tasks.get(taskId); }
    public Map<String, Task> list()  { return tasks; }

    public boolean cancel(String taskId) {
        Task t = tasks.get(taskId);
        if (t == null) return false;
        t.cancelRequested = true;
        return true;
    }

    public void shutdown() {
        exec.shutdownNow();
        tasks.clear();
    }

    // ============================================================
    // Исполнение
    // ============================================================

    private void runTask(Task t) {
        t.status    = "running";
        t.startedAt = System.currentTimeMillis();
        broadcast("copy-progress", t);

        try {
            AuthService.Session session = reResolveSession(t);
            switch (t.mode) {
                case "local": runLocal(t, session); break;
                case "push":  runPush(t, session);  break;
                case "pull":  runPull(t, session);  break;
                case "relay": runRelay(t);          break;
                default: throw new IllegalArgumentException(
                        "Unknown mode: " + t.mode);
            }
            t.status = t.cancelRequested ? "canceled" : "done";
        } catch (Exception e) {
            t.status = "error";
            t.error  = e.getClass().getSimpleName()
                    + (e.getMessage() != null ? ": " + e.getMessage() : "");
        } finally {
            t.finishedAt = System.currentTimeMillis();
            broadcast("copy-done", t);
        }
    }

    private AuthService.Session reResolveSession(Task t) throws Exception {
        AuthService auth = FileServer.auth();
        if (auth == null) throw new IllegalStateException("Server not running");
        if (t.isAnonymous) {
            AuthService.Session s = new AuthService.Session();
            s.anonymous = true;
            return s;
        }
        Config.User u = auth.config().users.get(t.username);
        if (u == null) throw new SecurityException(
                "User no longer exists: " + t.username);
        AuthService.Session s = new AuthService.Session();
        s.username  = t.username;
        s.anonymous = false;
        s.user      = u;
        return s;
    }

    // ------------------------------------------------------------
    // LOCAL: копия внутри сервера (может быть mixed local↔remote)
    // ------------------------------------------------------------

    private void runLocal(Task t, AuthService.Session session) throws Exception {
        VirtualResolver.Resolved src = VirtualResolver.resolve(
                FileServer.auth(), session, t.srcPath, "read");
        VirtualResolver.Resolved dst = VirtualResolver.resolve(
                FileServer.auth(), session, t.dstPath, "write");

        // NEW: если один из концов — remote-share, идём в mixed-режим
        if (src.isRemote || dst.isRemote) {
            runLocalMixed(t, session, src, dst);
            return;
        }

        // Чисто локальный случай
        if (!Files.exists(src.physicalPath)) {
            throw new IOException("Source not found: " + t.srcPath);
        }
        t.bytesTotal = FileService.sizeOf(src.physicalPath);

        if (t.bytesTotal > 0) {
            FileServer.quota().checkWriteQuota(dst.share, session, t.bytesTotal);
        }

        copyRecursive(src.physicalPath, dst.physicalPath, t);
    }

    private void runLocalMixed(Task t, AuthService.Session session,
                               VirtualResolver.Resolved src,
                               VirtualResolver.Resolved dst) throws Exception {
        // Размер (best effort) для прогресса
        long total = 0;
        try {
            if (src.isRemote) {
                JSONObject st = RemoteShareService.stat(src.share, src.relPath);
                if (!st.optBoolean("isFolder", false)) {
                    total = st.optLong("size", 0);
                }
            } else if (Files.isRegularFile(src.physicalPath)) {
                total = Files.size(src.physicalPath);
            }
        } catch (Exception ignored) {}

        t.bytesTotal = total;
        if (total > 0 && !dst.isRemote) {
            FileServer.quota().checkWriteQuota(dst.share, session, total);
        }

        copyMixed(src, dst, t);
    }

    private void copyMixed(VirtualResolver.Resolved src,
                           VirtualResolver.Resolved dst,
                           Task t) throws Exception {
        if (t.cancelRequested) throw new IOException("Canceled");

        // Определяем: папка это или файл
        boolean srcIsFolder;
        if (src.isRemote) {
            JSONObject st = RemoteShareService.stat(src.share, src.relPath);
            srcIsFolder = st.optBoolean("isFolder", false);
        } else {
            srcIsFolder = Files.isDirectory(src.physicalPath);
        }

        if (srcIsFolder) {
            // Создаём папку на dst
            if (dst.isRemote) {
                try {
                    RemoteShareService.mkdir(dst.share, dst.relPath);
                } catch (IOException e) { /* ignore */ }
            } else {
                Files.createDirectories(dst.physicalPath);
            }

            // Список детей источника
            List<Map<String, Object>> children = new ArrayList<>();
            if (src.isRemote) {
                JSONObject data = RemoteShareService.list(src.share, src.relPath, false);
                JSONArray entries = data.optJSONArray("entries");
                if (entries != null) {
                    for (int i = 0; i < entries.length(); i++) {
                        JSONObject eo = entries.getJSONObject(i);
                        Map<String, Object> m = new LinkedHashMap<>();
                        m.put("name", eo.optString("name", ""));
                        m.put("isFolder", eo.optBoolean("isFolder", false));
                        children.add(m);
                    }
                }
            } else {
                try (DirectoryStream<Path> ds = Files.newDirectoryStream(src.physicalPath)) {
                    for (Path p : ds) {
                        Map<String, Object> m = new LinkedHashMap<>();
                        m.put("name", p.getFileName().toString());
                        m.put("isFolder", Files.isDirectory(p));
                        children.add(m);
                    }
                }
            }

            for (Map<String, Object> child : children) {
                if (t.cancelRequested) throw new IOException("Canceled");
                String name = String.valueOf(child.get("name"));

                VirtualResolver.Resolved cSrc = new VirtualResolver.Resolved();
                cSrc.share = src.share;
                cSrc.relPath = joinRel(src.relPath, name);
                cSrc.isRemote = src.isRemote;
                cSrc.physicalPath = src.isRemote ? null : src.physicalPath.resolve(name);
                cSrc.remotePath = src.isRemote
                        ? RemoteShareService.buildRemotePath(src.share, cSrc.relPath) : null;

                VirtualResolver.Resolved cDst = new VirtualResolver.Resolved();
                cDst.share = dst.share;
                cDst.relPath = joinRel(dst.relPath, name);
                cDst.isRemote = dst.isRemote;
                cDst.physicalPath = dst.isRemote ? null : dst.physicalPath.resolve(name);
                cDst.remotePath = dst.isRemote
                        ? RemoteShareService.buildRemotePath(dst.share, cDst.relPath) : null;

                copyMixed(cSrc, cDst, t);
            }
        } else {
            // Копирование одиночного файла
            if (src.isRemote && dst.isRemote) {
                // remote → remote (через наш поток)
                RemoteShareService.ReadResult rr =
                        RemoteShareService.read(src.share, src.relPath, null);
                try {
                    try {
                        RemoteShareService.write(dst.share, dst.relPath,
                                rr.body, rr.contentLength, rr.contentType);
                    } catch (QuotaService.QuotaExceededException qee) {
                        throw new IOException(qee);
                    }
                } finally {
                    rr.close();
                }
            } else if (src.isRemote && !dst.isRemote) {
                // remote → local
                RemoteShareService.ReadResult rr =
                        RemoteShareService.read(src.share, src.relPath, null);
                try {
                    Path parent = dst.physicalPath.getParent();
                    if (parent != null && !Files.exists(parent)) Files.createDirectories(parent);
                    Path temp = Files.createTempFile(parent, ".far-copy-", ".tmp");
                    boolean moved = false;
                    try {
                        try (OutputStream os = Files.newOutputStream(temp,
                                StandardOpenOption.WRITE,
                                StandardOpenOption.TRUNCATE_EXISTING)) {
                            byte[] buf = new byte[65536];
                            int n;
                            while ((n = rr.body.read(buf)) > 0) {
                                if (t.cancelRequested) throw new IOException("Canceled");
                                os.write(buf, 0, n);
                                t.bytesDone += n;
                            }
                        }
                        try {
                            Files.move(temp, dst.physicalPath,
                                    StandardCopyOption.REPLACE_EXISTING,
                                    StandardCopyOption.ATOMIC_MOVE);
                        } catch (IOException fail) {
                            Files.move(temp, dst.physicalPath,
                                    StandardCopyOption.REPLACE_EXISTING);
                        }
                        moved = true;
                    } finally {
                        if (!moved) try { Files.deleteIfExists(temp); } catch (IOException ignored) {}
                    }
                } finally {
                    rr.close();
                }
            } else if (!src.isRemote && dst.isRemote) {
                // local → remote
                try (InputStream in = Files.newInputStream(src.physicalPath)) {
                    long size = Files.size(src.physicalPath);
                    String ct = Files.probeContentType(src.physicalPath);
                    try {
                        long total = RemoteShareService.write(
                                dst.share, dst.relPath, in, size, ct);
                        t.bytesDone += total;
                    } catch (QuotaService.QuotaExceededException qee) {
                        throw new IOException(qee);
                    }
                }
            } else {
                // оба локальных — сюда не должны попадать, но на всякий случай
                copyRecursive(src.physicalPath, dst.physicalPath, t);
            }
        }
    }

    private static String joinRel(String base, String name) {
        String b = FileService.normalize(base == null ? "" : base);
        String n = FileService.normalize(name == null ? "" : name);
        if (b.isEmpty()) return n;
        if (n.isEmpty()) return b;
        return b + "/" + n;
    }

    private void copyRecursive(Path src, Path dst, Task t) throws IOException {
        if (t.cancelRequested) throw new IOException("Canceled");

        if (Files.isDirectory(src)) {
            Files.createDirectories(dst);
            try (DirectoryStream<Path> ds = Files.newDirectoryStream(src)) {
                for (Path child : ds) {
                    Path target = dst.resolve(child.getFileName().toString());
                    copyRecursive(child, target, t);
                }
            }
            return;
        }

        Path parent = dst.getParent();
        if (parent != null && !Files.exists(parent)) Files.createDirectories(parent);

        long lastReport = 0L;
        long lastTime   = System.currentTimeMillis();

        try (InputStream in = Files.newInputStream(src);
             OutputStream out = Files.newOutputStream(dst,
                     StandardOpenOption.CREATE,
                     StandardOpenOption.TRUNCATE_EXISTING,
                     StandardOpenOption.WRITE)) {
            byte[] buf = new byte[BUF];
            int n;
            while ((n = in.read(buf)) > 0) {
                if (t.cancelRequested) throw new IOException("Canceled");
                out.write(buf, 0, n);
                t.bytesDone += n;

                long now = System.currentTimeMillis();
                if (t.bytesDone - lastReport >= PROGRESS_STEP
                        || now - lastTime >= PROGRESS_TIME_MS) {
                    lastReport = t.bytesDone;
                    lastTime   = now;
                    broadcast("copy-progress", t);
                }
            }
        }
    }

    // ------------------------------------------------------------
    // PUSH: локальный (или remote) источник → удалённый URL (PUT /api/write)
    // ------------------------------------------------------------

    private void runPush(Task t, AuthService.Session session) throws Exception {
        VirtualResolver.Resolved src = VirtualResolver.resolve(
                FileServer.auth(), session, t.srcPath, "read");

        // Определяем размер и что это (файл/папка)
        long srcSize;
        boolean isFile;
        if (src.isRemote) {
            JSONObject st = RemoteShareService.stat(src.share, src.relPath);
            isFile = !st.optBoolean("isFolder", false);
            srcSize = isFile ? st.optLong("size", 0) : 0;
        } else {
            isFile = Files.isRegularFile(src.physicalPath);
            srcSize = isFile ? Files.size(src.physicalPath) : 0;
        }

        if (!isFile) {
            throw new IOException("Source is not a regular file: " + t.srcPath);
        }
        t.bytesTotal = srcSize;

        String url = t.dstUrl + "/api/write?path="
                + encodePath(t.dstPath);

        HttpURLConnection conn = openHttp(url);
        conn.setRequestMethod("PUT");
        conn.setConnectTimeout(CONNECT_TIMEOUT);
        conn.setReadTimeout(READ_TIMEOUT);
        conn.setDoOutput(true);
        if (srcSize > 0) conn.setFixedLengthStreamingMode(srcSize);
        else             conn.setChunkedStreamingMode(BUF);
        conn.setRequestProperty("Content-Type", "application/octet-stream");
        if (t.dstToken != null && !t.dstToken.isEmpty()) {
            conn.setRequestProperty("Authorization", "Bearer " + t.dstToken);
        }

        // Открываем InputStream источника (локальный или remote)
        InputStream inStream;
        RemoteShareService.ReadResult rr = null;
        if (src.isRemote) {
            rr = RemoteShareService.read(src.share, src.relPath, null);
            inStream = rr.body;
        } else {
            inStream = Files.newInputStream(src.physicalPath);
        }

        try (InputStream in = inStream;
             OutputStream out = conn.getOutputStream()) {
            pumpWithProgress(in, out, t);
        } finally {
            if (rr != null) rr.close();
        }

        int code = conn.getResponseCode();
        if (code != 200) {
            String err = readError(conn);
            conn.disconnect();
            throw new IOException("Remote PUT returned " + code
                    + (err.isEmpty() ? "" : ": " + err));
        }
        conn.disconnect();
    }

    // ------------------------------------------------------------
    // PULL: удалённый URL → локальный (или remote) dst (GET /api/read)
    // ------------------------------------------------------------

    private void runPull(Task t, AuthService.Session session) throws Exception {
        VirtualResolver.Resolved dst = VirtualResolver.resolve(
                FileServer.auth(), session, t.dstPath, "write");

        String url = t.srcUrl + "/api/read?path="
                + encodePath(t.srcPath);

        HttpURLConnection conn = openHttp(url);
        conn.setRequestMethod("GET");
        conn.setConnectTimeout(CONNECT_TIMEOUT);
        conn.setReadTimeout(READ_TIMEOUT);
        if (t.srcToken != null && !t.srcToken.isEmpty()) {
            conn.setRequestProperty("Authorization", "Bearer " + t.srcToken);
        }

        int code = conn.getResponseCode();
        if (code != 200) {
            String err = readError(conn);
            conn.disconnect();
            throw new IOException("Remote GET returned " + code
                    + (err.isEmpty() ? "" : ": " + err));
        }

        long total = conn.getContentLengthLong();
        t.bytesTotal = total > 0 ? total : -1;

        if (total > 0 && !dst.isRemote) {
            FileServer.quota().checkWriteQuota(dst.share, session, total);
        }

        // NEW: remote dst — стримим напрямую в RemoteShareService
        if (dst.isRemote) {
            String ct = conn.getContentType();
            try (InputStream in = conn.getInputStream()) {
                try {
                    RemoteShareService.write(dst.share, dst.relPath, in, total, ct);
                } catch (QuotaService.QuotaExceededException qee) {
                    throw new IOException(qee);
                }
            } finally {
                conn.disconnect();
            }
            return;
        }

        // Local dst
        Path parent = dst.physicalPath.getParent();
        if (parent != null && !Files.exists(parent)) Files.createDirectories(parent);

        Path temp = Files.createTempFile(parent, ".far-pull-", ".tmp");
        boolean moved = false;
        try {
            try (InputStream in  = conn.getInputStream();
                 OutputStream out = Files.newOutputStream(temp,
                         StandardOpenOption.WRITE,
                         StandardOpenOption.TRUNCATE_EXISTING)) {
                pumpWithProgress(in, out, t);
            }
            try {
                Files.move(temp, dst.physicalPath,
                        StandardCopyOption.REPLACE_EXISTING,
                        StandardCopyOption.ATOMIC_MOVE);
            } catch (IOException atomicFail) {
                Files.move(temp, dst.physicalPath,
                        StandardCopyOption.REPLACE_EXISTING);
            }
            moved = true;
        } finally {
            if (!moved) {
                try { Files.deleteIfExists(temp); } catch (IOException ignored) {}
            }
            conn.disconnect();
        }
    }

    // ------------------------------------------------------------
    // RELAY: srcUrl → dstUrl (без локальной ФС)
    // ------------------------------------------------------------

    private void runRelay(Task t) throws Exception {
        String srcUrl = t.srcUrl + "/api/read?path="
                + encodePath(t.srcPath);

        HttpURLConnection srcConn = openHttp(srcUrl);
        srcConn.setRequestMethod("GET");
        srcConn.setConnectTimeout(CONNECT_TIMEOUT);
        srcConn.setReadTimeout(READ_TIMEOUT);
        if (t.srcToken != null && !t.srcToken.isEmpty()) {
            srcConn.setRequestProperty("Authorization", "Bearer " + t.srcToken);
        }

        int code = srcConn.getResponseCode();
        if (code != 200) {
            String err = readError(srcConn);
            srcConn.disconnect();
            throw new IOException("Source GET returned " + code
                    + (err.isEmpty() ? "" : ": " + err));
        }

        long total = srcConn.getContentLengthLong();
        t.bytesTotal = total > 0 ? total : -1;

        String dstUrl = t.dstUrl + "/api/write?path="
                + encodePath(t.dstPath);

        HttpURLConnection dstConn = openHttp(dstUrl);
        dstConn.setRequestMethod("PUT");
        dstConn.setConnectTimeout(CONNECT_TIMEOUT);
        dstConn.setReadTimeout(READ_TIMEOUT);
        dstConn.setDoOutput(true);
        if (total > 0) dstConn.setFixedLengthStreamingMode(total);
        else           dstConn.setChunkedStreamingMode(BUF);
        dstConn.setRequestProperty("Content-Type", "application/octet-stream");
        if (t.dstToken != null && !t.dstToken.isEmpty()) {
            dstConn.setRequestProperty("Authorization", "Bearer " + t.dstToken);
        }

        try (InputStream in  = srcConn.getInputStream();
             OutputStream out = dstConn.getOutputStream()) {
            pumpWithProgress(in, out, t);
        } finally {
            try { srcConn.disconnect(); } catch (Exception ignored) {}
        }

        int dstCode = dstConn.getResponseCode();
        try { dstConn.disconnect(); } catch (Exception ignored) {}
        if (dstCode != 200) {
            throw new IOException("Destination PUT returned " + dstCode);
        }
    }

    // ------------------------------------------------------------
    // Хелперы
    // ------------------------------------------------------------

    private static String encodePath(String path) {
        if (path == null) return "";
        try {
            return URLEncoder.encode(path, "UTF-8").replace("+", "%20");
        } catch (Exception e) {
            return path;
        }
    }

    private void pumpWithProgress(InputStream in, OutputStream out, Task t)
            throws IOException {
        byte[] buf = new byte[BUF];
        long lastReport = 0L;
        long lastTime   = System.currentTimeMillis();
        int n;
        while ((n = in.read(buf)) > 0) {
            if (t.cancelRequested) throw new IOException("Canceled");
            out.write(buf, 0, n);
            t.bytesDone += n;

            long now = System.currentTimeMillis();
            if (t.bytesDone - lastReport >= PROGRESS_STEP
                    || now - lastTime >= PROGRESS_TIME_MS) {
                lastReport = t.bytesDone;
                lastTime   = now;
                broadcast("copy-progress", t);
            }
        }
    }

    private String readError(HttpURLConnection conn) {
        try (InputStream es = conn.getErrorStream()) {
            if (es == null) return "";
            java.io.ByteArrayOutputStream baos = new java.io.ByteArrayOutputStream();
            byte[] buf = new byte[2048];
            int n;
            while ((n = es.read(buf)) > 0) baos.write(buf, 0, n);
            String s = baos.toString("utf-8").trim();
            return s.length() > 200 ? s.substring(0, 200) + "…" : s;
        } catch (Exception e) {
            return "";
        }
    }

    private void broadcast(String event, Task t) {
        try {
            if (FileServer.config() != null) {
                FileServer.broadcastEvent(event, t.toJson().toString());
            }
        } catch (Exception ignored) {}
    }
}