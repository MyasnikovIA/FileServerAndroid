package ru.miacomsoft.fileserver;

import java.nio.file.Files;
import java.nio.file.NoSuchFileException;
import java.nio.file.Path;

/**
 * VirtualResolver — резолв виртуального пути.
 *
 *   ""                          → корень (список)
 *   "Documents"                 → share "Documents", rel=""
 *   "Documents/sub/file.txt"    → share "Documents", rel="sub/file.txt"
 *
 * ROOT SHARE (name=""):
 *   если первый сегмент пути не совпал ни с одним явным share,
 *   весь путь уходит внутрь root share.
 *
 * REMOTE SHARE (share.isRemote() == true):
 *   • physicalPath() == null — на локальном диске ничего нет;
 *   • вместо physicalPath заполняется remotePath — путь на удалённом
 *     сервере (уже с учётом share.physical и rel);
 *   • проверка существования физического корня НЕ выполняется —
 *     её делает удалённый сервер сам;
 *   • правило «file share не имеет детей» действует и для remote.
 */
public class VirtualResolver {

    public static class Resolved {
        public Config.Share share;      // null для чистого корня
        public String relPath = "";
        public Path   physicalPath;     // null для remote (или для чистого корня)
        public boolean isRoot = false;
        public boolean isRemote = false;
        /** Путь на удалённом сервере (уже с учётом share.physical).
         *  null для локальных share. */
        public String remotePath;
    }

    public static Resolved resolve(AuthService auth, AuthService.Session session,
                                   String virtualPath, String action)
            throws NoSuchFileException {

        String norm = FileService.normalize(virtualPath);

        // Чистый корень
        if (norm.isEmpty()) {
            Resolved r = new Resolved();
            r.isRoot = true;
            return r;
        }

        // Разбор "shareName/rest"
        String shareName;
        String rest;
        int slash = norm.indexOf('/');
        if (slash < 0) { shareName = norm; rest = ""; }
        else           { shareName = norm.substring(0, slash); rest = norm.substring(slash + 1); }

        // 1. Явный share по имени
        Config.Share share = auth.config().findShare(shareName);

        // 2. Fallback на root share
        if (share == null) {
            Config.Share rootShare = auth.config().findRootShare();
            if (rootShare != null) {
                share = rootShare;
                // Для root share весь путь идёт внутрь
                rest = norm;
            } else {
                throw new java.util.NoSuchElementException("Unknown share: " + shareName);
            }
        }

        // Проверка прав (локальные правила доступа — работают и для remote)
        boolean ok;
        switch (action) {
            case "read":   ok = auth.canRead(session, share);   break;
            case "write":  ok = auth.canWrite(session, share);  break;
            case "delete": ok = auth.canDelete(session, share); break;
            default:       ok = false;
        }
        if (!ok) {
            throw new SecurityException("Access denied to share: " + share.name
                    + " (" + action + ")");
        }

        // Файловый share не имеет детей
        if (share.isFile() && !rest.isEmpty()) {
            throw new NoSuchFileException("File share has no children: " + virtualPath);
        }

        // ------------------------------------------------------------
        // REMOTE share
        // ------------------------------------------------------------
        if (share.isRemote()) {
            Resolved r = new Resolved();
            r.share = share;
            r.relPath = rest;
            r.isRemote = true;
            // Удалённый путь с учётом share.physical:
            //   physical=""           + rest="a/b" → "a/b"
            //   physical="dir_local"  + rest="a"   → "dir_local/a"
            //   physical="logo.png"   + rest=""    → "logo.png"
            //   physical=""           + rest=""    → ""  (корень удалённого)
            r.remotePath = RemoteShareService.buildRemotePath(share, rest);
            // Локального физического пути нет:
            r.physicalPath = null;
            // Проверка существования физического корня НЕ выполняется:
            // удалённый сервер сам вернёт 404/403 при обращении.
            return r;
        }

        // ------------------------------------------------------------
        // LOCAL share
        // ------------------------------------------------------------
        Path shareRoot;
        try {
            shareRoot = share.physicalPath();
        } catch (Exception e) {
            throw new java.util.NoSuchElementException(
                    "Share '" + share.name + "' has invalid physical path");
        }
        if (!Files.exists(shareRoot)) {
            throw new java.util.NoSuchElementException(
                    "Share '" + share.name + "' is not available: "
                            + shareRoot + " (SD card removed or disk detached)");
        }
        if (!Files.isDirectory(shareRoot) && !Files.isRegularFile(shareRoot)) {
            throw new java.util.NoSuchElementException(
                    "Share '" + share.name + "' is not available: "
                            + shareRoot + " is not a file/directory");
        }

        Path physical = shareRoot;
        if (!rest.isEmpty()) {
            physical = physical.resolve(rest).normalize();
            if (!physical.startsWith(shareRoot)) {
                throw new SecurityException("Path escapes share: " + virtualPath);
            }
        }

        Resolved r = new Resolved();
        r.share = share;
        r.relPath = rest;
        r.physicalPath = physical;
        return r;
    }
}