// ============================================================
// 63-android-apps.js — Android программы + Settings + Launcher + APK
// ============================================================
//
// Запуск приложений:
//   • Встроенный WebView приложения FileServer:
//         window.AndroidBridge.launchApp(pkg, activity) → startActivity
//   • Внешний браузер (Chrome на ПК / телефоне, другой клиент):
//         POST /api/android/launch?pkg=...&activity=...
//         → сервер вызывает AndroidBridge.launchAppFromServer(...)
//         → startActivity с FLAG_ACTIVITY_NEW_TASK
//
// Список приложений:
//   • Встроенный WebView:     window.AndroidBridge.getApps()  (локально)
//   • Внешний браузер:        GET /api/apps                    (с сервера)
// ============================================================

(function () {
    'use strict';

    if (window.FAR && window.FAR.AndroidPrograms) return;
    window.FAR = window.FAR || {};

    FAR.AndroidPrograms = {
        available: false,
        apps: []
    };

    // ============================================================
    // Определение, в каком контексте работаем
    // ============================================================

    function isInAndroidApp() {
        try {
            if (typeof window.AndroidBridge === 'undefined' || !window.AndroidBridge) return false;
            if (typeof window.AndroidBridge.isAndroidApp !== 'function') return false;
            return !!window.AndroidBridge.isAndroidApp();
        } catch (e) { return false; }
    }

    function hasAndroidLaunchBridge() {
        try {
            return (typeof window.AndroidBridge !== 'undefined')
                && window.AndroidBridge
                && (typeof window.AndroidBridge.launchApp === 'function');
        } catch (e) { return false; }
    }

    // ============================================================
    // Базовый URL FileServer
    // ============================================================
    // Определяем по цепочке: currentConn.url → side[*].db.url →
    // FAR.db.url → location.origin. Всегда возвращаем БЕЗ trailing '/'.

    function getServerBase() {
        function norm(u) {
            if (!u) return '';
            return String(u).replace(/\/+$/, '');
        }
        try {
            if (FAR.currentConn && FAR.currentConn.url) {
                return norm(FAR.currentConn.url);
            }
        } catch (e) {}
        try {
            if (FAR.side) {
                for (var i = 0; i < 2; i++) {
                    var k = (i === 0) ? 'left' : 'right';
                    var c = FAR.side[k];
                    if (c && c.db && c.db.url) {
                        return norm(c.db.url);
                    }
                }
            }
        } catch (e) {}
        try {
            if (FAR.db && FAR.db.url) {
                return norm(FAR.db.url);
            }
        } catch (e) {}
        try {
            return norm(location.origin);
        } catch (e) {
            return '';
        }
    }

    /**
     * Регистрирует base в FAR._knownServers, чтобы глобальная fetch-обёртка
     * (04b-auth-token.js) подставила Authorization: Bearer <token>.
     * Без этого обёртка не тронет запрос, и мы останемся только на куке
     * (которая может не отправиться при CORS).
     */
    function ensureServerRegistered(base) {
        if (!base) return;
        try {
            if (typeof FAR.registerServer === 'function') {
                FAR.registerServer(base);
            }
        } catch (e) { /* ignore */ }
    }

    // ============================================================
    // Загрузка списка приложений
    // ============================================================

    function loadApps() {
        try {
            const raw = window.AndroidBridge.getApps();
            if (!raw) return [];
            const arr = JSON.parse(raw);
            if (!Array.isArray(arr)) return [];
            arr.sort(function (a, b) {
                return String(a.label || a.pkg || '')
                    .localeCompare(String(b.label || b.pkg || ''), 'ru');
            });
            return arr;
        } catch (e) {
            console.warn('[AndroidPrograms] getApps failed:', e);
            return [];
        }
    }

    // ============================================================
    // Запуск приложения
    // ============================================================

    /**
     * Запуск приложения:
     *   1) встроенный WebView → AndroidBridge.launchApp (прямой вызов)
     *   2) внешний браузер   → POST /api/android/launch
     *
     * Возвращает true, если запрос на запуск отправлен (или мост вернул true).
     */
    function launchApp(pkg, activity) {
        console.log('[AndroidPrograms] launchApp JS: pkg=' + pkg + ' act=' + activity);

        if (!pkg) {
            console.warn('[AndroidPrograms] launchApp: empty pkg');
            if (window.FAR && typeof FAR.toast === 'function') {
                FAR.toast('Не указан пакет', 'error');
            }
            return false;
        }

        // ── Вариант 1: встроенный WebView ──
        if (hasAndroidLaunchBridge()) {
            try {
                console.log('[AndroidPrograms] calling bridge.launchApp...');
                const ok = window.AndroidBridge.launchApp(pkg, activity || '');
                console.log('[AndroidPrograms] bridge.launchApp returned: ' + ok);
                if (ok) return true;

                // Мост вернул false — приложение не найдено / BAL блокирует /
                // что-то ещё. Попробуем HTTP-fallback (может сработать, если
                // мост есть, но activity не найдена — серверный метод
                // попробует другой путь поиска intent).
                console.warn('[AndroidPrograms] bridge.launchApp returned false — trying HTTP fallback');
                return launchAppViaHttp(pkg, activity);
            } catch (e) {
                console.error('[AndroidPrograms] bridge.launchApp EXCEPTION:', e);
                // Не показываем ошибку сразу — пробуем HTTP
                return launchAppViaHttp(pkg, activity);
            }
        }

        // ── Вариант 2: внешний браузер ──
        console.log('[AndroidPrograms] AndroidBridge unavailable — HTTP launch');
        return launchAppViaHttp(pkg, activity);
    }

    /**
     * HTTP-fallback запуска приложения: POST /api/android/launch.
     * Использует fetch-обёртку из 04b-auth-token.js (Bearer + cookie).
     * Возвращает true — запрос отправлен (результат покажет toast).
     */
    function launchAppViaHttp(pkg, activity) {
        const base = getServerBase();
        if (!base) {
            console.error('[AndroidPrograms] launchAppViaHttp: cannot determine server base');
            if (window.FAR && typeof FAR.toast === 'function') {
                FAR.toast('Не удалось определить адрес сервера', 'error');
            }
            return false;
        }

        ensureServerRegistered(base);

        const url = base + '/api/android/launch'
            + '?pkg=' + encodeURIComponent(pkg)
            + '&activity=' + encodeURIComponent(activity || '');

        console.log('[AndroidPrograms] HTTP launch: POST ' + url);

        fetch(url, {
            method: 'POST',
            credentials: 'include'
        })
            .then(function (r) {
                if (!r.ok) {
                    return r.json().catch(function () { return { ok: false, error: 'HTTP ' + r.status }; });
                }
                return r.json().catch(function () { return { ok: false, error: 'bad JSON' }; });
            })
            .then(function (res) {
                if (res && res.ok) {
                    if (window.FAR && typeof FAR.toast === 'function') {
                        FAR.toast('Запуск: ' + (pkg || ''), 'success');
                    }
                } else {
                    var msg = (res && res.error) ? res.error : 'не удалось запустить';
                    console.error('[AndroidPrograms] HTTP launch failed:', res);
                    if (window.FAR && typeof FAR.toast === 'function') {
                        FAR.toast('Ошибка запуска: ' + msg, 'error');
                    }
                }
            })
            .catch(function (e) {
                console.error('[AndroidPrograms] HTTP launch network error:', e);
                if (window.FAR && typeof FAR.toast === 'function') {
                    FAR.toast('Ошибка сети: ' + (e && e.message ? e.message : 'unknown'), 'error');
                }
            });

        return true;
    }

    // ============================================================
    // Настройки Android
    // ============================================================

    function openSettings() {
        try {
            const ok = window.AndroidBridge.openSettings();
            if (!ok && window.FAR && typeof FAR.toast === 'function') {
                FAR.toast('Не удалось открыть настройки', 'error');
            }
            return ok;
        } catch (e) {
            if (window.FAR && typeof FAR.toast === 'function') {
                FAR.toast('Ошибка: ' + e.message, 'error');
            }
            return false;
        }
    }

    // ============================================================
    // Установка APK
    // ============================================================

    function installApk(virtualPath) {
        if (!virtualPath) {
            if (window.FAR && typeof FAR.toast === 'function') {
                FAR.toast('Не указан путь к APK', 'error');
            }
            return false;
        }
        try {
            const ok = window.AndroidBridge.installApk(virtualPath);
            if (!ok) {
                if (window.FAR && typeof FAR.toast === 'function') {
                    FAR.toast('Не удалось установить. Проверьте разрешение ' +
                        '«Установка неизвестных приложений».', 'error');
                }
                return false;
            }
            if (window.FAR && typeof FAR.toast === 'function') {
                FAR.toast('Открыт установщик APK', 'success');
            }
            return true;
        } catch (e) {
            console.error('[AndroidPrograms] installApk exception:', e);
            if (window.FAR && typeof FAR.toast === 'function') {
                FAR.toast('Ошибка установки: ' + e.message, 'error');
            }
            return false;
        }
    }

    // ============================================================
    // Регистрация WM-приложений
    // ============================================================

    const AVATAR_COLORS = [
        '#89b4fa', '#a6e3a1', '#f9e2af', '#f38ba8',
        '#cba6f7', '#94e2d5', '#fab387', '#b4befe'
    ];

    function colorFor(seed) {
        const s = String(seed || '');
        let hash = 0;
        for (let i = 0; i < s.length; i++) hash = ((hash << 5) - hash + s.charCodeAt(i)) | 0;
        return AVATAR_COLORS[Math.abs(hash) % AVATAR_COLORS.length];
    }

    function firstLetterOf(label, pkg) {
        const s = String(label || pkg || '?').trim();
        return s ? s.charAt(0).toUpperCase() : '?';
    }

    function ensureCategory() {
        if (!Array.isArray(FAR.WM.APP_CATEGORIES)) return false;
        const hasCat = FAR.WM.APP_CATEGORIES.some(function (c) { return c && c.id === 'android'; });
        if (!hasCat) {
            FAR.WM.APP_CATEGORIES.unshift({ id: 'android', title: 'Android программы', icon: '🤖' });
        }
        return true;
    }

    function unregisterAndroidApps() {
        if (!FAR.WM || !FAR.WM._apps) return;
        Object.keys(FAR.WM._apps).forEach(function (id) {
            if (id === 'android:refresh') return;
            if (id.indexOf('android:') === 0) {
                delete FAR.WM._apps[id];
                if (FAR.WM.APP_CATEGORY_MAP) delete FAR.WM.APP_CATEGORY_MAP[id];
            }
        });
    }

    /**
     * Регистрирует каждое Android-приложение как WM-приложение.
     * Обработчик onContextMenu — внутри forEach (там appId определён).
     */
    function registerApps() {
        if (!window.FAR || !FAR.WM || typeof FAR.WM.registerApp !== 'function') {
            setTimeout(registerApps, 100); return;
        }
        if (!ensureCategory()) {
            setTimeout(registerApps, 100); return;
        }

        FAR.AndroidPrograms.apps.forEach(function (app) {
            const appId = 'android:' + app.pkg + '/' + (app.activity || 'main');
            FAR.WM.registerApp({
                id: appId,
                title: app.label || app.pkg,
                icon: '📱',
                keywords: (app.pkg || '') + ' ' + (app.label || ''),
                iconImg: app.icon || null,
                firstLetter: firstLetterOf(app.label, app.pkg),
                firstLetterColor: colorFor(app.pkg),
                androidPkg: app.pkg,
                androidActivity: app.activity || '',
                directLaunch: function () { launchApp(app.pkg, app.activity); },

                onContextMenu: function (e) {
                    e.preventDefault();
                    e.stopPropagation();

                    const menu = document.getElementById('wmContextMenu');
                    if (!menu) return;
                    menu.innerHTML = '';

                    FAR.WM._addCtxItem(menu, '🚀 Добавить в автозапуск', function () {
                        FAR.Autostart.addAndroidApp(app.pkg, app.activity || '', app.label);
                    });

                    FAR.WM._positionContextMenu(menu, e.clientX, e.clientY);
                }
            });
            if (FAR.WM.APP_CATEGORY_MAP) FAR.WM.APP_CATEGORY_MAP[appId] = 'android';
        });

        // Кнопка "Обновить список"
        FAR.WM.registerApp({
            id: 'android:refresh',
            title: '🔄 Обновить список',
            icon: '🔄',
            keywords: 'обновить refresh reload android приложения',
            directLaunch: function () {
                const n = FAR.AndroidPrograms.reloadApps();
                FAR.toast('Обновлено приложений: ' + n, 'success');
            }
        });
        if (FAR.WM.APP_CATEGORY_MAP) FAR.WM.APP_CATEGORY_MAP['android:refresh'] = 'android';

        console.log('[AndroidPrograms] зарегистрировано приложений: '
            + FAR.AndroidPrograms.apps.length);
    }

    function registerSettingsApp() {
        if (!window.FAR || !FAR.WM || typeof FAR.WM.registerApp !== 'function') {
            setTimeout(registerSettingsApp, 100); return;
        }
        if (FAR.WM.getApp && FAR.WM.getApp('settings')) return;
        FAR.WM.registerApp({
            id: 'settings',
            title: 'Настройки Android',
            icon: '⚙️',
            keywords: 'settings настройки system android',
            directLaunch: function () { openSettings(); }
        });
        if (FAR.WM.APP_CATEGORY_MAP) FAR.WM.APP_CATEGORY_MAP['settings'] = 'system';
    }

    function registerDefaultLauncherApp() {
        if (!window.FAR || !FAR.WM || typeof FAR.WM.registerApp !== 'function') {
            setTimeout(registerDefaultLauncherApp, 100); return;
        }
        if (FAR.WM.getApp && FAR.WM.getApp('default-launcher')) return;
        FAR.WM.registerApp({
            id: 'default-launcher',
            title: 'Лаунчер по умолчанию',
            icon: '🏠',
            keywords: 'launcher home default лаунчер главный экран',
            directLaunch: function () {
                try {
                    if (window.AndroidBridge.isDefaultLauncher()) {
                        if (window.FAR && typeof FAR.toast === 'function') {
                            FAR.toast('Это приложение уже является лаунчером', 'success');
                        }
                        return;
                    }
                } catch (e) { /* ignore */ }
                try {
                    const bridge = window.AndroidBridge;
                    const ok = (typeof bridge.requestDefaultLauncher === 'function')
                        ? bridge.requestDefaultLauncher()
                        : bridge.openHomeSettings();
                    if (!ok && window.FAR && typeof FAR.toast === 'function') {
                        FAR.toast('Не удалось открыть настройки', 'error');
                    }
                } catch (e) {
                    if (window.FAR && typeof FAR.toast === 'function') {
                        FAR.toast('Ошибка: ' + e.message, 'error');
                    }
                }
            }
        });
        if (FAR.WM.APP_CATEGORY_MAP) FAR.WM.APP_CATEGORY_MAP['default-launcher'] = 'system';
    }

    // ============================================================
    // Перезагрузка списка
    // ============================================================

    function reloadApps() {
        if (!isInAndroidApp()) {
            initRemoteApps();
            return FAR.AndroidPrograms.apps.length;
        }
        try {
            unregisterAndroidApps();
            FAR.AndroidPrograms.apps = loadApps();
            if (FAR.AndroidPrograms.apps.length > 0) registerApps();
            if (FAR.WM && typeof FAR.WM._renderStartMenu === 'function') {
                const sm = document.getElementById('wmStartMenu');
                if (sm && sm.classList.contains('open')) FAR.WM._renderStartMenu('');
            }
            return FAR.AndroidPrograms.apps.length;
        } catch (e) {
            console.warn('[AndroidPrograms] reloadApps:', e);
            return 0;
        }
    }

    // ============================================================
    // Определение .apk
    // ============================================================

    FAR.isApkFile = function (item) {
        if (!item || item.isFolder) return false;
        const n = String(item.name || item.path || '').toLowerCase();
        return n.endsWith('.apk');
    };

    // ============================================================
    // Init
    // ============================================================

    function init() {
        if (isInAndroidApp()) {
            FAR.AndroidPrograms.available = true;
            FAR.AndroidPrograms.apps = loadApps();
            console.log('[AndroidPrograms] найдено приложений: '
                + FAR.AndroidPrograms.apps.length);
            if (FAR.AndroidPrograms.apps.length > 0) registerApps();
            // Системные настройки и смена лаунчера — только локально,
            // из WebView приложения; удалённый браузер их не показывает.
            registerSettingsApp();
            registerDefaultLauncherApp();
        } else {
            initRemoteApps();                       // ← удалённый клиент
        }
    }

    function initRemoteApps() {
        fetch('/api/apps', { credentials: 'include' })
            .then(r => r.ok ? r.json() : { apps: [] })
            .then(d => {
                const arr = Array.isArray(d.apps) ? d.apps : [];
                arr.sort((a, b) => String(a.label || a.pkg || '')
                    .localeCompare(String(b.label || b.pkg || ''), 'ru'));
                FAR.AndroidPrograms.available = true;
                FAR.AndroidPrograms.apps = arr;
                if (arr.length > 0) registerApps();
                if (FAR.WM && typeof FAR.WM._renderStartMenu === 'function') {
                    const sm = document.getElementById('wmStartMenu');
                    if (sm && sm.classList.contains('open')) FAR.WM._renderStartMenu('');
                }
            })
            .catch(e => console.warn('[AndroidPrograms] /api/apps failed:', e));
    }

    FAR.AndroidPrograms.launch = launchApp;
    FAR.AndroidPrograms.installApk = installApk;
    FAR.AndroidPrograms.openSettings = openSettings;
    FAR.AndroidPrograms.reloadApps = reloadApps;

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }

})();
