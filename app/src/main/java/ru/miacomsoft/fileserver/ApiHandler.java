package ru.miacomsoft.fileserver;

import android.graphics.BitmapFactory;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpHandler;
import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.AtomicMoveNotSupportedException;
import java.nio.file.FileSystemException;
import java.nio.file.Files;
import java.nio.file.NoSuchFileException;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.StandardOpenOption;
import java.util.*;

public class ApiHandler implements HttpHandler {

    private static final long MAX_WRITE_SIZE = 2L * 1024L * 1024L * 1024L;
    private static final long DRAIN_LIMIT = 10L * 1024L * 1024L;

    @Override
    public void handle(HttpExchange ex) throws Exception {
        if (FileServer.handleOptions(ex)) return;

        String path = ex.getRequestURI().getPath();
        String method = ex.getRequestMethod().toUpperCase();
        // ФИКС: getRawQuery() вместо getQuery() — иначе %26 в именах
        // файлов декодируется в '&' и parseQuery режет путь.
        Map<String, String> q = FileServer.parseQuery(ex.getRequestURI().getRawQuery());

        if (path.startsWith("/api/public/")) {
            handlePublic(ex, path);
            return;
        }
        if ("/api/login".equals(path)) {
            handleLogin(ex, method, q);
            return;
        }
        if ("/api/logout".equals(path)) {
            handleLogout(ex, method, q);
            return;
        }

        AuthService.Session session = FileServer.auth().authenticate(ex);
        if (session == null) {
            ex.getResponseHeaders().set("WWW-Authenticate", "Basic realm=\"FileServer\"");
            FileServer.drainRequestBody(ex, DRAIN_LIMIT);
            FileServer.sendErrorAndClose(ex, 401, "Unauthorized");
            return;
        }

        try {
            switch (path) {
                case "/api/info":            handleInfo(ex, method, session);            return;
                case "/api/whoami":          handleWhoami(ex, method, session);          return;
                case "/api/autostart":       handleAutostart(ex, method);                return;
                case "/api/change-password": handleChangePassword(ex, method, session);  return;
                case "/api/admin/settings":        handleAdminSettings(ex, method, session); return;
                case "/api/admin/settings/fs":     handleAdminFs(ex, method, q, session);    return;
                case "/api/admin/settings/device": handleAdminDevice(ex, method, session);   return;
                case "/api/list":            handleList(ex, method, q, session);         return;
                case "/api/stat":            handleStat(ex, method, q, session);         return;
                // Алиас /api/stat без слова "stat" в URL-шаблоне:
                // некоторые браузерные блокировщики рекламы режут
                // запросы вида "/api/stat?" (правило /api/stat?).
                case "/api/meta":            handleStat(ex, method, q, session);         return;
                case "/api/read":            handleRead(ex, method, q, session);         return;
                case "/api/write":           handleWrite(ex, method, q, session);        return;
                case "/api/mkdir":           handleMkdir(ex, method, q, session);        return;
                case "/api/delete":          handleDelete(ex, method, q, session);       return;
                case "/api/move":            handleMove(ex, method, q, session);         return;
                case "/api/copy":            handleCopy(ex, method, q, session);         return;
                case "/api/server-copy":          handleServerCopy(ex, method, session);  return;
                case "/api/server-copy/status":   handleCopyStatus(ex, method, q);        return;
                case "/api/server-copy/list":     handleCopyList(ex, method, session);    return;
                case "/api/server-copy/cancel":   handleCopyCancel(ex, method, q, session); return;
                case "/api/apps":            handleApps(ex, method, session);            return;
                case "/api/android/launch": handleAndroidLaunch(ex, method, q, session); return;
                case "/api/misphere/models":      handleMisphereModels(ex, method);                 return;
                case "/api/misphere/start":       handleMisphereStart(ex, method, session);         return;
                case "/api/misphere/status":      handleMisphereStatus(ex, method, q, session);     return;
                case "/api/misphere/list":        handleMisphereList(ex, method, session);          return;
                case "/api/misphere/cancel":      handleMisphereCancel(ex, method, q, session);     return;
                case "/api/misphere/quick-check": handleMisphereQuickCheck(ex, method, q, session); return;
                default:
                    if (tryApiSharePath(ex, path)) return;
                    FileServer.sendErrorAndClose(ex, 404, "Unknown endpoint: " + path);
            }
        } catch (NoSuchFileException e) {
            FileServer.drainRequestBody(ex, DRAIN_LIMIT);
            FileServer.sendErrorAndClose(ex, 404, "Not found: " + e.getFile());
        } catch (java.util.NoSuchElementException e) {
            FileServer.drainRequestBody(ex, DRAIN_LIMIT);
            FileServer.sendErrorAndClose(ex, 404, e.getMessage());
        } catch (SecurityException e) {
            FileServer.drainRequestBody(ex, DRAIN_LIMIT);
            FileServer.sendErrorAndClose(ex, 403, "Forbidden: " + e.getMessage());
        } catch (QuotaService.QuotaExceededException e) {
            JSONObject o = new JSONObject();
            o.put("error", "Quota exceeded");
            o.put("scope", e.scope);
            o.put("quotaMb", e.quotaMb);
            o.put("usedBytes", e.usedBytes);
            o.put("freeBytes", e.freeBytes);
            o.put("deltaBytes", e.deltaBytes);
            o.put("status", 507);
            FileServer.drainRequestBody(ex, DRAIN_LIMIT);
            FileServer.sendErrorAndClose(ex, 507, o.toString());
        } catch (IllegalArgumentException e) {
            FileServer.drainRequestBody(ex, DRAIN_LIMIT);
            FileServer.sendErrorAndClose(ex, 400, "Bad request: " + e.getMessage());
        } catch (FileSystemException e) {
            String reason = e.getReason();
            String file = e.getFile();
            String msg;
            if (reason != null && reason.toLowerCase(Locale.ROOT).contains("invalid argument")) {
                msg = "Invalid filename (contains characters not allowed on this filesystem)";
                if (file != null) msg += ": " + file;
            } else {
                msg = "Filesystem error";
                if (reason != null) msg += ": " + reason;
                if (file != null) msg += " (file: " + file + ")";
            }
            FileServer.drainRequestBody(ex, DRAIN_LIMIT);
            FileServer.sendErrorAndClose(ex, 400, msg);
        } catch (IOException e) {
            FileServer.drainRequestBody(ex, DRAIN_LIMIT);
            FileServer.sendErrorAndClose(ex, 500, "I/O error: " + e.getMessage());
        } catch (Exception e) {
            e.printStackTrace();
            FileServer.drainRequestBody(ex, DRAIN_LIMIT);
            FileServer.sendErrorAndClose(ex, 500, "Server error: " + e.getMessage());
        } catch (Throwable t) {
            t.printStackTrace();
            try {
                FileServer.drainRequestBody(ex, DRAIN_LIMIT);
                FileServer.sendErrorAndClose(ex, 500, "Fatal error: "
                        + t.getClass().getSimpleName()
                        + (t.getMessage() != null ? ": " + t.getMessage() : ""));
            } catch (Exception ignored) {}
        }
    }

    // ============================================================
    // CHANGE PASSWORD / AUTOSTART
    // ============================================================

    private void handleChangePassword(HttpExchange ex, String method, AuthService.Session s) throws Exception {
        if (!"POST".equals(method)) { FileServer.sendError(ex, 405, "Method not allowed"); return; }
        if (s.anonymous || s.user == null) { FileServer.sendError(ex, 403, "Only authenticated users can change password"); return; }
        ByteArrayOutputStream buf = new ByteArrayOutputStream();
        try (InputStream is = ex.getRequestBody()) {
            byte[] tmp = new byte[4096]; int n;
            while ((n = is.read(tmp)) > 0) buf.write(tmp, 0, n);
        }
        String body = new String(buf.toByteArray(), StandardCharsets.UTF_8).trim();
        String oldPass, newPass;
        try {
            JSONObject jo = new JSONObject(body);
            oldPass = jo.optString("oldPassword", "");
            newPass = jo.optString("newPassword", "");
        } catch (Exception e) { FileServer.sendError(ex, 400, "Invalid JSON body"); return; }
        if (!Objects.equals(s.user.password == null ? "" : s.user.password, oldPass)) {
            FileServer.sendError(ex, 400, "Неверный текущий пароль"); return;
        }
        if (newPass == null || newPass.isEmpty()) {
            FileServer.sendError(ex, 400, "Пароль не может быть пустым"); return;
        }
        s.user.password = newPass;
        FileServer.config().save(FileServer.configPath());
        JSONObject ok = new JSONObject(); ok.put("ok", true);
        FileServer.sendJson(ex, 200, ok.toString());
    }

    private void handleAutostart(HttpExchange ex, String method) throws Exception {
        if (!"GET".equals(method)) { FileServer.sendError(ex, 405, "Method not allowed"); return; }
        JSONObject resp = new JSONObject();
        resp.put("androidApps", FileServer.config().autostartAndroid);
        resp.put("jsScripts", FileServer.config().autostartJs);
        resp.put("wmApps", FileServer.config().autostartWm);
        FileServer.sendJson(ex, 200, resp.toString());
    }

    // ============================================================
    // АДМИНИСТРАТОР: пользователи, shares, права Android
    // ============================================================

    private boolean requireAdmin(HttpExchange ex, AuthService.Session s) throws Exception {
        if (s == null || s.anonymous || s.user == null || !s.user.admin) {
            FileServer.sendError(ex, 403, "Доступно только администратору");
            return false;
        }
        return true;
    }

