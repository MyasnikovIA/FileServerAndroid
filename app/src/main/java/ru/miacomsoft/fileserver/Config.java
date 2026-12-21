package ru.miacomsoft.fileserver;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

public class Config {

    public int port = 8080;
    public String host = "0.0.0.0";
    public String webPath = "www";

    public boolean httpsEnabled = false;
    public String httpsCert = "";
    public String httpsKey = "";
    public String httpsKeystore = "";
    public String httpsPassword = "";

    public String consoleShell = "";
    public String consoleCwd = "";
    public long consoleTimeoutSec = 300;
    public long consoleMaxOutputBytes = 1024 * 1024;

    public boolean hermesEnabled = false;
    public String hermesTitle = "Hermes Agent";
    public String hermesIcon  = "☤";
    public String hermesShell = "";
    public String hermesCwd   = "";
    public List<String> hermesCommands = new ArrayList<>();
    public long hermesStartupDelayMs = 800;
    public long hermesCommandDelayMs = 300;

    public boolean videoChatEnabled = false;
    public int videoChatPort = 8081;
    public String wsGuid = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

    public JSONArray autostartAndroid = new JSONArray();
    public JSONArray autostartJs = new JSONArray();
    public JSONArray autostartWm = new JSONArray();

    public Map<String, User> users = new LinkedHashMap<>();
    public List<Share> shares = new ArrayList<>();

    public static class User {
        public String name = "";
        public String password = "";
        public long quotaMb = -1;
        public boolean consoleEnabled = false;
        public boolean hasQuota() { return quotaMb >= 0; }
    }

    public static class Share {
        public String name = "";
        /** Для local share — путь на локальном диске.
         *  Для remote share — путь-префикс на удалённом сервере ("" = корень удалённого). */
        public String physical = "";
        public String type = "folder";
        public Set<String> access = new HashSet<>();
        public boolean anonymous = false;
        public Set<String> users = new HashSet<>();
        public long quotaMb = -1;

        // ============================================================
        // REMOTE SHARE — проксирование к другому FileServer
        // ============================================================
        public String remoteUrl  = "";
        public String remoteUser = "";
        public String remotePass = "";

        public boolean isFolder() { return "folder".equalsIgnoreCase(type); }
        public boolean isFile()   { return !isFolder(); }
        public boolean isRoot()   { return name == null || name.isEmpty(); }
        public boolean hasRead()   { return access.contains("read");   }
        public boolean hasWrite()  { return access.contains("write");  }
        public boolean hasDelete() { return access.contains("delete"); }
        public boolean hasQuota()  { return quotaMb >= 0; }

        /** Remote-share проксирует запросы к удалённому FileServer. */
        public boolean isRemote() {
            return remoteUrl != null && !remoteUrl.isEmpty();
        }

        public boolean visibleTo(String username, boolean anonymousSession) {
            if (anonymous) return true;
            if (anonymousSession) return false;
            return username != null && users.contains(username);
        }

        /**
         * Локальный физический путь. Для remote-share — null
         * (проверяйте isRemote() перед использованием).
         */
        public Path physicalPath() {
            if (isRemote()) return null;
            return java.nio.file.Paths.get(physical).toAbsolutePath().normalize();
        }
    }

    // ============================================================
    // Загрузка
    // ============================================================

