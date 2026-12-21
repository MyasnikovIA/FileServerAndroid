// ============================================================
// 67-misphere.js — WM-приложение «MiSphere 360 Converter»
// ============================================================
//
// НАЗНАЧЕНИЕ:
//   GUI-обёртка над MISphereConverter (Android Java-ядро).
//   Адаптирует алгоритм проекта 3 (FisheyeConverter.java) к
//   Android-приложению: единая скриптовая панель внутри WM-окна.
//
// РЕЖИМЫ:
//   • Один файл — srcPath → dstPath
//   • Каталог — srcDir  → dstDir (рекурсивно, с outputPrefix)
//
// АВТОДЕТЕКТ / КОНТЕКСТНОЕ МЕНЮ:
//   Открывается из 47-wm-viewers.js (при открытии картинки,
//   если AndroidBridge.misphereQuickCheck сказал likelyFisheye)
//   или из 34-context-menu.js («Открыть → MiSphere»).
//
//   В props может прийти:
//     { file: item, side: 'left'|'right' }    — single-режим,
//                                                srcPath = item.path
//     { srcDir: '/Share/in', side: 'left' }   — batch-режим
//
// ИНТЕГРАЦИЯ:
//   • window.AndroidBridge.misphereModels()  → список моделей
//   • window.AndroidBridge.misphereStart(json) → taskId
//   • window.AndroidBridge.misphereStatus(id)  → Task JSON (poll)
//   • window.AndroidBridge.misphereCancel(id, token) → отмена
//   • window.AndroidBridge.misphereList(token)  → список задач (для debugging)
//
// ПРОГРЕСС:
//   Поллинг каждые 500 мс (аналог PropertyChangeListener
//   в SwingWorker — см. ConverterFrame.java в проекте 3).
//   При status ∈ {done, error, canceled} — остановка поллинга,
//   тост, reloadPanel активной панели (чтобы новые файлы появились).
//
// НАСТРОЙКИ:
//   localStorage['filebd_misphere_settings'] = {
//     mode, model, fov, flipY, quality, checkFormat,
//     srcDir, dstDir, outputPrefix, lastDstPath
//   }
//   — сохраняются между сессиями.
//
// ============================================================