    private JSONObject buildAdminSettingsJson(AuthService.Session s) throws Exception {
        Config cfg = FileServer.config();
        JSONObject resp = new JSONObject();
        resp.put("currentUser", s.username == null ? JSONObject.NULL : s.username);

        JSONArray users = new JSONArray();
        for (Config.User u : cfg.users.values()) {
            JSONObject jo = new JSONObject();
            jo.put("name", u.name);
            jo.put("admin", u.admin);
            jo.put("quota", u.quotaMb);
            jo.put("console", u.consoleEnabled);
            jo.put("hasPassword", u.password != null && !u.password.isEmpty());
            users.put(jo);
        }
        resp.put("users", users);

        JSONArray shares = new JSONArray();
        for (Config.Share sh : cfg.shares) {
            JSONObject jo = new JSONObject();
            jo.put("name", sh.name == null ? "" : sh.name);
            jo.put("physical", sh.physical == null ? "" : sh.physical);
            jo.put("type", sh.type == null ? "folder" : sh.type);
            jo.put("access", new JSONArray(sh.access));
            jo.put("anonymous", sh.anonymous);
            jo.put("users", new JSONArray(sh.users));
            jo.put("quota", sh.quotaMb);
            jo.put("root", sh.isRoot());
            jo.put("remote", sh.isRemote());
            jo.put("remoteUrl", sh.remoteUrl == null ? "" : sh.remoteUrl);
            jo.put("remoteUser", sh.remoteUser == null ? "" : sh.remoteUser);
            jo.put("hasRemotePass", sh.remotePass != null && !sh.remotePass.isEmpty());
            shares.put(jo);
        }
        resp.put("shares", shares);
        return resp;
    }

    private void handleAdminSettings(HttpExchange ex, String method,
                                     AuthService.Session s) throws Exception {
        if (!requireAdmin(ex, s)) return;

        if ("GET".equals(method)) {
            FileServer.sendJson(ex, 200, buildAdminSettingsJson(s).toString());
            return;
        }
        if (!"POST".equals(method)) {
            FileServer.sendError(ex, 405, "Method not allowed");
            return;
        }

        JSONObject req;
        try {
            req = new JSONObject(readBody(ex, 1024 * 1024));
        } catch (Exception e) {
            FileServer.sendError(ex, 400, "Некорректный JSON");
            return;
        }

        JSONArray arrUsers = req.optJSONArray("users");
        JSONArray arrShares = req.optJSONArray("shares");
        if (arrUsers == null || arrShares == null) {
            FileServer.sendError(ex, 400, "Нужны массивы users и shares");
            return;
        }

        Config cfg = FileServer.config();
        Map<String, Config.User> newUsers = new LinkedHashMap<>();

        for (int i = 0; i < arrUsers.length(); i++) {
            JSONObject ju = arrUsers.optJSONObject(i);
            if (ju == null) continue;
            String name = ju.optString("name", "").trim();
            if (name.isEmpty()) {
                FileServer.sendError(ex, 400, "Имя пользователя не может быть пустым");
                return;
            }
            if (newUsers.containsKey(name)) {
                FileServer.sendError(ex, 400, "Пользователь уже существует: " + name);
                return;
            }
            Config.User old = cfg.users.get(name);
            Config.User u = new Config.User();
            u.name = name;
            String newPass = ju.has("password") ? ju.optString("password", "") : "";
            if (!newPass.isEmpty()) {
                u.password = newPass;
            } else if (old != null) {
                u.password = old.password;
            } else {
                FileServer.sendError(ex, 400,
                        "Для нового пользователя задайте пароль: " + name);
                return;
            }
            u.admin = ju.has("admin")
                    ? ju.optBoolean("admin", false)
                    : (old != null ? old.admin : name.equalsIgnoreCase("admin"));
            u.quotaMb = ju.has("quota")
                    ? ju.optLong("quota", -1)
                    : (old != null ? old.quotaMb : -1);
            u.consoleEnabled = ju.has("console")
                    ? ju.optBoolean("console", false)
                    : (old != null ? old.consoleEnabled : false);
            newUsers.put(name, u);
        }

        // Нельзя потерять последнего/текущего администратора.
        Config.User current = s.username == null ? null : newUsers.get(s.username);
        if (current == null || !current.admin) {
            FileServer.sendError(ex, 400,
                    "Текущий администратор должен остаться в списке с правами администратора");
            return;
        }
        boolean hasAdmin = false;
        for (Config.User u : newUsers.values()) if (u.admin) { hasAdmin = true; break; }
        if (!hasAdmin) {
            FileServer.sendError(ex, 400, "В системе должен остаться хотя бы один администратор");
            return;
        }

        List<Config.Share> newShares = new ArrayList<>();
        Set<String> shareNames = new HashSet<>();
        for (int i = 0; i < arrShares.length(); i++) {
            JSONObject js = arrShares.optJSONObject(i);
            if (js == null) continue;
            String name = js.optString("name", "").trim();
            if (!shareNames.add(name)) {
                FileServer.sendError(ex, 400, "Каталог уже существует: " +
                        (name.isEmpty() ? "(корень)" : name));
                return;
            }

            // При переименовании UI присылает originalName — по нему
            // сохраняем пароль удалённого share и прочие скрытые поля.
            String origName = js.optString("originalName", name);
            Config.Share old = cfg.findShare(origName);
            if (old == null) old = cfg.findShare(name);
            for (Config.Share candidate : cfg.shares) {
                if (candidate.name != null && candidate.name.equals(origName)) {
                    old = candidate;
                    break;
                }
            }

            String physical = js.has("physical")
                    ? js.optString("physical", "").trim()
                    : (old != null ? old.physical : "");
            String type = js.optString("type", old != null ? old.type : "folder")
                    .trim().toLowerCase(Locale.ROOT);
            if (type.isEmpty()) type = "folder";

            String remoteUrl = js.has("remoteUrl") ? js.optString("remoteUrl", "")
                    : (js.has("URL") ? js.optString("URL", "") : "");
            if (remoteUrl.isEmpty() && old != null) remoteUrl = old.remoteUrl;
            remoteUrl = remoteUrl.trim();
            while (remoteUrl.endsWith("/")) remoteUrl = remoteUrl.substring(0, remoteUrl.length() - 1);

            String remoteUser = js.has("remoteUser") ? js.optString("remoteUser", "")
                    : (js.has("user_name") ? js.optString("user_name", "") : "");
            if (remoteUser.isEmpty() && old != null) remoteUser = old.remoteUser;
            remoteUser = remoteUser.trim();

            String remotePass = js.has("remotePass") ? js.optString("remotePass", "")
                    : (js.has("user_pass") ? js.optString("user_pass", "") : "");
            if (!js.has("remotePass") && !js.has("user_pass") && old != null) {
                remotePass = old.remotePass;
            }

            if (remoteUrl.isEmpty()) {
                if (physical.isEmpty()) {
                    FileServer.sendError(ex, 400,
                            "Укажите каталог (physical) для share: " +
                                    (name.isEmpty() ? "(корень)" : name));
                    return;
                }
                if (!new java.io.File(physical).isAbsolute()) {
                    FileServer.sendError(ex, 400, "Путь должен быть абсолютным: " + physical);
                    return;
                }
            }

            Config.Share sh = new Config.Share();
            sh.name = name;
            sh.physical = physical;
            sh.type = type;
            sh.remoteUrl = remoteUrl;
            sh.remoteUser = remoteUser;
            sh.remotePass = remotePass == null ? "" : remotePass;

            Set<String> access = new LinkedHashSet<>();
            JSONArray acc = js.optJSONArray("access");
            if (acc != null) {
                for (int k = 0; k < acc.length(); k++) {
                    String a = String.valueOf(acc.optString(k, "")).toLowerCase(Locale.ROOT);
                    if ("read".equals(a) || "write".equals(a) || "delete".equals(a)) {
                        access.add(a);
                    }
                }
            } else if (old != null) {
                access.addAll(old.access);
            }
            if (access.isEmpty()) access.add("read");
            sh.access = access;

            sh.anonymous = js.has("anonymous")
                    ? js.optBoolean("anonymous", false)
                    : (old != null && old.anonymous);

            Set<String> users = new LinkedHashSet<>();
            JSONArray us = js.optJSONArray("users");
            if (us != null) {
                for (int k = 0; k < us.length(); k++) {
                    String un = us.optString(k, "");
                    if (!un.isEmpty() && newUsers.containsKey(un)) users.add(un);
                }
            } else if (old != null) {
                users.addAll(old.users);
            }
            sh.users = users;
            if (!sh.anonymous && sh.users.isEmpty()) {
                FileServer.sendError(ex, 400,
                        "Укажите пользователей каталога или включите анонимный доступ: " +
                                (name.isEmpty() ? "(корень)" : name));
                return;
            }

            sh.quotaMb = js.has("quota")
                    ? js.optLong("quota", -1)
                    : (old != null ? old.quotaMb : -1);
            newShares.add(sh);
        }

        if (newShares.isEmpty()) {
            FileServer.sendError(ex, 400, "Нужен хотя бы один каталог");
            return;
        }
        boolean adminHasShare = false;
        for (Config.Share sh : newShares) {
            if (sh.anonymous || sh.users.contains(s.username)) {
                adminHasShare = true;
                break;
            }
        }
        if (!adminHasShare) {
            FileServer.sendError(ex, 400,
                    "Оставьте администратору доступ хотя бы к одному каталогу");
            return;
        }

        Map<String, Config.User> oldUsers = cfg.users;
        List<Config.Share> oldShares = cfg.shares;
        cfg.users = newUsers;
        cfg.shares = newShares;
        try {
            cfg.save(FileServer.configPath());
            FileServer.reloadConfigNow();
        } catch (Exception e) {
            cfg.users = oldUsers;
            cfg.shares = oldShares;
            throw e;
        }

        JSONObject ok = new JSONObject();
        ok.put("ok", true);
        ok.put("users", newUsers.size());
        ok.put("shares", newShares.size());
        FileServer.sendJson(ex, 200, ok.toString());
    }

    private void handleAdminDevice(HttpExchange ex, String method,
                                   AuthService.Session s) throws Exception {
        if (!requireAdmin(ex, s)) return;
        if (!"GET".equals(method)) {
            FileServer.sendError(ex, 405, "Method not allowed");
            return;
        }
        JSONObject resp = AndroidBridge.getDeviceStatus();
        FileServer.sendJson(ex, 200, resp.toString());
    }