    public static Config load(Path configPath) throws IOException, JSONException {
        if (!Files.exists(configPath)) {
            throw new IOException("Config file not found: " + configPath);
        }
        String raw = new String(Files.readAllBytes(configPath), StandardCharsets.UTF_8);
        String cleanJson = JsonCommentsStripper.strip(raw);
        JSONObject root = new JSONObject(cleanJson);

        Config cfg = new Config();

        JSONObject http = root.optJSONObject("http");
        if (http != null) {
            cfg.port = http.optInt("port", cfg.port);
            cfg.host = http.optString("host", cfg.host);
        }

        JSONObject https = root.optJSONObject("https");
        if (https != null) {
            cfg.httpsEnabled = https.optBoolean("enabled", false);
            cfg.httpsCert = https.optString("cert", "");
            cfg.httpsKey = https.optString("key", "");
            cfg.httpsKeystore = https.optString("keystore", "");
            cfg.httpsPassword = https.optString("password", "");
        }

        String web = root.optString("web", "");
        if (web != null && !web.trim().isEmpty()) cfg.webPath = web.trim();

        JSONObject console = root.optJSONObject("console");
        if (console != null) {
            cfg.consoleShell = console.optString("shell", "");
            cfg.consoleCwd = console.optString("cwd", "");
            cfg.consoleTimeoutSec = console.optLong("timeoutSec", 300);
            cfg.consoleMaxOutputBytes = console.optLong("maxOutputBytes", 1024 * 1024);
        }

        JSONObject hermes = root.optJSONObject("hermes");
        if (hermes != null) {
            cfg.hermesEnabled = hermes.optBoolean("enabled", false);
            cfg.hermesTitle   = hermes.optString("title", "Hermes Agent").trim();
            cfg.hermesIcon    = hermes.optString("icon",  "☤").trim();
            cfg.hermesShell   = hermes.optString("shell", "").trim();
            cfg.hermesCwd     = hermes.optString("cwd",   "").trim();
            cfg.hermesStartupDelayMs = hermes.optLong("startupDelayMs", 800);
            cfg.hermesCommandDelayMs = hermes.optLong("commandDelayMs", 300);

            JSONArray cmds = hermes.optJSONArray("commands");
            if (cmds != null) {
                for (int i = 0; i < cmds.length(); i++) {
                    String c = cmds.optString(i, "").trim();
                    if (!c.isEmpty()) cfg.hermesCommands.add(c);
                }
            }
        }

        JSONObject vc = root.optJSONObject("videochat");
        if (vc != null) {
            cfg.videoChatEnabled = vc.optBoolean("enabled", false);
            cfg.videoChatPort = vc.optInt("port", 8081);
            String guid = vc.optString("wsGuid", "").trim();
            if (!guid.isEmpty()) cfg.wsGuid = guid;
        }

        JSONObject ast = root.optJSONObject("autostart");
        if (ast != null) {
            JSONArray apps = ast.optJSONArray("androidApps");
            if (apps != null) cfg.autostartAndroid = apps;
            JSONArray js = ast.optJSONArray("jsScripts");
            if (js != null) cfg.autostartJs = js;
            JSONArray wm = ast.optJSONArray("wmApps");
            if (wm != null) cfg.autostartWm = wm;
        }

        JSONArray arrU = root.optJSONArray("users");
        if (arrU != null) {
            for (int i = 0; i < arrU.length(); i++) {
                JSONObject u = arrU.getJSONObject(i);
                User user = new User();
                user.name = u.optString("name", "").trim();
                user.password = u.optString("password", "");
                user.quotaMb = u.optLong("quota", -1);
                user.consoleEnabled = u.optBoolean("console", false);
                if (user.name.isEmpty()) continue;
                cfg.users.put(user.name, user);
            }
        }

        boolean rootShareLogged = false;
        JSONArray arrS = root.optJSONArray("shares");
        if (arrS != null) {
            for (int i = 0; i < arrS.length(); i++) {
                JSONObject s = arrS.getJSONObject(i);
                Share sh = new Share();
                sh.name = s.optString("name", "").trim();
                sh.physical = s.optString("physical", "").trim();
                sh.type = s.optString("type", "folder").toLowerCase();
                sh.anonymous = s.optBoolean("anonymous", false);
                sh.quotaMb = s.optLong("quota", -1);

                // === REMOTE-ПОЛЯ (алиасы: URL/remoteUrl, user_name/remoteUser, user_pass/remotePass)
                String rUrl = s.optString("URL", "");
                if (rUrl == null || rUrl.isEmpty()) rUrl = s.optString("remoteUrl", "");
                rUrl = rUrl == null ? "" : rUrl.trim();
                while (rUrl.endsWith("/")) rUrl = rUrl.substring(0, rUrl.length() - 1);
                sh.remoteUrl = rUrl;

                String rUser = s.optString("user_name", "");
                if (rUser == null || rUser.isEmpty()) rUser = s.optString("remoteUser", "");
                sh.remoteUser = rUser == null ? "" : rUser.trim();

                String rPass = s.optString("user_pass", "");
                if (rPass == null || rPass.isEmpty()) rPass = s.optString("remotePass", "");
                sh.remotePass = rPass == null ? "" : rPass;

                JSONArray acc = s.optJSONArray("access");
                if (acc != null) {
                    for (int k = 0; k < acc.length(); k++) {
                        sh.access.add(acc.getString(k).toLowerCase());
                    }
                }
                if (sh.access.isEmpty()) sh.access.add("read");

                JSONArray us = s.optJSONArray("users");
                if (us != null) {
                    for (int k = 0; k < us.length(); k++) {
                        sh.users.add(us.getString(k));
                    }
                }

                // Локальный share без physical не имеет смысла; remote — имеет
                // (physical="" означает «корень удалённого сервера»).
                if (!sh.isRemote() && sh.physical.isEmpty()) continue;

                if (sh.isRoot()) {
                    if (rootShareLogged) continue;
                    rootShareLogged = true;
                }
                cfg.shares.add(sh);
            }
        }

        return cfg;
    }