(function () {
    'use strict';

    if (window.FAR && FAR.MiSphere && FAR.MiSphere._registered) return;
    window.FAR = window.FAR || {};
    FAR.MiSphere = FAR.MiSphere || {};

    // ──────────────────────────────────────────────────────────
    //  Константы
    // ──────────────────────────────────────────────────────────

    FAR.MiSphere.LS_KEY = 'filebd_misphere_settings';

    FAR.MiSphere.POLL_INTERVAL_MS = 500;
    FAR.MiSphere.DEFAULT_FOV       = 195.0;
    FAR.MiSphere.DEFAULT_QUALITY   = 95;

    // ──────────────────────────────────────────────────────────
    //  Проверка, что мы в Android-приложении
    // ──────────────────────────────────────────────────────────

    function hasBridge() {
        return (typeof window.AndroidBridge !== 'undefined')
            && window.AndroidBridge
            && (typeof window.AndroidBridge.misphereStart === 'function');
    }

    // ──────────────────────────────────────────────────────────
    //  localStorage: настройки
    // ──────────────────────────────────────────────────────────

    function loadSettings() {
        const defaults = {
            mode: 'single',
            model: 'MI_SPHERE',
            fov: FAR.MiSphere.DEFAULT_FOV,
            flipY: false,
            quality: FAR.MiSphere.DEFAULT_QUALITY,
            checkFormat: true,
            srcDir: '',
            dstDir: '',
            outputPrefix: '',
            lastDstPath: ''
        };
        try {
            const raw = localStorage.getItem(FAR.MiSphere.LS_KEY);
            if (!raw) return defaults;
            const obj = JSON.parse(raw);
            if (!obj || typeof obj !== 'object') return defaults;
            return Object.assign(defaults, obj);
        } catch (e) {
            return defaults;
        }
    }

    function saveSettings(s) {
        try {
            localStorage.setItem(FAR.MiSphere.LS_KEY, JSON.stringify(s));
        } catch (e) { /* ignore */ }
    }

    // ──────────────────────────────────────────────────────────
    //  Утилиты
    // ──────────────────────────────────────────────────────────

    function ts() {
        const d = new Date();
        const hh = String(d.getHours()).padStart(2, '0');
        const mm = String(d.getMinutes()).padStart(2, '0');
        const ss = String(d.getSeconds()).padStart(2, '0');
        const ms = String(d.getMilliseconds()).padStart(3, '0');
        return '[' + hh + ':' + mm + ':' + ss + '.' + ms + ']';
    }

    function getToken() {
        try {
            if (FAR.authToken) return FAR.authToken;
            const ctx = FAR.side && FAR.side[FAR.activePanel];
            if (ctx && ctx.db && ctx.db.token) return ctx.db.token;
        } catch (e) { /* ignore */ }
        return '';
    }

    function misphereAuthHeaders(extra) {
        const h = Object.assign({}, extra || {});
        const token = getToken();
        if (token) h['Authorization'] = 'Bearer ' + token;
        return h;
    }

    function findConnCredentials() {
        try {
            for (const side of ['left', 'right']) {
                const ctx = FAR.side && FAR.side[side];
                if (ctx && ctx.conn && ctx.conn.user) {
                    return { user: ctx.conn.user, pass: ctx.conn.pass || '' };
                }
            }
        } catch (e) { /* ignore */ }
        try {
            const keys = ['filebd_conn_left', 'filebd_conn_right', 'filebd_conn'];
            for (const key of keys) {
                const raw = localStorage.getItem(key);
                if (!raw) continue;
                const c = JSON.parse(raw);
                if (c && c.user) return { user: c.user, pass: c.pass || '' };
            }
        } catch (e) { /* ignore */ }
        return null;
    }

    // Сервер хранит токены в памяти и теряет их при перезапуске.
    // Страница при этом может продолжать «помнить» старый FAR.authToken.
    // Проверяем его через /api/whoami и при необходимости логинимся заново
    // по сохранённым учётным данным (FAR.side[side].conn / filebd_conn).
    async function ensureFreshAuth() {
        const token = getToken();
        if (token) {
            try {
                const r = await fetch('/api/whoami', {
                    credentials: 'omit',
                    headers: { 'Authorization': 'Bearer ' + token }
                });
                if (r.ok) {
                    const data = await r.json();
                    if (data && !data.anonymous) return true;
                }
            } catch (e) { /* ignore */ }
        }
        const creds = findConnCredentials();
        if (!creds || !creds.user) return false;
        try {
            const r = await fetch('/api/login', {
                method: 'POST',
                credentials: 'include',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ user: creds.user, pass: creds.pass || '' })
            });
            if (!r.ok) return false;
            const data = await r.json();
            if (data && data.ok && data.token) {
                if (typeof FAR.setAuthToken === 'function') {
                    FAR.setAuthToken(data.token);
                } else {
                    FAR.authToken = data.token;
                }
                return true;
            }
        } catch (e) {
            console.warn('[MiSphere] re-login failed:', e);
        }
        return false;
    }

    function getActiveSide() {
        return FAR.activePanel || 'left';
    }

    function defaultPanoDstPath(srcPath) {
        const norm = FAR.normPath(srcPath || '');
        if (!norm) return '';
        const slash = norm.lastIndexOf('/');
        const dir = slash >= 0 ? norm.substring(0, slash) : '';
        const file = slash >= 0 ? norm.substring(slash + 1) : norm;
        const dot = file.lastIndexOf('.');
        const base = dot > 0 ? file.substring(0, dot) : file;
        const newName = 'pano_' + base + '.jpg';
        return dir ? ('/' + dir + '/' + newName) : ('/' + newName);
    }

    function parseBridgeJson(raw) {
        if (raw == null) return null;
        if (typeof raw === 'object') return raw;
        try {
            return JSON.parse(raw);
        } catch (e) {
            return { ok: false, error: 'Invalid JSON from bridge: ' + String(raw).substring(0, 100) };
        }
    }

    // ──────────────────────────────────────────────────────────
    //  API-слой: AndroidBridge (WebView) или HTTP (удалённый браузер)
    // ──────────────────────────────────────────────────────────

    async function httpJson(url, opts) {
        opts = opts || {};
        opts.credentials = 'include';
        opts.headers = misphereAuthHeaders(opts.headers);
        const r = await fetch(url, opts);
        let data = null;
        try { data = await r.json(); } catch (e) {}
        if (!r.ok) {
            return {
                ok: false,
                error: (data && (data.error || data.message)) || ('HTTP ' + r.status)
            };
        }
        return data || { ok: false, error: 'Invalid JSON response' };
    }

    async function startMisphereTask(req) {
        await ensureFreshAuth();
        req.token = getToken();
        if (hasBridge()) {
            try {
                return parseBridgeJson(window.AndroidBridge.misphereStart(JSON.stringify(req)));
            } catch (e) {
                return { ok: false, error: e.message };
            }
        }
        try {
            return await httpJson('/api/misphere/start', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(req)
            });
        } catch (e) {
            return { ok: false, error: e.message };
        }
    }

    async function fetchMisphereStatus(taskId) {
        if (hasBridge()) {
            try {
                return parseBridgeJson(window.AndroidBridge.misphereStatus(taskId));
            } catch (e) {
                return { ok: false, error: e.message };
            }
        }
        try {
            return await httpJson('/api/misphere/status?taskId=' + encodeURIComponent(taskId));
        } catch (e) {
            return { ok: false, error: e.message };
        }
    }

    async function cancelMisphereTask(taskId, token) {
        if (hasBridge()) {
            try {
                return parseBridgeJson(window.AndroidBridge.misphereCancel(taskId, token));
            } catch (e) {
                return { ok: false, error: e.message };
            }
        }
        try {
            return await httpJson('/api/misphere/cancel?taskId=' +
                encodeURIComponent(taskId), { method: 'POST' });
        } catch (e) {
            return { ok: false, error: e.message };
        }
    }

    // ──────────────────────────────────────────────────────────
    //  Кэш моделей камер
    // ──────────────────────────────────────────────────────────

    FAR.MiSphere.models = null;
    FAR.MiSphere._modelsLoaded = false;

    function fallbackModels() {
        return [
            { id: 'MI_SPHERE', displayName: 'Xiaomi Mi Sphere (Mijia)', defaultFov: 195.0, flipY: false },
            { id: 'CUSTOM',    displayName: 'Custom / Manual FOV',      defaultFov: 195.0, flipY: false }
        ];
    }

    function parseModelsResponse(data) {
        if (data && Array.isArray(data.models) && data.models.length > 0) {
            FAR.MiSphere.models = data.models;
            FAR.MiSphere._modelsLoaded = true;
            return data.models;
        }
        return null;
    }

    // Синхронная загрузка через AndroidBridge (если он доступен).
    function loadModels() {
        if (FAR.MiSphere.models) return FAR.MiSphere.models;
        if (hasBridge() && typeof window.AndroidBridge.misphereModels === 'function') {
            try {
                const models = parseModelsResponse(
                    parseBridgeJson(window.AndroidBridge.misphereModels()));
                if (models) return models;
            } catch (e) {
                console.warn('[MiSphere] bridge models failed:', e);
            }
        }
        FAR.MiSphere.models = fallbackModels();
        return FAR.MiSphere.models;
    }

    // Асинхронная загрузка: AndroidBridge → HTTP API → fallback.
    async function loadModelsAsync() {
        if (FAR.MiSphere._modelsLoaded) return FAR.MiSphere.models;
        if (hasBridge() && typeof window.AndroidBridge.misphereModels === 'function') {
            try {
                const models = parseModelsResponse(
                    parseBridgeJson(window.AndroidBridge.misphereModels()));
                if (models) return models;
            } catch (e) {
                console.warn('[MiSphere] bridge models failed:', e);
            }
        }
        try {
            const r = await fetch('/api/misphere/models', {
                credentials: 'include',
                headers: misphereAuthHeaders()
            });
            if (r.ok) {
                const models = parseModelsResponse(await r.json());
                if (models) return models;
            }
        } catch (e) {
            console.warn('[MiSphere] HTTP models failed:', e);
        }
        FAR.MiSphere.models = fallbackModels();
        return FAR.MiSphere.models;
    }

    function findModel(id) {
        const models = loadModels();
        for (const m of models) if (m.id === id) return m;
        return models[0];
    }

    // ──────────────────────────────────────────────────────────
    //  Cleanup
    // ──────────────────────────────────────────────────────────

    FAR.WM._cleanupMisphere = function (win) {
        if (!win || !win.props) return;
        if (win.props._mispherePollTimer) {
            clearInterval(win.props._mispherePollTimer);
            win.props._mispherePollTimer = null;
        }
        win.props._misphereTaskId = null;
        win.props._misphereApi = null;
    };

    // ──────────────────────────────────────────────────────────
    //  Re-open (singleton) — обновляем UI под новый файл
    // ──────────────────────────────────────────────────────────

    FAR.WM._onMisphereReopen = function (win, newProps) {
        if (!win || !win.el) return;
        // Перерисовываем окно полностью с новыми props
        FAR.WM._mountMisphere(win, newProps || {});
    };

    // ──────────────────────────────────────────────────────────
    //  Монтаж UI
    // ──────────────────────────────────────────────────────────

    FAR.WM._mountMisphere = async function (win, props) {
        if (!win || !win.el) return;
        props = props || {};

        // Останавливаем предыдущий поллинг (если был)
        if (win.props._mispherePollTimer) {
            clearInterval(win.props._mispherePollTimer);
            win.props._mispherePollTimer = null;
        }
        win.props._misphereTaskId = null;

        win.el.querySelector('.wm-title-text').textContent = '📷 MiSphere 360 Converter';

        // ── Загружаем модели и настройки ──
        await loadModelsAsync();
        const settings = loadSettings();

        // Если из props пришёл файл — переключаем в single-режим.
        // Если srcDir — в batch.
        let initialMode = settings.mode || 'single';
        let initialSrcPath = '';
        let initialDstPath = settings.lastDstPath || '';
        let initialSrcDir = settings.srcDir || '';
        let initialDstDir = settings.dstDir || '';

        if (props.file && props.file.path) {
            initialMode = 'single';
            initialSrcPath = '/' + FAR.normPath(props.file.path);
            initialDstPath = defaultPanoDstPath(initialSrcPath);
        } else if (props.srcDir) {
            initialMode = 'batch';
            initialSrcDir = '/' + FAR.normPath(props.srcDir);
            if (!initialDstDir) {
                initialDstDir = initialSrcDir + '/_pano';
            }
        }

        // ── Разметка ──
        win.bodyEl.innerHTML =
            '<div style="display:flex; flex-direction:column; height:100%; background:#1e1e2e; color:#cdd6f4; overflow:hidden;">' +

            // === Режим (radio) ===
            '  <div style="display:flex; align-items:center; gap:16px; padding:8px 14px; background:#181825; border-bottom:1px solid #313244; flex-shrink:0;">' +
            '    <span style="font-size:12px; color:#a6adc8; font-weight:bold;">Режим:</span>' +
            '    <label style="display:inline-flex; align-items:center; gap:5px; font-size:12px; cursor:pointer;">' +
            '      <input type="radio" name="msMode" value="single" data-role="mode-single"> 📄 Один файл' +
            '    </label>' +
            '    <label style="display:inline-flex; align-items:center; gap:5px; font-size:12px; cursor:pointer;">' +
            '      <input type="radio" name="msMode" value="batch" data-role="mode-batch"> 📁 Каталог' +
            '    </label>' +
            '  </div>' +

            // === Тело (скролл) ===
            '  <div style="flex:1; min-height:0; overflow-y:auto; padding:14px;">' +

            // === Пути single ===
            '    <div data-role="paths-single" style="display:flex; flex-direction:column; gap:8px; margin-bottom:14px;">' +
            '      <div style="font-size:11px; color:#89b4fa; text-transform:uppercase; letter-spacing:0.5px; font-weight:bold;">Файл источника</div>' +
            '      <div style="display:flex; gap:6px;">' +
            '        <input type="text" data-role="srcPath" readonly ' +
            '               placeholder="Выберите файл..." ' +
            '               style="flex:1; padding:7px 10px; background:#313244; border:1px solid #45475a; border-radius:4px; color:#cdd6f4; font-family:monospace; font-size:12px;">' +
            '        <button data-role="browseSrc" style="padding:0 14px; background:#585b70; color:#cdd6f4; border:none; border-radius:4px; cursor:pointer; font-size:12px; font-weight:bold;">📄 Выбрать</button>' +
            '      </div>' +
            '      <div style="font-size:11px; color:#89b4fa; text-transform:uppercase; letter-spacing:0.5px; font-weight:bold; margin-top:6px;">Файл результата</div>' +
            '      <input type="text" data-role="dstPath" ' +
            '             placeholder="pano_<name>.jpg" ' +
            '             style="padding:7px 10px; background:#313244; border:1px solid #45475a; border-radius:4px; color:#cdd6f4; font-family:monospace; font-size:12px;">' +
            '    </div>' +

            // === Пути batch ===
            '    <div data-role="paths-batch" style="display:none; flex-direction:column; gap:8px; margin-bottom:14px;">' +
            '      <div style="font-size:11px; color:#89b4fa; text-transform:uppercase; letter-spacing:0.5px; font-weight:bold;">Исходный каталог</div>' +
            '      <div style="display:flex; gap:6px;">' +
            '        <input type="text" data-role="srcDir" ' +
            '               placeholder="/Share/in" ' +
            '               style="flex:1; padding:7px 10px; background:#313244; border:1px solid #45475a; border-radius:4px; color:#cdd6f4; font-family:monospace; font-size:12px;">' +
            '        <button data-role="browseSrcDir" style="padding:0 14px; background:#585b70; color:#cdd6f4; border:none; border-radius:4px; cursor:pointer; font-size:12px; font-weight:bold;">📁 Выбрать</button>' +
            '      </div>' +
            '      <div style="font-size:11px; color:#89b4fa; text-transform:uppercase; letter-spacing:0.5px; font-weight:bold; margin-top:6px;">Каталог результата</div>' +
            '      <div style="display:flex; gap:6px;">' +
            '        <input type="text" data-role="dstDir" ' +
            '               placeholder="/Share/out" ' +
            '               style="flex:1; padding:7px 10px; background:#313244; border:1px solid #45475a; border-radius:4px; color:#cdd6f4; font-family:monospace; font-size:12px;">' +
            '        <button data-role="browseDstDir" style="padding:0 14px; background:#585b70; color:#cdd6f4; border:none; border-radius:4px; cursor:pointer; font-size:12px; font-weight:bold;">📁 Выбрать</button>' +
            '      </div>' +
            '      <div style="font-size:11px; color:#89b4fa; text-transform:uppercase; letter-spacing:0.5px; font-weight:bold; margin-top:6px;">Префикс результирующих файлов (необязательно)</div>' +
            '      <input type="text" data-role="outputPrefix" ' +
            '             placeholder="pano_" ' +
            '             style="padding:7px 10px; background:#313244; border:1px solid #45475a; border-radius:4px; color:#cdd6f4; font-family:monospace; font-size:12px;">' +
            '    </div>' +

            // === Настройки ===
            '    <div style="padding:12px 14px; background:#181825; border:1px solid #313244; border-radius:6px; margin-bottom:14px;">' +
            '      <div style="font-size:11px; color:#89b4fa; text-transform:uppercase; letter-spacing:0.5px; font-weight:bold; margin-bottom:10px;">Настройки конвертации</div>' +

            '      <div style="display:flex; flex-wrap:wrap; gap:12px 20px; align-items:center; font-size:12px;">' +

            '        <label style="display:inline-flex; align-items:center; gap:6px;">' +
            '          <span style="color:#a6adc8;">Модель камеры:</span>' +
            '          <select data-role="model" style="padding:5px 8px; background:#313244; border:1px solid #45475a; border-radius:4px; color:#cdd6f4; font-size:12px; min-width:220px;"></select>' +
            '        </label>' +

            '        <label style="display:inline-flex; align-items:center; gap:6px;">' +
            '          <span style="color:#a6adc8;">FOV:</span>' +
            '          <input type="number" data-role="fov" min="10" max="359" step="0.5" ' +
            '                 style="width:80px; padding:5px 8px; background:#313244; border:1px solid #45475a; border-radius:4px; color:#cdd6f4; font-size:12px; font-family:monospace;">' +
            '          <span style="color:#6c7086;">°</span>' +
            '        </label>' +

            '        <label style="display:inline-flex; align-items:center; gap:6px; cursor:pointer;">' +
            '          <input type="checkbox" data-role="flipY">' +
            '          <span style="color:#a6adc8;">Flip Y</span>' +
            '        </label>' +

            '        <label style="display:inline-flex; align-items:center; gap:6px;">' +
            '          <span style="color:#a6adc8;">Качество JPEG:</span>' +
            '          <input type="number" data-role="quality" min="1" max="100" step="1" ' +
            '                 style="width:70px; padding:5px 8px; background:#313244; border:1px solid #45475a; border-radius:4px; color:#cdd6f4; font-size:12px; font-family:monospace;">' +
            '        </label>' +

            '        <label style="display:inline-flex; align-items:center; gap:6px; cursor:pointer;">' +
            '          <input type="checkbox" data-role="checkFormat">' +
            '          <span style="color:#a6adc8;">Проверять формат (fisheye?)</span>' +
            '        </label>' +

            '      </div>' +

            '      <div style="font-size:11px; color:#6c7086; font-style:italic; margin-top:8px; line-height:1.4;">' +
            '        Выбор модели подставляет FOV и Flip Y. При ручном изменении FOV модель переключится в CUSTOM.' +
            '      </div>' +
            '    </div>' +

            // === Кнопки ===
            '    <div style="display:flex; gap:10px; justify-content:center; margin-bottom:14px;">' +
            '      <button data-role="convert" style="padding:10px 28px; background:#a6e3a1; color:#1e1e2e; border:none; border-radius:5px; cursor:pointer; font-weight:bold; font-size:13px;">▶ Конвертировать</button>' +
            '      <button data-role="stop" style="padding:10px 28px; background:#f38ba8; color:#1e1e2e; border:none; border-radius:5px; cursor:pointer; font-weight:bold; font-size:13px;" disabled>■ Остановить</button>' +
            '    </div>' +

            // === Прогресс ===
            '    <div data-role="progressWrap" style="margin-bottom:12px;">' +
            '      <div style="display:flex; justify-content:space-between; font-size:11px; color:#a6adc8; margin-bottom:4px;">' +
            '        <span data-role="progressLeft">Готов</span>' +
            '        <span data-role="progressPercent" style="color:#89b4fa; font-weight:bold;">0%</span>' +
            '      </div>' +
            '      <div style="height:10px; background:#313244; border-radius:5px; overflow:hidden;">' +
            '        <div data-role="progressFill" style="height:100%; width:0%; background:linear-gradient(90deg,#89b4fa,#a6e3a1); transition:width 0.25s ease;"></div>' +
            '      </div>' +
            '      <div data-role="progressCurrent" style="font-size:11px; color:#a6adc8; font-family:monospace; margin-top:4px; min-height:14px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;"></div>' +
            '    </div>' +

            // === Лог ===
            '    <div style="font-size:11px; color:#89b4fa; text-transform:uppercase; letter-spacing:0.5px; font-weight:bold; margin-bottom:4px;">Лог</div>' +
            '    <div data-role="log" style="height:200px; overflow-y:auto; background:#181825; border:1px solid #313244; border-radius:6px; padding:8px 10px; font-family:Consolas,\'Courier New\',monospace; font-size:11px; color:#cdd6f4; white-space:pre-wrap; word-break:break-all;"></div>' +

            '  </div>' +  // /тело
            '</div>';   // /main

        // ── Ссылки на элементы ──
        const $ = (sel) => win.bodyEl.querySelector('[data-role="' + sel + '"]');
        const els = {
            modeSingle:     win.bodyEl.querySelector('input[name="msMode"][value="single"]'),
            modeBatch:      win.bodyEl.querySelector('input[name="msMode"][value="batch"]'),
            pathsSingle:    $('paths-single'),
            pathsBatch:     $('paths-batch'),
            srcPath:        $('srcPath'),
            dstPath:        $('dstPath'),
            browseSrc:      $('browseSrc'),
            srcDir:         $('srcDir'),
            dstDir:         $('dstDir'),
            browseSrcDir:   $('browseSrcDir'),
            browseDstDir:   $('browseDstDir'),
            outputPrefix:   $('outputPrefix'),
            model:          $('model'),
            fov:            $('fov'),
            flipY:          $('flipY'),
            quality:        $('quality'),
            checkFormat:    $('checkFormat'),
            convertBtn:     $('convert'),
            stopBtn:        $('stop'),
            progressLeft:   $('progressLeft'),
            progressPercent:$('progressPercent'),
            progressFill:   $('progressFill'),
            progressCurrent:$('progressCurrent'),
            log:            $('log')
        };

        // ── Заполняем dropdown моделей ──
        const models = loadModels();
        els.model.innerHTML = '';
        for (const m of models) {
            const opt = document.createElement('option');
            opt.value = m.id;
            opt.textContent = m.displayName + ' (' + Math.round(m.defaultFov) + '°)';
            els.model.appendChild(opt);
        }

        // ── Применяем значения из настроек/props ──
        els.modeSingle.checked = (initialMode === 'single');
        els.modeBatch.checked  = (initialMode === 'batch');
        updateModeVisibility(initialMode);

        els.srcPath.value = initialSrcPath;
        els.dstPath.value = initialDstPath;
        els.srcDir.value  = initialSrcDir;
        els.dstDir.value  = initialDstDir;
        els.outputPrefix.value = settings.outputPrefix || '';

        // Модель
        let modelId = settings.model || 'MI_SPHERE';
        if (!models.some(m => m.id === modelId)) modelId = models[0].id;
        els.model.value = modelId;

        // FOV / flipY — если из настроек, применяем после выбора модели
        const m = findModel(modelId);
        let fov = typeof settings.fov === 'number' ? settings.fov : m.defaultFov;
        // Если сохранённый FOV расходится с моделью → переключаем в CUSTOM
        if (m.id !== 'CUSTOM' && Math.abs(fov - m.defaultFov) > 0.01) {
            const custom = models.find(x => x.id === 'CUSTOM');
            if (custom) {
                els.model.value = 'CUSTOM';
                modelId = 'CUSTOM';
            }
        }
        els.fov.value = String(fov);
        els.flipY.checked = !!settings.flipY;
        els.quality.value = String(settings.quality || FAR.MiSphere.DEFAULT_QUALITY);
        els.checkFormat.checked = settings.checkFormat !== false; // default true

        // ── Подсказки/кнопки сохранения ──
        // Проще: применяем при каждом изменении, но в localStorage
        // попадёт только при конвертации или закрытии окна.
        let settingsDirty = false;
        const markDirty = () => { settingsDirty = true; };

        // ── Управление видимостью single/batch ──
        function updateModeVisibility(mode) {
            els.pathsSingle.style.display = mode === 'single' ? 'flex' : 'none';
            els.pathsBatch.style.display  = mode === 'batch'  ? 'flex' : 'none';
        }

        els.modeSingle.addEventListener('change', () => {
            if (els.modeSingle.checked) { updateModeVisibility('single'); markDirty(); }
        });
        els.modeBatch.addEventListener('change', () => {
            if (els.modeBatch.checked) { updateModeVisibility('batch'); markDirty(); }
        });

        // ── Модель → FOV + FlipY ──
        let updatingFromModel = false;
        els.model.addEventListener('change', () => {
            if (updatingFromModel) return;
            const m = findModel(els.model.value);
            if (m && m.id !== 'CUSTOM') {
                updatingFromModel = true;
                try {
                    els.fov.value = String(m.defaultFov);
                    els.flipY.checked = !!m.flipY;
                } finally {
                    updatingFromModel = false;
                }
                markDirty();
            }
        });
        els.fov.addEventListener('input', () => {
            if (updatingFromModel) return;
            const m = findModel(els.model.value);
            if (m && m.id !== 'CUSTOM') {
                const cur = parseFloat(els.fov.value);
                if (!isNaN(cur) && Math.abs(cur - m.defaultFov) > 0.01) {
                    updatingFromModel = true;
                    try { els.model.value = 'CUSTOM'; }
                    finally { updatingFromModel = false; }
                }
            }
            markDirty();
        });
        els.flipY.addEventListener('change', markDirty);
        els.quality.addEventListener('input', markDirty);
        els.checkFormat.addEventListener('change', markDirty);

        // ── Кнопка «Выбрать файл» (single) ──
        els.browseSrc.addEventListener('click', async () => {
            if (typeof FAR.WM.openFileDialog !== 'function') {
                FAR.toast('Диалог выбора файла недоступен', 'warning');
                return;
            }
            try {
                const picked = await FAR.WM.openFileDialog({
                    title: 'Выберите fisheye-файл',
                    side: getActiveSide()
                });
                if (picked && picked.path) {
                    els.srcPath.value = '/' + FAR.normPath(picked.path);
                    els.dstPath.value = defaultPanoDstPath(picked.path);
                    markDirty();
                }
            } catch (e) {
                console.warn('[MiSphere] openFileDialog failed:', e);
            }
        });

        // ── Кнопки «Выбрать каталог» ──
        async function chooseFolder(targetInput) {
            if (typeof FAR.WM.pickFolder !== 'function') {
                FAR.toast('Выбор каталога недоступен', 'warning');
                return;
            }
            try {
                const dir = await FAR.WM.pickFolder(getActiveSide());
                if (dir) {
                    targetInput.value = '/' + FAR.normPath(dir);
                    markDirty();
                }
            } catch (e) {
                console.warn('[MiSphere] pickFolder failed:', e);
            }
        }
        els.browseSrcDir.addEventListener('click', () => chooseFolder(els.srcDir));
        els.browseDstDir.addEventListener('click', () => chooseFolder(els.dstDir));

        // ── Лог ──
        function appendLog(msg, color) {
            const line = document.createElement('div');
            if (color) line.style.color = color;
            line.textContent = ts() + ' ' + msg;
            els.log.appendChild(line);
            els.log.scrollTop = els.log.scrollHeight;
        }

        // ── Прогресс ──
        function updateProgress(percent, leftText, currentText) {
            percent = Math.max(0, Math.min(100, percent | 0));
            els.progressFill.style.width = percent + '%';
            els.progressPercent.textContent = percent + '%';
            if (leftText !== undefined && leftText !== null) {
                els.progressLeft.textContent = leftText;
            }
            if (currentText !== undefined) {
                els.progressCurrent.textContent = currentText || '';
            }
        }

        // ── Кнопки: активация/деактивация ──
        function setRunning(running) {
            els.convertBtn.disabled = running;
            els.stopBtn.disabled = !running;
            els.convertBtn.textContent = running ? '⏳ Идёт конвертация…' : '▶ Конвертировать';
        }

        // ── Сбор текущих настроек ──
        function collectSettings() {
            return {
                mode: els.modeSingle.checked ? 'single' : 'batch',
                model: els.model.value,
                fov: parseFloat(els.fov.value) || FAR.MiSphere.DEFAULT_FOV,
                flipY: els.flipY.checked,
                quality: parseInt(els.quality.value, 10) || FAR.MiSphere.DEFAULT_QUALITY,
                checkFormat: els.checkFormat.checked,
                srcDir: els.srcDir.value.trim(),
                dstDir: els.dstDir.value.trim(),
                outputPrefix: els.outputPrefix.value.trim(),
                lastDstPath: els.dstPath.value.trim()
            };
        }

        // ── Запуск конвертации ──
        els.convertBtn.addEventListener('click', async () => {
            const mode = els.modeSingle.checked ? 'single' : 'batch';
            const s = collectSettings();
            saveSettings(s);

            // Валидация
            if (mode === 'single') {
                const src = els.srcPath.value.trim();
                const dst = els.dstPath.value.trim();
                if (!src) { FAR.toast('Укажите файл источника', 'warning'); return; }
                if (!dst) { FAR.toast('Укажите путь результата', 'warning'); return; }
            } else {
                const sd = els.srcDir.value.trim();
                const dd = els.dstDir.value.trim();
                if (!sd) { FAR.toast('Укажите каталог источника', 'warning'); return; }
                if (!dd) { FAR.toast('Укажите каталог результата', 'warning'); return; }
            }

            // Собираем request
            const req = {
                token: getToken(),
                mode: mode,
                fov: s.fov,
                flipY: s.flipY,
                quality: s.quality,
                checkFormat: s.checkFormat
            };
            if (mode === 'single') {
                req.srcPath = els.srcPath.value.trim();
                req.dstPath = els.dstPath.value.trim();
            } else {
                req.srcDir = els.srcDir.value.trim();
                req.dstDir = els.dstDir.value.trim();
                req.outputPrefix = els.outputPrefix.value.trim();
            }

            // Логируем параметры
            appendLog('=== Запуск ===', '#89b4fa');
            appendLog('mode=' + mode + ', model=' + s.model + ', fov=' + s.fov +
                      '°, flipY=' + s.flipY + ', quality=' + s.quality +
                      ', checkFormat=' + s.checkFormat, '#6c7086');
            if (mode === 'single') {
                appendLog('src=' + req.srcPath, '#6c7086');
                appendLog('dst=' + req.dstPath, '#6c7086');
            } else {
                appendLog('srcDir=' + req.srcDir, '#6c7086');
                appendLog('dstDir=' + req.dstDir, '#6c7086');
                appendLog('prefix=' + req.outputPrefix, '#6c7086');
            }

            // Запуск: AndroidBridge (WebView) или HTTP API (удалённый браузер)
            const resp = await startMisphereTask(req);
            if (!resp || !resp.ok) {
                const err = (resp && resp.error) || 'Unknown error';
                appendLog('Ошибка запуска: ' + err, '#f38ba8');
                FAR.toast('Ошибка запуска: ' + err, 'error');
                return;
            }

            const taskId = resp.taskId;
            win.props._misphereTaskId = taskId;
            appendLog('Задача запущена: ' + taskId, '#a6e3a1');

            setRunning(true);
            updateProgress(0, 'Запуск…', '');

            // Поллинг
            if (win.props._mispherePollTimer) clearInterval(win.props._mispherePollTimer);
            let lastPercent = 0;
            let lastCurrent = '';
            let lastStatus = 'queued';

            let pollBusy = false;
            const poll = async () => {
                if (pollBusy) return;
                if (win.props._misphereTaskId !== taskId) {
                    if (win.props._mispherePollTimer) clearInterval(win.props._mispherePollTimer);
                    return;
                }
                pollBusy = true;
                try {
                    let st;
                    try {
                        st = await fetchMisphereStatus(taskId);
                    } catch (e) {
                        console.error('[MiSphere] misphereStatus exception:', e);
                        return;
                    }
                    if (win.props._misphereTaskId !== taskId) return;
                    if (!st || !st.ok) {
                        // Задача пропала (например, сервер перезапущен)
                        clearInterval(win.props._mispherePollTimer);
                        win.props._mispherePollTimer = null;
                        appendLog('Задача потеряна: ' + ((st && st.error) || 'unknown'), '#f38ba8');
                        setRunning(false);
                        return;
                    }

                    // Прогресс
                    if (typeof st.percent === 'number' && st.percent !== lastPercent) {
                        lastPercent = st.percent;
                        updateProgress(lastPercent, 'Конвертация…', st.currentFile || '');
                    } else if (st.currentFile && st.currentFile !== lastCurrent) {
                        lastCurrent = st.currentFile;
                        els.progressCurrent.textContent = st.currentFile;
                    }

                    // Логируем смену статуса
                    if (st.status && st.status !== lastStatus) {
                        lastStatus = st.status;
                        appendLog('Статус: ' + st.status, '#89b4fa');
                    }

                    // Завершение
                    if (st.status === 'done' || st.status === 'error' || st.status === 'canceled') {
                        clearInterval(win.props._mispherePollTimer);
                        win.props._mispherePollTimer = null;
                        win.props._misphereTaskId = null;

                        const ok = st.filesOk || 0;
                        const skipped = st.filesSkipped || 0;
                        const errors = st.filesErrors || 0;
                        const total = st.filesTotal || 0;

                        if (st.status === 'done') {
                            updateProgress(100, 'Готово', '');
                            appendLog('=== Завершено ===', '#a6e3a1');
                            appendLog('OK: ' + ok + ', пропущено: ' + skipped + ', ошибок: ' + errors +
                                      ' (всего ' + total + ')', '#a6e3a1');
                            FAR.toast('Конвертация завершена: ' + ok + ' файлов', 'success');
                        } else if (st.status === 'canceled') {
                            updateProgress(lastPercent, 'Отменено', '');
                            appendLog('=== Отменено ===', '#f9e2af');
                            appendLog('OK: ' + ok + ', пропущено: ' + skipped + ', ошибок: ' + errors, '#f9e2af');
                            FAR.toast('Конвертация отменена', 'info');
                        } else {
                            updateProgress(lastPercent, 'Ошибка', '');
                            appendLog('=== Ошибка: ' + (st.error || 'unknown') + ' ===', '#f38ba8');
                            FAR.toast('Ошибка: ' + (st.error || 'unknown'), 'error');
                        }

                        setRunning(false);

                        // Обновляем панель, чтобы новые файлы появились
                        try {
                            if (typeof FAR.reloadPanel === 'function') {
                                FAR.reloadPanel(getActiveSide());
                            }
                        } catch (e) { /* ignore */ }
                    }
                } finally {
                    pollBusy = false;
                }
            };

            poll(); // первый опрос сразу
            win.props._mispherePollTimer = setInterval(poll, FAR.MiSphere.POLL_INTERVAL_MS);
        });

        // ── Остановка ──
        els.stopBtn.addEventListener('click', async () => {
            const taskId = win.props._misphereTaskId;
            if (!taskId) return;
            try {
                const resp = await cancelMisphereTask(taskId, getToken());
                if (resp && resp.ok) {
                    appendLog('⛔ Отмена запрошена', '#f9e2af');
                    els.stopBtn.disabled = true;
                } else {
                    appendLog('Не удалось отменить: ' + ((resp && resp.error) || 'unknown'), '#f38ba8');
                }
            } catch (e) {
                appendLog('Ошибка отмены: ' + e.message, '#f38ba8');
            }
        });

        // ── Сохранение при закрытии окна ──
        // Если пользователь закрыл окно — сохраняем настройки
        const prevOnClose = win.onClose;
        win.onClose = function (w) {
            try { saveSettings(collectSettings()); } catch (e) {}
            FAR.WM._cleanupMisphere(win);
            if (typeof prevOnClose === 'function') {
                try { prevOnClose(w); } catch (e) {}
            }
        };

        // Фокус на первое поле
        setTimeout(() => {
            try {
                if (els.modeSingle.checked) els.srcPath.focus();
                else els.srcDir.focus();
            } catch (e) {}
        }, 100);
    };

    // ──────────────────────────────────────────────────────────
    //  Регистрация WM-приложения
    // ──────────────────────────────────────────────────────────

    FAR.WM.registerApp({
        id: 'misphere',
        title: 'MiSphere 360 Converter',
        icon: '📷',
        keywords: 'misphere 360 fisheye equirectangular panorama панорама склейка',
        singleton: true,
        width: 980,
        height: 760,

        open: async function (win, props) {
            await FAR.WM._mountMisphere(win, props || {});
        },

        onClose: function (win) {
            FAR.WM._cleanupMisphere(win);
        },

        onReopen: function (win, newProps) {
            FAR.WM._onMisphereReopen(win, newProps || {});
        }
    });

    // Категория для меню Пуск
    if (FAR.WM && FAR.WM.APP_CATEGORY_MAP) {
        FAR.WM.APP_CATEGORY_MAP['misphere'] = 'files';
    }

    FAR.MiSphere._registered = true;
    console.log('[MiSphere] module registered');

})();