    private void handleAdminFs(HttpExchange ex, String method,
                               Map<String, String> q,
                               AuthService.Session s) throws Exception {
        if (!requireAdmin(ex, s)) return;
        if (!"GET".equals(method)) {
            FileServer.sendError(ex, 405, "Method not allowed");
            return;
        }
        String path = q.getOrDefault("path", "").trim();
        JSONObject resp = new JSONObject();
        resp.put("roots", AndroidBridge.getStorageRoots());
        if (path.isEmpty()) {
            resp.put("path", "");
            resp.put("parent", "");
            resp.put("dirs", new JSONArray());
            FileServer.sendJson(ex, 200, resp.toString());
            return;
        }

        java.io.File dir = new java.io.File(path);
        if (!dir.isAbsolute()) {
            FileServer.sendError(ex, 400, "Путь должен быть абсолютным");
            return;
        }
        if (!dir.exists() || !dir.isDirectory()) {
            FileServer.sendError(ex, 404, "Каталог не найден: " + path);
            return;
        }
        if (!dir.canRead()) {
            FileServer.sendError(ex, 403, "Нет доступа к каталогу: " + path);
            return;
        }
        java.io.File[] list = dir.listFiles();
        if (list == null) {
            FileServer.sendError(ex, 403, "Не удалось прочитать каталог: " + path);
            return;
        }
        List<java.io.File> dirs = new ArrayList<>();
        for (java.io.File f : list) {
            if (f.isDirectory()) dirs.add(f);
        }
        Collections.sort(dirs, (a, b) ->
                a.getName().compareToIgnoreCase(b.getName()));
        JSONArray arr = new JSONArray();
        for (java.io.File f : dirs) {
            JSONObject d = new JSONObject();
            d.put("name", f.getName());
            d.put("path", f.getAbsolutePath());
            arr.put(d);
        }
        java.io.File parent = dir.getParentFile();
        resp.put("path", dir.getAbsolutePath());
        resp.put("parent", parent != null ? parent.getAbsolutePath() : "");
        resp.put("dirs", arr);
        FileServer.sendJson(ex, 200, resp.toString());
    }

    private boolean tryApiSharePath(HttpExchange ex, String path) throws Exception {
        if (!path.startsWith("/api/")) return false;
        String after = path.substring("/api/".length());
        if (after.isEmpty()) return false;

        int slash = after.indexOf('/');
        String shareName = slash < 0 ? after : after.substring(0, slash);

        if ("proxy".equals(shareName) || "login".equals(shareName) ||
                "logout".equals(shareName) || "info".equals(shareName) ||
                "whoami".equals(shareName) || "autostart".equals(shareName) ||
                "change-password".equals(shareName) ||
                "admin".equals(shareName) ||
                "list".equals(shareName) || "stat".equals(shareName) ||
                "read".equals(shareName) || "write".equals(shareName) ||
                "mkdir".equals(shareName) || "delete".equals(shareName) ||
                "move".equals(shareName) || "copy".equals(shareName) ||
                "events".equals(shareName) || "public".equals(shareName)) {
            return false;
        }

        String relDecoded = slash < 0 ? "" : after.substring(slash + 1);
        if (shareName.isEmpty()) return false;

        Config.Share share = FileServer.config().findShare(shareName);
        RootHandler rh = FileServer.rootHandler();
        if (rh == null) return false;
        if (share != null) {
            rh.serveFromShare(ex, share, relDecoded);
            return true;
        }
        Config.Share rootShare = FileServer.config().findRootShare();
        if (rootShare != null) {
            rh.serveFromShare(ex, rootShare, after);
            return true;
        }
        return false;
    }

    // ============================================================
    // LOGIN / LOGOUT / WHOAMI
    // ============================================================

    private void handleLogin(HttpExchange ex, String method, Map<String, String> q)
            throws Exception {
        String user = null, pass = null;
        if ("POST".equals(method)) {
            ByteArrayOutputStream buf = new ByteArrayOutputStream();
            try (InputStream is = ex.getRequestBody()) {
                byte[] tmp = new byte[4096];
                int n;
                while ((n = is.read(tmp)) > 0) buf.write(tmp, 0, n);
            }
            String body = new String(buf.toByteArray(), StandardCharsets.UTF_8).trim();
            if (body.startsWith("{")) {
                try {
                    JSONObject jo = new JSONObject(body);
                    user = jo.optString("user", jo.optString("username", ""));
                    pass = jo.optString("pass", jo.optString("password", ""));
                } catch (Exception e) {
                    FileServer.sendError(ex, 400, "Invalid JSON body");
                    return;
                }
            } else {
                Map<String, String> fq = FileServer.parseQuery(body);
                user = fq.get("user");
                if (user == null) user = fq.get("username");
                pass = fq.get("pass");
                if (pass == null) pass = fq.get("password");
            }
        } else if ("GET".equals(method)) {
            user = q.get("user");
            if (user == null) user = q.get("username");
            pass = q.get("pass");
            if (pass == null) pass = q.get("password");
        } else {
            FileServer.sendError(ex, 405, "Method not allowed");
            return;
        }

        if (user == null || user.trim().isEmpty()) {
            FileServer.sendError(ex, 400, "user is required");
            return;
        }
        user = user.trim();
        if (pass == null) pass = "";

        Config.User u = FileServer.config().users.get(user);
        if (u == null || !Objects.equals(u.password == null ? "" : u.password, pass)) {
            FileServer.sendError(ex, 401, "Invalid credentials");
            return;
        }

        TokenService.Token t = FileServer.tokens().issue(user);

        long ttlSec = TokenService.TTL_MS / 1000;
        ex.getResponseHeaders().add("Set-Cookie",
                AuthService.AUTH_COOKIE_NAME + "=" + t.value +
                        "; Path=/; Max-Age=" + ttlSec + "; SameSite=Lax");

        JSONObject resp = new JSONObject();
        resp.put("ok", true);
        resp.put("token", t.value);
        resp.put("user", user);
        resp.put("admin", u.admin);
        resp.put("issuedAt", t.issuedAt);
        resp.put("expiresAt", t.expiresAt);
        resp.put("ttlMs", TokenService.TTL_MS);
        FileServer.sendJson(ex, 200, resp.toString());
    }

    private void handleLogout(HttpExchange ex, String method, Map<String, String> q)
            throws Exception {
        String token = null;
        if ("POST".equals(method)) {
            ByteArrayOutputStream buf = new ByteArrayOutputStream();
            try (InputStream is = ex.getRequestBody()) {
                byte[] tmp = new byte[4096];
                int n;
                while ((n = is.read(tmp)) > 0) buf.write(tmp, 0, n);
            }
            String body = new String(buf.toByteArray(), StandardCharsets.UTF_8).trim();
            if (body.startsWith("{")) {
                try {
                    JSONObject jo = new JSONObject(body);
                    token = jo.optString("token", "");
                } catch (Exception e) { /* ignore */ }
            } else {
                token = FileServer.parseQuery(body).get("token");
            }
        } else if ("GET".equals(method)) {
            token = q.get("token");
        } else {
            FileServer.sendError(ex, 405, "Method not allowed");
            return;
        }

        if (token == null || token.isEmpty()) {
            String h = ex.getRequestHeaders().getFirst("Authorization");
            if (h != null && h.startsWith("Bearer ")) {
                token = h.substring("Bearer ".length()).trim();
            }
        }
        if (token == null || token.isEmpty()) {
            String cookieHeader = ex.getRequestHeaders().getFirst("Cookie");
            if (cookieHeader != null) {
                String cookieToken = AuthService.parseCookieValue(
                        cookieHeader, AuthService.AUTH_COOKIE_NAME);
                if (cookieToken != null) token = cookieToken;
            }
        }
        if (token != null && !token.isEmpty()) {
            FileServer.tokens().revoke(token);
        }

        ex.getResponseHeaders().add("Set-Cookie",
                AuthService.AUTH_COOKIE_NAME + "=; Path=/; Max-Age=0; SameSite=Lax");

        JSONObject ok = new JSONObject();
        ok.put("ok", true);
        FileServer.sendJson(ex, 200, ok.toString());
    }

    private void handleWhoami(HttpExchange ex, String method, AuthService.Session s)
            throws Exception {
        if (!"GET".equals(method)) { FileServer.sendError(ex, 405, "Method not allowed"); return; }
        JSONObject o = new JSONObject();
        o.put("anonymous", s.anonymous);
        o.put("username", s.username == null ? JSONObject.NULL : s.username);
        o.put("admin", s.user != null && s.user.admin);
        if (s.user != null) {
            o.put("quotaMb", s.user.quotaMb);
            o.put("console", s.user.consoleEnabled);
        }
        FileServer.sendJson(ex, 200, o.toString());
    }

    // ============================================================
    // INFO
    // ============================================================

    private void handleInfo(HttpExchange ex, String method, AuthService.Session s)
            throws Exception {
        if (!"GET".equals(method)) { FileServer.sendError(ex, 405, "Method not allowed"); return; }

        JSONObject info = new JSONObject();
        info.put("type", "filesystem");
        info.put("version", "1.7-android");
        info.put("anonymous", s.anonymous);
        info.put("username", s.username == null ? JSONObject.NULL : s.username);
        info.put("admin", s.user != null && s.user.admin);
        info.put("console", false);

        long userQuotaMb = -1;
        if (s.user != null && s.user.hasQuota()) userQuotaMb = s.user.quotaMb;
        info.put("userQuotaMb", userQuotaMb);
        info.put("userUsedBytes", FileServer.quota().getUserUsedBytes(s));

        JSONArray sharesArr = new JSONArray();
        List<Config.Share> sharesCopy = new ArrayList<>(FileServer.config().shares);

        for (Config.Share sh : sharesCopy) {
            if (!FileServer.auth().shareVisible(s, sh)) continue;
            JSONObject so = new JSONObject();
            so.put("name", sh.isRoot() ? "" : sh.name);
            so.put("type", sh.type);
            so.put("access", new JSONArray(sh.access));
            so.put("quotaMb", sh.quotaMb);
            so.put("usedBytes", FileServer.quota().getShareUsedBytes(sh));
            so.put("root", sh.isRoot());
            if (sh.isRemote()) {
                so.put("remote", true);
                so.put("remoteUrl", sh.remoteUrl);
                so.put("readonly", !sh.hasWrite());
            }
            sharesArr.put(so);
        }
        info.put("shares", sharesArr);
        FileServer.sendJson(ex, 200, info.toString());
    }