    // ============================================================
    // СОХРАНЕНИЕ КОНФИГА
    // ============================================================

    public JSONObject toJson() throws JSONException {
        JSONObject root = new JSONObject();

        JSONObject http = new JSONObject();
        http.put("port", port);
        http.put("host", host);
        root.put("http", http);

        if (httpsEnabled) {
            JSONObject https = new JSONObject();
            https.put("enabled", true);
            https.put("cert", httpsCert);
            https.put("key", httpsKey);
            https.put("keystore", httpsKeystore);
            https.put("password", httpsPassword);
            root.put("https", https);
        }

        root.put("web", webPath);

        if (!consoleShell.isEmpty()) {
            JSONObject console = new JSONObject();
            console.put("shell", consoleShell);
            console.put("cwd", consoleCwd);
            console.put("timeoutSec", consoleTimeoutSec);
            console.put("maxOutputBytes", consoleMaxOutputBytes);
            root.put("console", console);
        }

        if (hermesEnabled) {
            JSONObject hermes = new JSONObject();
            hermes.put("enabled", true);
            hermes.put("title", hermesTitle);
            hermes.put("icon", hermesIcon);
            hermes.put("shell", hermesShell);
            hermes.put("cwd", hermesCwd);
            hermes.put("startupDelayMs", hermesStartupDelayMs);
            hermes.put("commandDelayMs", hermesCommandDelayMs);
            hermes.put("commands", new JSONArray(hermesCommands));
            root.put("hermes", hermes);
        }

        if (videoChatEnabled) {
            JSONObject vc = new JSONObject();
            vc.put("enabled", true);
            vc.put("port", videoChatPort);
            vc.put("wsGuid", wsGuid);
            root.put("videochat", vc);
        }

        if (autostartAndroid.length() > 0 || autostartJs.length() > 0 || autostartWm.length() > 0) {
            JSONObject ast = new JSONObject();
            if (autostartAndroid.length() > 0) ast.put("androidApps", autostartAndroid);
            if (autostartJs.length() > 0) ast.put("jsScripts", autostartJs);
            if (autostartWm.length() > 0) ast.put("wmApps", autostartWm);
            root.put("autostart", ast);
        }

        JSONArray arrU = new JSONArray();
        for (User u : users.values()) {
            JSONObject jo = new JSONObject();
            jo.put("name", u.name);
            jo.put("password", u.password);
            jo.put("quota", u.quotaMb);
            jo.put("console", u.consoleEnabled);
            arrU.put(jo);
        }
        root.put("users", arrU);

        JSONArray arrS = new JSONArray();
        for (Share sh : shares) {
            JSONObject jo = new JSONObject();
            jo.put("name", sh.name);
            jo.put("physical", sh.physical);
            jo.put("type", sh.type);
            jo.put("access", new JSONArray(sh.access));
            jo.put("anonymous", sh.anonymous);
            jo.put("users", new JSONArray(sh.users));
            jo.put("quota", sh.quotaMb);

            // === REMOTE-ПОЛЯ (только если share действительно remote)
            if (sh.isRemote()) {
                jo.put("URL", sh.remoteUrl);
                jo.put("user_name", sh.remoteUser);
                jo.put("user_pass", sh.remotePass);
            }
            arrS.put(jo);
        }
        root.put("shares", arrS);

        return root;
    }

    public void save(Path configPath) throws IOException {
        try {
            JSONObject root = toJson();
            String jsonString = root.toString(2);
            Files.write(configPath, jsonString.getBytes(StandardCharsets.UTF_8));
        } catch (JSONException e) {
            throw new IOException("Failed to serialize config", e);
        }
    }

    public Share findShare(String name) {
        if (name == null || name.isEmpty()) return null;
        for (Share sh : shares) {
            if (sh.isRoot()) continue;
            if (sh.name.equals(name)) return sh;
        }
        return null;
    }

    public Share findRootShare() {
        for (Share sh : shares) {
            if (sh.isRoot()) return sh;
        }
        return null;
    }
}