    // ============================================================
    // LIST
    // ============================================================

    private void handleList(HttpExchange ex, String method, Map<String, String> q,
                            AuthService.Session s) throws Exception {
        if (!"GET".equals(method)) { FileServer.sendError(ex, 405, "Method not allowed"); return; }
        String vpath = q.getOrDefault("path", "");
        boolean recursive = "1".equals(q.get("recursive"))
                || "true".equals(q.get("recursive"));
        String norm = FileService.normalize(vpath);

        JSONArray entries;
        if (norm.isEmpty()) {
            entries = listRoot(s);
        } else {
            VirtualResolver.Resolved r = VirtualResolver.resolve(
                    FileServer.auth(), s, norm, "read");
            if (r.share.isFile()) {
                entries = new JSONArray();
            } else if (r.isRemote) {
                // NEW: remote list
                JSONObject data = RemoteShareService.list(r.share, r.relPath, recursive);
                JSONArray remoteEntries = data.optJSONArray("entries");
                entries = new JSONArray();
                String prefix = r.share.isRoot() ? "" : (r.share.name + "/");
                if (remoteEntries != null) {
                    for (int i = 0; i < remoteEntries.length(); i++) {
                        JSONObject eo = remoteEntries.getJSONObject(i);
                        String ep = eo.optString("path", "");
                        String stripped = stripRemoteSharePrefix(ep, r.share);
                        eo.put("path", prefix + stripped);
                        entries.put(eo);
                    }
                }
            } else {
                Path root = r.share.physicalPath();
                List<Map<String, Object>> list =
                        FileService.list(root, r.relPath, recursive);
                String prefix = r.share.isRoot() ? "" : (r.share.name + "/");
                entries = new JSONArray();
                for (Map<String, Object> e : list) {
                    JSONObject eo = new JSONObject(e);
                    eo.put("path", prefix + e.get("path"));
                    entries.put(eo);
                }
            }
        }
        JSONObject resp = new JSONObject();
        resp.put("path", norm);
        resp.put("recursive", recursive);
        resp.put("entries", entries);
        FileServer.sendJson(ex, 200, resp.toString());
    }

    /**
     * Убирает физический префикс remote-share из пути, полученного
     * с удалённого сервера. Позволяет клиенту видеть виртуальный путь.
     */
    private static String stripRemoteSharePrefix(String entryPath, Config.Share share) {
        String phys = FileService.normalize(share.physical == null ? "" : share.physical);
        String ep = FileService.normalize(entryPath == null ? "" : entryPath);
        if (phys.isEmpty()) return ep;
        if (ep.equals(phys)) return "";
        String pref = phys + "/";
        if (ep.startsWith(pref)) return ep.substring(pref.length());
        return ep;
    }

    private JSONArray listRoot(AuthService.Session s) throws Exception {
        JSONArray arr = new JSONArray();
        Set<String> explicitNames = new HashSet<>();

        List<Config.Share> sharesCopy = new ArrayList<>(FileServer.config().shares);

        for (Config.Share sh : sharesCopy) {
            if (!sh.isRoot()) explicitNames.add(sh.name);
        }
        Config.Share rootShare = FileServer.config().findRootShare();
        if (rootShare != null && FileServer.auth().canRead(s, rootShare)) {
            try {
                if (rootShare.isRemote()) {
                    // NEW: remote root share
                    JSONObject data = RemoteShareService.list(rootShare, "", false);
                    JSONArray remoteEntries = data.optJSONArray("entries");
                    if (remoteEntries != null) {
                        for (int i = 0; i < remoteEntries.length(); i++) {
                            JSONObject eo = remoteEntries.getJSONObject(i);
                            String ep = eo.optString("path", "");
                            String stripped = stripRemoteSharePrefix(ep, rootShare);
                            String entryName = eo.optString("name", "");
                            if (explicitNames.contains(entryName)) continue;
                            eo.put("path", stripped);
                            arr.put(eo);
                        }
                    }
                } else {
                    Path root = rootShare.physicalPath();
                    List<Map<String, Object>> list = FileService.list(root, "", false);
                    for (Map<String, Object> e : list) {
                        String entryName = String.valueOf(e.get("name"));
                        if (explicitNames.contains(entryName)) continue;
                        arr.put(new JSONObject(e));
                    }
                }
            } catch (IOException e) {
                System.err.println("[listRoot] root share not available: " + e.getMessage());
            }
        }
        for (Config.Share sh : sharesCopy) {
            if (sh.isRoot()) continue;
            if (!FileServer.auth().shareVisible(s, sh)) continue;
            arr.put(shareEntry(sh));
        }
        return arr;
    }

    private JSONObject shareEntry(Config.Share sh) throws Exception {
        JSONObject e = new JSONObject();
        e.put("name", sh.name);
        e.put("path", sh.name);
        e.put("isFolder", sh.isFolder());
        e.put("mtime", 0);
        e.put("virtual", true);
        e.put("quotaMb", sh.quotaMb);
        e.put("usedBytes", FileServer.quota().getShareUsedBytes(sh));
        e.put("access", new JSONArray(sh.access));
        if (sh.isRemote()) {
            e.put("remote", true);
        }
        if (sh.isFile()) {
            try {
                if (sh.isRemote()) {
                    // NEW: remote file-share — размер берём с удалённого
                    JSONObject rs = RemoteShareService.stat(sh, "");
                    e.put("size", rs.optLong("size", 0));
                    String ct = rs.optString("contentType", "");
                    e.put("contentType", ct.isEmpty() ? "application/octet-stream" : ct);
                    e.put("binary", true);
                } else {
                    e.put("size", Files.size(sh.physicalPath()));
                    String ct = Files.probeContentType(sh.physicalPath());
                    e.put("contentType", ct == null ? "application/octet-stream" : ct);
                    e.put("binary", true);
                }
            } catch (IOException io) {
                e.put("size", 0L);
                e.put("contentType", "application/octet-stream");
                e.put("binary", true);
            }
        } else {
            e.put("size", 0L);
            e.put("contentType", "");
            e.put("binary", false);
        }
        return e;
    }

    // ============================================================
    // STAT
    // ============================================================

    private void handleStat(HttpExchange ex, String method, Map<String, String> q,
                            AuthService.Session s) throws Exception {
        if (!"GET".equals(method)) { FileServer.sendError(ex, 405, "Method not allowed"); return; }
        String vpath = q.getOrDefault("path", "");
        String norm = FileService.normalize(vpath);
        if (norm.isEmpty()) {
            JSONObject result = new JSONObject();
            result.put("name", "/");
            result.put("path", "");
            result.put("isFolder", true);
            result.put("size", 0L);
            result.put("mtime", 0);
            FileServer.sendJson(ex, 200, result.toString());
            return;
        }
        VirtualResolver.Resolved r = VirtualResolver.resolve(
                FileServer.auth(), s, norm, "read");

        // Виртуальный share-элемент (нет relPath, но есть имя share)
        if (r.relPath.isEmpty() && !r.share.isRoot()) {
            JSONObject e = new JSONObject();
            e.put("name", r.share.name);
            e.put("path", r.share.name);
            e.put("isFolder", r.share.isFolder());
            e.put("mtime", 0);
            e.put("virtual", true);
            e.put("quotaMb", r.share.quotaMb);
            e.put("usedBytes", FileServer.quota().getShareUsedBytes(r.share));
            e.put("access", new JSONArray(r.share.access));
            if (r.share.isRemote()) {
                e.put("remote", true);
            }
            if (r.share.isFile()) {
                try {
                    if (r.isRemote) {
                        JSONObject rs = RemoteShareService.stat(r.share, "");
                        e.put("size", rs.optLong("size", 0));
                        String ct = rs.optString("contentType", "");
                        e.put("contentType", ct.isEmpty() ? "application/octet-stream" : ct);
                        e.put("binary", true);
                    } else {
                        e.put("size", Files.size(r.physicalPath));
                        String ct = Files.probeContentType(r.physicalPath);
                        e.put("contentType", ct == null ? "application/octet-stream" : ct);
                        e.put("binary", true);
                    }
                } catch (IOException io) {
                    e.put("size", 0L);
                    e.put("contentType", "application/octet-stream");
                    e.put("binary", true);
                }
            } else {
                e.put("size", 0L);
                e.put("contentType", "");
                e.put("binary", false);
            }
            FileServer.sendJson(ex, 200, e.toString());
            return;
        }

        // Remote stat
        if (r.isRemote) {
            JSONObject rs = RemoteShareService.stat(r.share, r.relPath);
            String ep = rs.optString("path", "");
            String stripped = stripRemoteSharePrefix(ep, r.share);
            String prefix = r.share.isRoot() ? "" : (r.share.name + "/");
            rs.put("path", prefix + stripped);
            FileServer.sendJson(ex, 200, rs.toString());
            return;
        }

        // Local stat
        Map<String, Object> stat = FileService.stat(r.share.physicalPath(), r.relPath);
        JSONObject eo = new JSONObject(stat);
        String prefix = r.share.isRoot() ? "" : (r.share.name + "/");
        eo.put("path", prefix + stat.get("path"));
        FileServer.sendJson(ex, 200, eo.toString());
    }

    // ============================================================
    // READ
    // ============================================================

    private void handleRead(HttpExchange ex, String method, Map<String, String> q,
                            AuthService.Session s) throws Exception {
        if (!"GET".equals(method)) { FileServer.sendError(ex, 405, "Method not allowed"); return; }
        String vpath = q.getOrDefault("path", "");
        String norm = FileService.normalize(vpath);
        if (norm.isEmpty()) { FileServer.sendError(ex, 400, "path is required"); return; }
        VirtualResolver.Resolved r = VirtualResolver.resolve(
                FileServer.auth(), s, norm, "read");

        // NEW: remote read
        if (r.isRemote) {
            RemoteShareService.serveToHttpExchange(ex, r.share, r.relPath);
            return;
        }

        if (r.share.isFile() && r.relPath.isEmpty()) {
            serveFile(ex, r.physicalPath);
            return;
        }
        if (r.share.isFolder()) {
            Path fsPath = r.physicalPath;
            if (!Files.isRegularFile(fsPath)) {
                FileServer.sendError(ex, 404, "Not a file");
                return;
            }
            serveFile(ex, fsPath);
            return;
        }
        FileServer.sendError(ex, 400, "Cannot read");
    }

    private void serveFile(HttpExchange ex, Path fsPath) throws Exception {
        if (!Files.isRegularFile(fsPath)) {
            FileServer.sendError(ex, 404, "Not a file");
            return;
        }
        StaticHandler.serveFileWithRange(
                ex, fsPath, StaticHandler.detectContentType(fsPath));
    }

    // ============================================================
    // WRITE — потоковая запись в temp-файл, без OOM.
    // ============================================================

    private void handleWrite(HttpExchange ex, String method, Map<String, String> q,
                             AuthService.Session s) throws Exception {
        if (!"PUT".equals(method) && !"POST".equals(method)) {
            FileServer.sendError(ex, 405, "Method not allowed");
            return;
        }
        String vpath = q.getOrDefault("path", "");
        String norm = FileService.normalize(vpath);
        if (norm.isEmpty()) {
            FileServer.drainRequestBody(ex, DRAIN_LIMIT);
            FileServer.sendErrorAndClose(ex, 400, "path is required");
            return;
        }

        String segErr = FileService.validatePathSegments(norm);
        if (segErr != null) {
            FileServer.drainRequestBody(ex, DRAIN_LIMIT);
            FileServer.sendErrorAndClose(ex, 400, "Invalid path: " + segErr);
            return;
        }

        VirtualResolver.Resolved r = VirtualResolver.resolve(
                FileServer.auth(), s, norm, "write");
        if (r.share.isFile() && !r.relPath.isEmpty()) {
            FileServer.drainRequestBody(ex, DRAIN_LIMIT);
            FileServer.sendErrorAndClose(ex, 400, "Cannot write into a file share");
            return;
        }

        long contentLength = -1;
        String clHeader = ex.getRequestHeaders().getFirst("Content-Length");
        if (clHeader != null) {
            try { contentLength = Long.parseLong(clHeader); } catch (NumberFormatException ignored) {}
        }

        if (contentLength > MAX_WRITE_SIZE) {
            FileServer.drainRequestBody(ex, DRAIN_LIMIT);
            FileServer.sendErrorAndClose(ex, 413, "File too large (max "
                    + (MAX_WRITE_SIZE / 1024 / 1024) + " MB)");
            return;
        }

        // NEW: remote write
        if (r.isRemote) {
            String ct = ex.getRequestHeaders().getFirst("Content-Type");
            try {
                long total = RemoteShareService.write(
                        r.share, r.relPath,
                        ex.getRequestBody(), contentLength, ct);
                JSONObject ok = new JSONObject();
                ok.put("ok", true);
                ok.put("path", norm);
                ok.put("size", total);
                FileServer.sendJson(ex, 200, ok.toString());
            } catch (QuotaService.QuotaExceededException qee) {
                throw qee;
            }
            return;
        }

        // Local write
        long existingSize = 0;
        if (Files.isRegularFile(r.physicalPath)) {
            try { existingSize = Files.size(r.physicalPath); } catch (IOException ignored) {}
        }

        if (contentLength > 0) {
            long delta = contentLength - existingSize;
            if (delta > 0) FileServer.quota().checkWriteQuota(r.share, s, delta);
        }

        Path parent = r.physicalPath.getParent();
        if (parent != null && !Files.exists(parent)) {
            Files.createDirectories(parent);
        }
        Path baseDir = (parent != null) ? parent : r.physicalPath.getParent();
        if (baseDir == null) {
            FileServer.drainRequestBody(ex, DRAIN_LIMIT);
            FileServer.sendErrorAndClose(ex, 400, "Cannot determine parent directory");
            return;
        }
        Path tempFile = Files.createTempFile(baseDir, ".far-write-", ".tmp");

        long totalRead = 0;
        boolean moved = false;
        try {
            try (InputStream is = ex.getRequestBody();
                 OutputStream os = Files.newOutputStream(tempFile,
                         StandardOpenOption.WRITE,
                         StandardOpenOption.TRUNCATE_EXISTING)) {

                byte[] buffer = new byte[65536];
                int n;
                long nextQuotaCheck = 10L * 1024L * 1024L;
                while ((n = is.read(buffer)) > 0) {
                    totalRead += n;
                    if (totalRead > MAX_WRITE_SIZE) {
                        throw new IOException("File too large (max "
                                + (MAX_WRITE_SIZE / 1024 / 1024) + " MB)");
                    }
                    os.write(buffer, 0, n);

                    if (contentLength < 0 && totalRead >= nextQuotaCheck) {
                        nextQuotaCheck += 10L * 1024L * 1024L;
                        long delta = totalRead - existingSize;
                        if (delta > 0) {
                            FileServer.quota().checkWriteQuota(r.share, s, delta);
                        }
                    }
                }
            }

            long finalDelta = totalRead - existingSize;
            if (finalDelta > 0) {
                FileServer.quota().checkWriteQuota(r.share, s, finalDelta);
            }

            try {
                Files.move(tempFile, r.physicalPath,
                        StandardCopyOption.REPLACE_EXISTING,
                        StandardCopyOption.ATOMIC_MOVE);
            } catch (AtomicMoveNotSupportedException amnse) {
                Files.move(tempFile, r.physicalPath,
                        StandardCopyOption.REPLACE_EXISTING);
            } catch (IOException ioe) {
                Files.move(tempFile, r.physicalPath,
                        StandardCopyOption.REPLACE_EXISTING);
            }
            moved = true;
        } finally {
            if (!moved) {
                try { Files.deleteIfExists(tempFile); } catch (IOException ignored) {}
            }
        }

        FileServer.quota().invalidate(r.share);

        JSONObject ok = new JSONObject();
        ok.put("ok", true);
        ok.put("path", norm);
        ok.put("size", totalRead);
        FileServer.sendJson(ex, 200, ok.toString());
    }

    // ============================================================
    // MKDIR
    // ============================================================

    private void handleMkdir(HttpExchange ex, String method, Map<String, String> q,
                             AuthService.Session s) throws Exception {
        if (!"POST".equals(method)) {
            FileServer.sendError(ex, 405, "Method not allowed");
            return;
        }
        String vpath = q.getOrDefault("path", "");
        String norm = FileService.normalize(vpath);
        if (norm.isEmpty()) {
            FileServer.drainRequestBody(ex, DRAIN_LIMIT);
            FileServer.sendErrorAndClose(ex, 400, "path is required");
            return;
        }

        String segErr = FileService.validatePathSegments(norm);
        if (segErr != null) {
            FileServer.drainRequestBody(ex, DRAIN_LIMIT);
            FileServer.sendErrorAndClose(ex, 400, "Invalid path: " + segErr);
            return;
        }

        VirtualResolver.Resolved r = VirtualResolver.resolve(
                FileServer.auth(), s, norm, "write");
        if (!r.share.isFolder()) {
            FileServer.drainRequestBody(ex, DRAIN_LIMIT);
            FileServer.sendErrorAndClose(ex, 400, "Cannot create inside file share");
            return;
        }

        if (r.isRemote) {
            RemoteShareService.mkdir(r.share, r.relPath);
        } else {
            Files.createDirectories(r.physicalPath);
            FileServer.quota().invalidate(r.share);
        }

        JSONObject ok = new JSONObject();
        ok.put("ok", true);
        ok.put("path", norm);
        FileServer.sendJson(ex, 200, ok.toString());
    }

    // ============================================================
    // DELETE
    // ============================================================

    private void handleDelete(HttpExchange ex, String method, Map<String, String> q,
                              AuthService.Session s) throws Exception {
        if (!"DELETE".equals(method) && !"POST".equals(method)) {
            FileServer.sendError(ex, 405, "Method not allowed");
            return;
        }
        String vpath = q.getOrDefault("path", "");
        String norm = FileService.normalize(vpath);
        if (norm.isEmpty()) {
            FileServer.drainRequestBody(ex, DRAIN_LIMIT);
            FileServer.sendErrorAndClose(ex, 400, "path is required");
            return;
        }
        VirtualResolver.Resolved r = VirtualResolver.resolve(
                FileServer.auth(), s, norm, "delete");
        if (r.relPath.isEmpty() && !r.share.isRoot()) {
            FileServer.drainRequestBody(ex, DRAIN_LIMIT);
            FileServer.sendErrorAndClose(ex, 400, "Cannot delete share root");
            return;
        }

        if (r.isRemote) {
            RemoteShareService.delete(r.share, r.relPath);
        } else {
            if (Files.exists(r.physicalPath)) {
                FileService.delete(r.share.physicalPath(), r.relPath);
            }
            FileServer.quota().invalidate(r.share);
        }

        JSONObject ok = new JSONObject();
        ok.put("ok", true);
        ok.put("path", norm);
        FileServer.sendJson(ex, 200, ok.toString());
    }

    // ============================================================
    // MOVE
    // ============================================================

    private void handleMove(HttpExchange ex, String method, Map<String, String> q,
                            AuthService.Session s) throws Exception {
        if (!"POST".equals(method)) {
            FileServer.sendError(ex, 405, "Method not allowed");
            return;
        }
        String fromV = FileService.normalize(q.getOrDefault("from", ""));
        String toV = FileService.normalize(q.getOrDefault("to", ""));
        if (fromV.isEmpty() || toV.isEmpty()) {
            FileServer.drainRequestBody(ex, DRAIN_LIMIT);
            FileServer.sendErrorAndClose(ex, 400, "from and to are required");
            return;
        }

        VirtualResolver.Resolved rf = VirtualResolver.resolve(
                FileServer.auth(), s, fromV, "delete");
        VirtualResolver.Resolved rt = VirtualResolver.resolve(
                FileServer.auth(), s, toV, "write");

        // Проверка существования source
        if (rf.isRemote) {
            try {
                RemoteShareService.stat(rf.share, rf.relPath);
            } catch (NoSuchFileException e) {
                FileServer.sendErrorAndClose(ex, 404, "Source not found: " + fromV);
                return;
            }
        } else {
            if (!Files.exists(rf.physicalPath)) {
                FileServer.sendErrorAndClose(ex, 404, "Source not found: " + fromV);
                return;
            }
        }

        // Маршрутизация по типу копирования
        if (rf.isRemote && rt.isRemote
                && rf.share.remoteUrl.equals(rt.share.remoteUrl)) {
            // Оба remote на одном сервере → move на удалённом
            if (rf.share == rt.share) {
                RemoteShareService.move(rf.share, rf.relPath, rt.relPath);
            } else {
                RemoteShareService.moveBetween(rf.share, rf.relPath,
                        rt.share, rt.relPath);
            }
        } else if (!rf.isRemote && !rt.isRemote) {
            // Оба local
            if (rf.share != rt.share) {
                long srcSize = FileService.sizeOf(rf.physicalPath);
                FileServer.quota().checkWriteQuota(rt.share, s, srcSize);
                copyAcrossShares(rf, rt);
                FileService.delete(rf.share.physicalPath(), rf.relPath);
            } else {
                FileService.move(rf.share.physicalPath(), rf.relPath, rt.relPath);
            }
        } else {
            // Mixed: любой из концов remote
            copyRecursiveMixed(rf, rt);
            deleteRecursiveMixed(rf);
        }

        if (!rf.isRemote) FileServer.quota().invalidate(rf.share);
        if (!rt.isRemote && rt.share != rf.share) FileServer.quota().invalidate(rt.share);

        JSONObject ok = new JSONObject();
        ok.put("ok", true);
        ok.put("from", fromV);
        ok.put("to", toV);
        FileServer.sendJson(ex, 200, ok.toString());
    }

    // ============================================================
    // COPY
    // ============================================================

    private void handleCopy(HttpExchange ex, String method, Map<String, String> q,
                            AuthService.Session s) throws Exception {
        if (!"POST".equals(method)) {
            FileServer.sendError(ex, 405, "Method not allowed");
            return;
        }
        String fromV = FileService.normalize(q.getOrDefault("from", ""));
        String toV = FileService.normalize(q.getOrDefault("to", ""));
        if (fromV.isEmpty() || toV.isEmpty()) {
            FileServer.drainRequestBody(ex, DRAIN_LIMIT);
            FileServer.sendErrorAndClose(ex, 400, "from and to are required");
            return;
        }

        VirtualResolver.Resolved rf = VirtualResolver.resolve(
                FileServer.auth(), s, fromV, "read");
        VirtualResolver.Resolved rt = VirtualResolver.resolve(
                FileServer.auth(), s, toV, "write");

        if (rf.isRemote) {
            try {
                RemoteShareService.stat(rf.share, rf.relPath);
            } catch (NoSuchFileException e) {
                FileServer.sendErrorAndClose(ex, 404, "Source not found: " + fromV);
                return;
            }
        } else {
            if (!Files.exists(rf.physicalPath)) {
                FileServer.sendErrorAndClose(ex, 404, "Source not found: " + fromV);
                return;
            }
        }

        if (rf.isRemote && rt.isRemote
                && rf.share.remoteUrl.equals(rt.share.remoteUrl)) {
            // Оба remote на одном сервере
            if (rf.share == rt.share) {
                RemoteShareService.copy(rf.share, rf.relPath, rt.relPath);
            } else {
                RemoteShareService.copyBetween(rf.share, rf.relPath,
                        rt.share, rt.relPath);
            }
        } else if (!rf.isRemote && !rt.isRemote) {
            // Оба local
            long srcSize = FileService.sizeOf(rf.physicalPath);
            FileServer.quota().checkWriteQuota(rt.share, s, srcSize);
            if (rf.share != rt.share) {
                copyAcrossShares(rf, rt);
            } else {
                FileService.copy(rf.share.physicalPath(), rf.relPath, rt.relPath);
            }
        } else {
            // Mixed: любой из концов remote
            long srcSize = 0;
            try {
                if (rf.isRemote) {
                    JSONObject st = RemoteShareService.stat(rf.share, rf.relPath);
                    srcSize = st.optLong("size", 0);
                } else {
                    srcSize = FileService.sizeOf(rf.physicalPath);
                }
            } catch (IOException ignored) {}
            if (srcSize > 0 && !rt.isRemote) {
                FileServer.quota().checkWriteQuota(rt.share, s, srcSize);
            }
            copyRecursiveMixed(rf, rt);
        }

        if (!rt.isRemote) FileServer.quota().invalidate(rt.share);

        JSONObject ok = new JSONObject();
        ok.put("ok", true);
        ok.put("from", fromV);
        ok.put("to", toV);
        FileServer.sendJson(ex, 200, ok.toString());
    }

    private void copyAcrossShares(VirtualResolver.Resolved rf,
                                  VirtualResolver.Resolved rt) throws IOException {
        Path src = rf.physicalPath;
        Path dst = rt.physicalPath;
        if (Files.isDirectory(src)) {
            Files.createDirectories(dst);
            try (java.nio.file.DirectoryStream<Path> stream = Files.newDirectoryStream(src)) {
                for (Path child : stream) {
                    Path target = dst.resolve(child.getFileName().toString());
                    if (Files.isDirectory(child)) {
                        Files.createDirectories(target);
                        copyDirRecursive(child, target);
                    } else {
                        Files.copy(child, target, StandardCopyOption.REPLACE_EXISTING);
                    }
                }
            }
        } else {
            Path parent = dst.getParent();
            if (parent != null && !Files.exists(parent)) Files.createDirectories(parent);
            Files.copy(src, dst, StandardCopyOption.REPLACE_EXISTING);
        }
    }

    private void copyDirRecursive(Path src, Path dst) throws IOException {
        try (java.nio.file.DirectoryStream<Path> stream = Files.newDirectoryStream(src)) {
            for (Path child : stream) {
                Path target = dst.resolve(child.getFileName().toString());
                if (Files.isDirectory(child)) {
                    Files.createDirectories(target);
                    copyDirRecursive(child, target);
                } else {
                    Files.copy(child, target, StandardCopyOption.REPLACE_EXISTING);
                }
            }
        }
    }

    // ============================================================
    // MIXED copy / delete (local ↔ remote, remote ↔ remote с разных серверов)
    // ============================================================

    private static String joinRel(String base, String name) {
        String b = FileService.normalize(base == null ? "" : base);
        String n = FileService.normalize(name == null ? "" : name);
        if (b.isEmpty()) return n;
        if (n.isEmpty()) return b;
        return b + "/" + n;
    }

    private void copyRecursiveMixed(VirtualResolver.Resolved src,
                                    VirtualResolver.Resolved dst) throws Exception {
        boolean srcIsFolder;
        if (src.isRemote) {
            JSONObject st = RemoteShareService.stat(src.share, src.relPath);
            srcIsFolder = st.optBoolean("isFolder", false);
        } else {
            srcIsFolder = Files.isDirectory(src.physicalPath);
        }

        if (srcIsFolder) {
            if (dst.isRemote) {
                try {
                    RemoteShareService.mkdir(dst.share, dst.relPath);
                } catch (IOException e) { /* ignore */ }
            } else {
                Files.createDirectories(dst.physicalPath);
            }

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
                try (java.nio.file.DirectoryStream<Path> ds =
                             Files.newDirectoryStream(src.physicalPath)) {
                    for (Path p : ds) {
                        Map<String, Object> m = new LinkedHashMap<>();
                        m.put("name", p.getFileName().toString());
                        m.put("isFolder", Files.isDirectory(p));
                        children.add(m);
                    }
                }
            }

            for (Map<String, Object> child : children) {
                String name = String.valueOf(child.get("name"));

                VirtualResolver.Resolved rfc = new VirtualResolver.Resolved();
                rfc.share = src.share;
                rfc.relPath = joinRel(src.relPath, name);
                rfc.isRemote = src.isRemote;
                rfc.physicalPath = src.isRemote ? null : src.physicalPath.resolve(name);
                rfc.remotePath = src.isRemote
                        ? RemoteShareService.buildRemotePath(src.share, rfc.relPath) : null;

                VirtualResolver.Resolved rtc = new VirtualResolver.Resolved();
                rtc.share = dst.share;
                rtc.relPath = joinRel(dst.relPath, name);
                rtc.isRemote = dst.isRemote;
                rtc.physicalPath = dst.isRemote ? null : dst.physicalPath.resolve(name);
                rtc.remotePath = dst.isRemote
                        ? RemoteShareService.buildRemotePath(dst.share, rtc.relPath) : null;

                copyRecursiveMixed(rfc, rtc);
            }
        } else {
            if (src.isRemote && dst.isRemote) {
                // remote → remote (разные серверы)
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
                    try {
                        try (OutputStream os = Files.newOutputStream(temp,
                                StandardOpenOption.WRITE,
                                StandardOpenOption.TRUNCATE_EXISTING)) {
                            byte[] buf = new byte[65536];
                            int n;
                            while ((n = rr.body.read(buf)) > 0) os.write(buf, 0, n);
                        }
                        try {
                            Files.move(temp, dst.physicalPath,
                                    StandardCopyOption.REPLACE_EXISTING,
                                    StandardCopyOption.ATOMIC_MOVE);
                        } catch (IOException fail) {
                            Files.move(temp, dst.physicalPath,
                                    StandardCopyOption.REPLACE_EXISTING);
                        }
                    } finally {
                        try { Files.deleteIfExists(temp); } catch (IOException ignored) {}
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
                        RemoteShareService.write(dst.share, dst.relPath, in, size, ct);
                    } catch (QuotaService.QuotaExceededException qee) {
                        throw new IOException(qee);
                    }
                }
            } else {
                // local → local (не должно происходить, но на всякий случай)
                Path parent = dst.physicalPath.getParent();
                if (parent != null && !Files.exists(parent)) Files.createDirectories(parent);
                Files.copy(src.physicalPath, dst.physicalPath,
                        StandardCopyOption.REPLACE_EXISTING);
            }
        }
    }

    private void deleteRecursiveMixed(VirtualResolver.Resolved src) throws Exception {
        boolean isFolder;
        if (src.isRemote) {
            JSONObject st = RemoteShareService.stat(src.share, src.relPath);
            isFolder = st.optBoolean("isFolder", false);
        } else {
            isFolder = Files.isDirectory(src.physicalPath);
        }

        if (isFolder) {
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
                try (java.nio.file.DirectoryStream<Path> ds =
                             Files.newDirectoryStream(src.physicalPath)) {
                    for (Path p : ds) {
                        Map<String, Object> m = new LinkedHashMap<>();
                        m.put("name", p.getFileName().toString());
                        m.put("isFolder", Files.isDirectory(p));
                        children.add(m);
                    }
                }
            }

            for (Map<String, Object> child : children) {
                String name = String.valueOf(child.get("name"));
                VirtualResolver.Resolved c = new VirtualResolver.Resolved();
                c.share = src.share;
                c.relPath = joinRel(src.relPath, name);
                c.isRemote = src.isRemote;
                c.physicalPath = src.isRemote ? null : src.physicalPath.resolve(name);
                c.remotePath = src.isRemote
                        ? RemoteShareService.buildRemotePath(src.share, c.relPath) : null;
                deleteRecursiveMixed(c);
            }
        }

        if (src.isRemote) {
            try {
                RemoteShareService.delete(src.share, src.relPath);
            } catch (IOException e) {
                // ignore
            }
        } else {
            if (Files.exists(src.physicalPath)) {
                FileService.delete(src.share.physicalPath(), src.relPath);
            }
        }
    }

    // ============================================================
    // PUBLIC
    // ============================================================

    private void handlePublic(HttpExchange ex, String path) throws Exception {
        String after = path.substring("/api/public/".length());
        int slash = after.indexOf('/');
        String shareName = slash < 0 ? after : after.substring(0, slash);
        String rel = slash < 0 ? "" : after.substring(slash + 1);
        try { shareName = FileServer.urlDecode(shareName); } catch (Exception ignored) {}
        try { rel = FileServer.urlDecode(rel); } catch (Exception ignored) {}
        Config.Share sh = FileServer.auth().findPublicShare(shareName);
        if (sh == null) {
            FileServer.sendError(ex, 403, "Not public: " + shareName);
            return;
        }

        // NEW: remote public share
        if (sh.isRemote()) {
            String relNorm = FileService.normalize(rel);
            if (sh.isFile() && !relNorm.isEmpty()) {
                FileServer.sendError(ex, 404, "Not a file");
                return;
            }
            RemoteShareService.serveToHttpExchange(ex, sh, relNorm);
            return;
        }

        Path fsPath;
        if (sh.isFile() && rel.isEmpty()) {
            fsPath = sh.physicalPath();
        } else if (sh.isFolder()) {
            Path root = sh.physicalPath();
            Path resolved = rel.isEmpty() ? root : root.resolve(rel).normalize();
            if (!resolved.startsWith(root)) {
                FileServer.sendError(ex, 403, "Path escapes share");
                return;
            }
            fsPath = resolved;
        } else {
            FileServer.sendError(ex, 404, "Not a file");
            return;
        }
        if (!Files.isRegularFile(fsPath)) {
            FileServer.sendError(ex, 404, "Not a file");
            return;
        }
        serveFile(ex, fsPath);
    }

    // ============================================================
    // SERVER-COPY
    // ============================================================

    private void handleServerCopy(HttpExchange ex, String method,
                                  AuthService.Session s) throws Exception {
        if (!"POST".equals(method)) {
            FileServer.sendError(ex, 405, "Method not allowed");
            return;
        }
        if (FileServer.serverCopy() == null) {
            FileServer.sendError(ex, 503, "ServerCopyService not available");
            return;
        }

        String body = readBody(ex, 64 * 1024);
        if (body == null || body.isEmpty()) {
            FileServer.sendError(ex, 400, "Empty JSON body");
            return;
        }

        JSONObject req;
        try { req = new JSONObject(body); }
        catch (Exception e) { FileServer.sendError(ex, 400, "Invalid JSON body"); return; }

        String mode = req.optString("mode", "").trim().toLowerCase();
        if (mode.isEmpty()) {
            FileServer.sendError(ex, 400, "mode is required (local|push|pull|relay)");
            return;
        }

        ServerCopyService.Task t = new ServerCopyService.Task();
        t.mode         = mode;
        t.username     = s == null ? null : s.username;
        t.isAnonymous  = s == null || s.anonymous;

        switch (mode) {
            case "local":
                t.srcPath = req.optString("srcPath", "").trim();
                t.dstPath = req.optString("dstPath", "").trim();
                if (t.srcPath.isEmpty() || t.dstPath.isEmpty()) {
                    FileServer.sendError(ex, 400,
                            "local mode requires srcPath and dstPath");
                    return;
                }
                break;

            case "push":
                t.srcPath = req.optString("srcPath", "").trim();
                t.dstUrl  = trimUrl(req.optString("dstUrl", ""));
                t.dstPath = req.optString("dstPath", "").trim();
                t.dstToken = req.optString("dstToken", null);
                if (t.srcPath.isEmpty() || t.dstUrl.isEmpty() || t.dstPath.isEmpty()) {
                    FileServer.sendError(ex, 400,
                            "push mode requires srcPath, dstUrl, dstPath");
                    return;
                }
                break;

            case "pull":
                t.srcUrl   = trimUrl(req.optString("srcUrl", ""));
                t.srcPath  = req.optString("srcPath", "").trim();
                t.srcToken = req.optString("srcToken", null);
                t.dstPath  = req.optString("dstPath", "").trim();
                if (t.srcUrl.isEmpty() || t.srcPath.isEmpty() || t.dstPath.isEmpty()) {
                    FileServer.sendError(ex, 400,
                            "pull mode requires srcUrl, srcPath, dstPath");
                    return;
                }
                break;

            case "relay":
                t.srcUrl   = trimUrl(req.optString("srcUrl", ""));
                t.srcPath  = req.optString("srcPath", "").trim();
                t.srcToken = req.optString("srcToken", null);
                t.dstUrl   = trimUrl(req.optString("dstUrl", ""));
                t.dstPath  = req.optString("dstPath", "").trim();
                t.dstToken = req.optString("dstToken", null);
                if (t.srcUrl.isEmpty() || t.srcPath.isEmpty()
                        || t.dstUrl.isEmpty() || t.dstPath.isEmpty()) {
                    FileServer.sendError(ex, 400,
                            "relay mode requires srcUrl, srcPath, dstUrl, dstPath");
                    return;
                }
                break;

            default:
                FileServer.sendError(ex, 400, "Unknown mode: " + mode);
                return;
        }

        ServerCopyService.Task started = FileServer.serverCopy().start(t);

        JSONObject resp = new JSONObject();
        resp.put("ok", true);
        resp.put("taskId", started.id);
        resp.put("task", started.toJson());
        FileServer.sendJson(ex, 200, resp.toString());
    }

    private void handleCopyStatus(HttpExchange ex, String method,
                                  Map<String, String> q) throws Exception {
        if (!"GET".equals(method)) {
            FileServer.sendError(ex, 405, "Method not allowed");
            return;
        }
        String id = q.get("taskId");
        if (id == null || id.isEmpty()) {
            FileServer.sendError(ex, 400, "taskId is required");
            return;
        }
        ServerCopyService.Task t = FileServer.serverCopy() == null
                ? null : FileServer.serverCopy().get(id);
        if (t == null) {
            FileServer.sendError(ex, 404, "Task not found: " + id);
            return;
        }
        FileServer.sendJson(ex, 200, t.toJson().toString());
    }

    private void handleCopyList(HttpExchange ex, String method,
                                AuthService.Session s) throws Exception {
        if (!"GET".equals(method)) {
            FileServer.sendError(ex, 405, "Method not allowed");
            return;
        }
        if (s == null || s.anonymous) {
            FileServer.sendError(ex, 403, "Authenticated users only");
            return;
        }
        JSONArray arr = new JSONArray();
        ServerCopyService svc = FileServer.serverCopy();
        if (svc != null) {
            for (ServerCopyService.Task t : svc.list().values()) {
                if (!Objects.equals(t.username, s.username)) continue;
                arr.put(t.toJson());
            }
        }
        JSONObject resp = new JSONObject();
        resp.put("tasks", arr);
        FileServer.sendJson(ex, 200, resp.toString());
    }

    private void handleApps(HttpExchange ex, String method, AuthService.Session s) throws Exception {
        if (!"GET".equals(method)) {
            FileServer.sendError(ex, 405, "Method not allowed");
            return;
        }
        org.json.JSONArray apps = FileServer.androidApps();
        org.json.JSONObject resp = new org.json.JSONObject();
        resp.put("apps", apps);
        resp.put("count", apps.length());
        FileServer.sendJson(ex, 200, resp.toString());
    }

    // ============================================================
    // MiSphere — HTTP-API для удалённого веб-клиента
    // ============================================================

    private void handleMisphereModels(HttpExchange ex, String method) throws Exception {
        if (!"GET".equals(method)) {
            FileServer.sendError(ex, 405, "Method not allowed");
            return;
        }
        JSONArray arr = new JSONArray();
        for (CameraModel m : CameraModel.values()) {
            JSONObject o = new JSONObject();
            o.put("id", m.name());
            o.put("displayName", m.displayName);
            o.put("defaultFov", m.defaultFov);
            o.put("flipY", m.flipY);
            arr.put(o);
        }
        JSONObject resp = new JSONObject();
        resp.put("ok", true);
        resp.put("models", arr);
        FileServer.sendJson(ex, 200, resp.toString());
    }

    private void handleMisphereStart(HttpExchange ex, String method,
                                     AuthService.Session s) throws Exception {
        if (!"POST".equals(method)) {
            FileServer.sendError(ex, 405, "Method not allowed");
            return;
        }
        JSONObject req;
        try {
            req = new JSONObject(readBody(ex, 64 * 1024));
        } catch (Exception e) {
            sendMisphereError(ex, 400, "Invalid JSON body");
            return;
        }

        String mode = req.optString("mode", "single").trim().toLowerCase(Locale.ROOT);
        MISphereService.Task t = new MISphereService.Task();
        t.mode = mode;
        t.username = s.username;
        t.isAnonymous = s.anonymous;

        if ("single".equals(mode)) {
            t.srcPath = req.optString("srcPath", "").trim();
            t.dstPath = req.optString("dstPath", "").trim();
            if (t.srcPath.isEmpty() || t.dstPath.isEmpty()) {
                sendMisphereError(ex, 400, "single mode requires srcPath and dstPath");
                return;
            }
        } else if ("batch".equals(mode)) {
            t.srcDir = req.optString("srcDir", "").trim();
            t.dstDir = req.optString("dstDir", "").trim();
            t.outputPrefix = req.optString("outputPrefix", "");
            if (t.srcDir.isEmpty() || t.dstDir.isEmpty()) {
                sendMisphereError(ex, 400, "batch mode requires srcDir and dstDir");
                return;
            }
        } else {
            sendMisphereError(ex, 400, "Unknown mode: " + mode);
            return;
        }

        double fov = req.optDouble("fov", MISphereConverter.DEFAULT_FOV);
        if (Double.isNaN(fov) || !Double.isFinite(fov)) {
            fov = MISphereConverter.DEFAULT_FOV;
        }
        t.fov = fov;
        t.flipY = req.optBoolean("flipY", false);
        t.quality = req.optInt("quality", MISphereConverter.DEFAULT_QUALITY);
        t.checkFormat = req.optBoolean("checkFormat", true);

        MISphereService.Task started = MISphereService.get().start(t);
        JSONObject resp = new JSONObject();
        resp.put("ok", true);
        resp.put("taskId", started.id);
        resp.put("task", started.toJson());
        FileServer.sendJson(ex, 200, resp.toString());
    }

    private void handleMisphereStatus(HttpExchange ex, String method,
                                      Map<String, String> q,
                                      AuthService.Session s) throws Exception {
        if (!"GET".equals(method)) {
            FileServer.sendError(ex, 405, "Method not allowed");
            return;
        }
        String id = q.get("taskId");
        if (id == null || id.isEmpty()) {
            sendMisphereError(ex, 400, "taskId is required");
            return;
        }
        MISphereService.Task t = MISphereService.get().get(id);
        if (t == null) {
            sendMisphereError(ex, 404, "Task not found: " + id);
            return;
        }
        if (!misphereCanAccess(t, s)) {
            sendMisphereError(ex, 403, "Not your task");
            return;
        }
        JSONObject resp = t.toJson();
        resp.put("ok", true);
        FileServer.sendJson(ex, 200, resp.toString());
    }

    private void handleMisphereList(HttpExchange ex, String method,
                                    AuthService.Session s) throws Exception {
        if (!"GET".equals(method)) {
            FileServer.sendError(ex, 405, "Method not allowed");
            return;
        }
        JSONArray arr = new JSONArray();
        for (MISphereService.Task t : MISphereService.get().list().values()) {
            if (!misphereCanAccess(t, s)) continue;
            arr.put(t.toJson());
        }
        JSONObject resp = new JSONObject();
        resp.put("ok", true);
        resp.put("tasks", arr);
        FileServer.sendJson(ex, 200, resp.toString());
    }

    private void handleMisphereCancel(HttpExchange ex, String method,
                                      Map<String, String> q,
                                      AuthService.Session s) throws Exception {
        if (!"POST".equals(method)) {
            FileServer.sendError(ex, 405, "Method not allowed");
            return;
        }
        String id = q.get("taskId");
        if (id == null || id.isEmpty()) {
            sendMisphereError(ex, 400, "taskId is required");
            return;
        }
        MISphereService.Task t = MISphereService.get().get(id);
        if (t == null) {
            sendMisphereError(ex, 404, "Task not found: " + id);
            return;
        }
        if (!misphereCanAccess(t, s)) {
            sendMisphereError(ex, 403, "Not your task");
            return;
        }
        boolean ok = MISphereService.get().cancel(id);
        JSONObject resp = new JSONObject();
        resp.put("ok", ok);
        resp.put("taskId", id);
        FileServer.sendJson(ex, 200, resp.toString());
    }

    private void handleMisphereQuickCheck(HttpExchange ex, String method,
                                          Map<String, String> q,
                                          AuthService.Session s) throws Exception {
        if (!"GET".equals(method)) {
            FileServer.sendError(ex, 405, "Method not allowed");
            return;
        }
        JSONObject res = new JSONObject();
        String path = q.get("path");
        if (path == null || path.isEmpty()) {
            res.put("available", false);
            res.put("likelyFisheye", false);
            res.put("reason", "empty path");
            FileServer.sendJson(ex, 200, res.toString());
            return;
        }
        try {
            VirtualResolver.Resolved r =
                    VirtualResolver.resolve(FileServer.auth(), s, path, "read");
            if (r.isRemote || r.physicalPath == null
                    || !Files.isRegularFile(r.physicalPath)) {
                res.put("available", false);
                res.put("likelyFisheye", false);
                res.put("reason", "file not found or remote share");
            } else {
                BitmapFactory.Options opts = new BitmapFactory.Options();
                opts.inJustDecodeBounds = true;
                BitmapFactory.decodeFile(r.physicalPath.toString(), opts);
                int w = opts.outWidth;
                int h = opts.outHeight;
                if (w <= 0 || h <= 0) {
                    res.put("available", true);
                    res.put("likelyFisheye", false);
                    res.put("reason", "not a valid image");
                } else {
                    double ratio = (double) w / h;
                    boolean likely = (ratio >= 1.8 && ratio <= 2.2);
                    res.put("available", true);
                    res.put("likelyFisheye", likely);
                    res.put("width", w);
                    res.put("height", h);
                    res.put("ratio", ratio);
                }
            }
        } catch (Exception e) {
            res.put("available", false);
            res.put("likelyFisheye", false);
            res.put("error", e.getClass().getSimpleName()
                    + (e.getMessage() != null ? ": " + e.getMessage() : ""));
        }
        FileServer.sendJson(ex, 200, res.toString());
    }

    private boolean misphereCanAccess(MISphereService.Task t,
                                      AuthService.Session s) {
        if (t == null || s == null) return false;
        if (s.anonymous) return t.isAnonymous;
        return Objects.equals(t.username, s.username);
    }

    private void sendMisphereError(HttpExchange ex, int status,
                                   String message) throws Exception {
        JSONObject o = new JSONObject();
        o.put("ok", false);
        o.put("error", message == null ? "" : message);
        FileServer.sendJson(ex, status, o.toString());
    }

    private void handleCopyCancel(HttpExchange ex, String method,
                                  Map<String, String> q,
                                  AuthService.Session s) throws Exception {
        if (!"POST".equals(method)) {
            FileServer.sendError(ex, 405, "Method not allowed");
            return;
        }
        String id = q.get("taskId");
        if (id == null || id.isEmpty()) {
            FileServer.sendError(ex, 400, "taskId is required");
            return;
        }
        ServerCopyService svc = FileServer.serverCopy();
        if (svc == null) {
            FileServer.sendError(ex, 503, "ServerCopyService not available");
            return;
        }
        ServerCopyService.Task t = svc.get(id);
        if (t == null) {
            FileServer.sendError(ex, 404, "Task not found: " + id);
            return;
        }
        if (s != null && !s.anonymous
                && !Objects.equals(t.username, s.username)) {
            FileServer.sendError(ex, 403, "Not your task");
            return;
        }
        boolean ok = svc.cancel(id);
        JSONObject resp = new JSONObject();
        resp.put("ok", ok);
        resp.put("taskId", id);
        FileServer.sendJson(ex, 200, resp.toString());
    }

    // ------------------------------------------------------------
    // Хелперы
    // ------------------------------------------------------------

    private String trimUrl(String u) {
        if (u == null) return "";
        u = u.trim();
        while (u.endsWith("/")) u = u.substring(0, u.length() - 1);
        return u;
    }

    private String readBody(HttpExchange ex, int maxBytes) throws IOException {
        try (InputStream is = ex.getRequestBody();
             ByteArrayOutputStream buf = new ByteArrayOutputStream()) {
            byte[] tmp = new byte[8192];
            int n;
            int total = 0;
            while ((n = is.read(tmp)) > 0) {
                total += n;
                if (total > maxBytes) throw new IOException("Body too large");
                buf.write(tmp, 0, n);
            }
            return new String(buf.toByteArray(), StandardCharsets.UTF_8).trim();
        }
    }
    private void handleAndroidLaunch(HttpExchange ex, String method,
                                     Map<String, String> q,
                                     AuthService.Session s) throws Exception {
        if (!"POST".equals(method) && !"GET".equals(method)) {
            FileServer.sendError(ex, 405, "Method not allowed");
            return;
        }
        if (s == null || s.anonymous) {
            FileServer.sendError(ex, 403, "Authenticated users only");
            return;
        }

        String pkg = q.getOrDefault("pkg", "").trim();
        String act = q.getOrDefault("activity", "").trim();
        if (pkg.isEmpty()) {
            FileServer.sendError(ex, 400, "pkg is required");
            return;
        }

        boolean ok = AndroidBridge.launchAppFromServer(pkg, act);

        JSONObject resp = new JSONObject();
        resp.put("ok", ok);
        resp.put("pkg", pkg);
        if (!ok) resp.put("error", "Failed to launch app (see logcat: AndroidBridge)");
        FileServer.sendJson(ex, ok ? 200 : 500, resp.toString());
    }
}
