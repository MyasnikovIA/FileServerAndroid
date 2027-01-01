// ============================================================
// 47-wm-viewers.js — Универсальные просмотрщики для WM-режима.
// ============================================================
//
// АВТО-ДЕТЕКТ FISHEYE (2024):
//   При открытии изображения (.jpg/.jpeg/.png) в viewer
//   вызывается AndroidBridge.misphereQuickCheck(virtualPath) —
//   быстрая проверка по заголовку (без декодирования пикселей).
//   Если W/H ∈ [1.8..2.2] (typical dual-fisheye) — автоматически
//   открывается вторым окном MiSphere Converter (WM-приложение
//   'misphere'), с этим файлом в srcPath.
//
//   Guard: если MiSphere уже показывает этот файл — onReopen
//   не вызывается (избегаем мигания/перерисовки).
//
//   В браузере (не Android) — AndroidBridge отсутствует, проверка
//   не выполняется, viewer работает как обычно.
// ============================================================

FAR.WM._trackBlobUrl = function (win, url) {
    if (!win || !win.props || !url) return;
    if (!Array.isArray(win.props._blobUrls)) win.props._blobUrls = [];
    win.props._blobUrls.push(url);
};

FAR.WM._finalizeViewer = function (win) {
    if (!win || !win.props) return;

    if (typeof FAR.VirtualGamepad !== 'undefined') {
        if (win.bodyEl) {
            const rootNodes = win.bodyEl.querySelectorAll('[data-role="root"]');
            rootNodes.forEach(node => FAR.VirtualGamepad.unmount(node));
            FAR.VirtualGamepad.unmount(win.bodyEl);
        }
    }

    if (win.props._jsdosInstance) {
        try { win.props._jsdosInstance.stop(); } catch (e) { }
        win.props._jsdosInstance = null;
    }

    if (win.props._nesBrowser) {
        try { win.props._nesBrowser.destroy(); } catch (e) { }
        win.props._nesBrowser = null;
    }

    if (win.props._emulatorInstance) {
        const emu = win.props._emulatorInstance;
        try {
            if (emu.Module && emu.Module.AL && emu.Module.AL.currentCtx &&
                emu.Module.AL.currentCtx.audioCtx) {
                try { emu.Module.AL.currentCtx.audioCtx.close(); } catch (e) {}
            }
            if (emu.gameManager && typeof emu.gameManager.toggleMainLoop === 'function') {
                try { emu.gameManager.toggleMainLoop(0); } catch (e) {}
            }
            if (emu.Module && typeof emu.Module.pauseMainLoop === 'function') {
                try { emu.Module.pauseMainLoop(); } catch (e) {}
            }
            if (typeof emu.pause === 'function') { try { emu.pause(true); } catch (e) {} }
            if (typeof emu.destroy === 'function') { try { emu.destroy(); } catch (e) {} }
            if (emu.Module && typeof emu.Module.abort === 'function') {
                try { emu.Module.abort(); } catch (e) {}
            }
        } catch (e) { }

        if (window.EJS_emulator === emu) {
            window.EJS_emulator = null;
        }
        win.props._emulatorInstance = null;
    }

    if (win.props._pannellumViewer) {
        try { win.props._pannellumViewer.destroy(); } catch (e) { }
        win.props._pannellumViewer = null;
    }

    if (win.props._browserApi) {
        try { win.props._browserApi.destroy(); } catch (e) { }
        win.props._browserApi = null;
    }

    if (Array.isArray(win.props._blobUrls)) {
        for (const u of win.props._blobUrls) {
            try { URL.revokeObjectURL(u); } catch (e) { }
        }
        win.props._blobUrls = [];
    }
};

// ══════════════════════════════════════════════════════════════
//  АВТО-ДЕТЕКТ FISHEYE
// ══════════════════════════════════════════════════════════════

/**
 * Проверяет, является ли изображение dual-fisheye (2:1), и если да —
 * открывает MiSphere Converter вторым окном поверх viewer.
 *
 * Проверка выполняется через AndroidBridge.misphereQuickCheck (WebView)
 * или HTTP /api/misphere/quick-check (удалённый браузер). Сервер читает
 * только заголовок JPEG/PNG через BitmapFactory.inJustDecodeBounds.
 *
 * Если не Android, нет bridge, не jpg/png — молча выходит.
 *
 * @param {Object} win  — viewer-окно
 * @param {Object} item — fileIndex-элемент
 * @param {string} side — 'left' | 'right'
 * @param {string} ext  — расширение в нижнем регистре
 */
FAR.WM._maybeAutoOpenMisphere = async function (win, item, side, ext) {
    // Только распространённые форматы (fisheye = jpg/png).
    if (ext !== 'jpg' && ext !== 'jpeg' && ext !== 'png') return;
    if (!item || !item.path) return;

    // MiSphere-приложение должно быть зарегистрировано (67-misphere.js).
    if (typeof FAR.WM.getApp !== 'function' || !FAR.WM.getApp('misphere')) return;

    try {
        const vpath = '/' + FAR.normPath(item.path);
        let data;
        if (window.AndroidBridge
                && typeof window.AndroidBridge.misphereQuickCheck === 'function') {
            const raw = window.AndroidBridge.misphereQuickCheck(vpath);
            data = (typeof raw === 'string') ? JSON.parse(raw) : raw;
        } else {
            const headers = {};
            try {
                let token = FAR.authToken || '';
                if (!token && FAR.side) {
                    const ctx = FAR.side[FAR.activePanel || 'left'];
                    if (ctx && ctx.db && ctx.db.token) token = ctx.db.token;
                }
                if (token) headers['Authorization'] = 'Bearer ' + token;
            } catch (e) { /* ignore */ }
            const r = await fetch('/api/misphere/quick-check?path=' +
                encodeURIComponent(vpath), { credentials: 'include', headers: headers });
            if (!r.ok) return;
            data = await r.json();
        }

        if (!data || !data.available || !data.likelyFisheye) return;
        if (!FAR.WM.getWindow(win.id) || !document.body.contains(win.el)) return;

        // Guard: MiSphere уже показывает этот файл? Тогда не дёргаем onReopen.
        if (FAR.WM.state && Array.isArray(FAR.WM.state.windows)) {
            const itemPathNorm = FAR.normPath(item.path);
            for (const w of FAR.WM.state.windows) {
                if (w.appId === 'misphere' && w.props && w.props.file
                        && FAR.normPath(w.props.file.path) === itemPathNorm) {
                    return;
                }
            }
        }

        const w  = Math.round(data.width  || 0);
        const h  = Math.round(data.height || 0);
        const ratio = (typeof data.ratio === 'number') ? data.ratio : 0;

        // Открываем MiSphere вторым окном. Singleton → onReopen,
        // если уже открыт с другим файлом.
        FAR.WM.openApp('misphere', { props: { file: item, side: side } });

        FAR.toast(
            '📷 Fisheye ' + w + '×' + h +
            (ratio > 0 ? ' (ratio ' + ratio.toFixed(2) + ')' : '') +
            ' — открыт MiSphere Converter',
            'info'
        );
    } catch (e) {
        console.warn('[MiSphere] auto-open failed:', e);
    }
};

// ══════════════════════════════════════════════════════════════
//  Кнопки ◀ / ▶ (навигация по тому же расширению + сохранение геометрии)
// ══════════════════════════════════════════════════════════════

FAR.WM._installViewerNavButtons = function (win, item, side) {
    if (!win || !win.el) return;
    const titlebar = win.el.querySelector('.wm-titlebar');
    if (!titlebar) return;
    const actions = titlebar.querySelector('.wm-title-actions');
    if (!actions) return;

    actions.querySelectorAll('.wm-nav-btn').forEach(function (b) { b.remove(); });

    const sideCtx = FAR.side[side || FAR.activePanel];
    if (!sideCtx || !Array.isArray(sideCtx.files) || !item) return;

    const files = sideCtx.files;
    const curIdx = files.findIndex(function (f) {
        return f && f._id === item._id;
    });
    if (curIdx < 0) return;

    // ── Расширение файла (case-insensitive, точное совпадение) ──
    function getExt(name) {
        const n = String(name || '');
        const dot = n.lastIndexOf('.');
        if (dot <= 0) return '';
        if (dot === n.length - 1) return '';
        return n.substring(dot + 1).toLowerCase();
    }

    const currentExt = getExt(item.name);

    const findFileIdx = function (fromIdx, dir) {
        let i = fromIdx + dir;
        while (i >= 0 && i < files.length) {
            const it = files[i];
            if (it && !it.isFolder) {
                if (getExt(it.name) === currentExt) return i;
            }
            i += dir;
        }
        return -1;
    };

    const prevIdx = findFileIdx(curIdx, -1);
    const nextIdx = findFileIdx(curIdx, +1);

    // ── Запоминание/восстановление геометрии окна ──
    function saveWinGeometry() {
        const el = win.el;
        return {
            className: el.className,
            left:      el.style.left      || '',
            top:       el.style.top       || '',
            width:     el.style.width     || '',
            height:    el.style.height    || '',
            right:     el.style.right     || '',
            bottom:    el.style.bottom    || '',
            transform: el.style.transform || '',
            x: win.x, y: win.y, w: win.w, h: win.h,
            maximized: !!win.maximized,
            minimized: !!win.minimized,
            snap:      win.snap || null,
            zIndex:    el.style.zIndex || ''
        };
    }

    function restoreWinGeometry(g) {
        if (!g || !win || !win.el) return;
        const el = win.el;

        el.className = g.className;

        el.style.left      = g.left;
        el.style.top       = g.top;
        el.style.width     = g.width;
        el.style.height    = g.height;
        el.style.right     = g.right;
        el.style.bottom    = g.bottom;
        el.style.transform = g.transform;
        if (g.zIndex) el.style.zIndex = g.zIndex;

        win.x = g.x; win.y = g.y; win.w = g.w; win.h = g.h;
        win.maximized = g.maximized;
        win.minimized = g.minimized;
        win.snap = g.snap;
    }

    const createNavBtn = function (label, targetIdx, title) {
        const btn = document.createElement('button');
        btn.className = 'wm-title-btn wm-nav-btn';
        btn.textContent = label;
        btn.title = title;
        btn.addEventListener('click', async function (e) {
            e.stopPropagation();
            const f = files[targetIdx];
            if (!f) return;

            if (win.minimized && typeof FAR.WM.restoreWindow === 'function') {
                try { FAR.WM.restoreWindow(win.id); } catch (err) {}
            }

            FAR._viewerSide  = side;
            FAR._viewerIndex = targetIdx;

            const geom = saveWinGeometry();

            try {
                if (typeof FAR.WM._reopenAppInWindow === 'function') {
                    await FAR.WM._reopenAppInWindow(win, { file: f, side: side });
                } else {
                    try {
                        const oldDef = (FAR.WM.getApp && win.appId) ? FAR.WM.getApp(win.appId) : null;
                        if (oldDef && typeof oldDef.onClose === 'function') {
                            try { oldDef.onClose(win); } catch (err) {}
                        }
                    } catch (err) {}

                    let targetAppId = win.appId;
                    if (typeof FAR.WM._detectAppForItem === 'function') {
                        try {
                            const det = await FAR.WM._detectAppForItem(f, side);
                            if (det) targetAppId = det;
                        } catch (err) {}
                    }
                    const newDef = (FAR.WM.getApp && targetAppId) ? FAR.WM.getApp(targetAppId) : null;
                    if (newDef && typeof newDef.open === 'function') {
                        win.bodyEl.innerHTML = '';
                        win.appId = targetAppId;
                        win.props = Object.assign({}, newDef.defaultProps || {}, { file: f, side: side });
                        if (win.props && win.props.file) {
                            const titleText = win.el.querySelector('.wm-title-text');
                            if (titleText) titleText.textContent = (newDef.icon || '📄') + ' ' + f.name;
                        }
                        await newDef.open(win, win.props);
                    } else {
                        FAR.WM.closeWindow(win.id, true);
                        await FAR.openFile(f, side, targetIdx);
                    }
                }

                restoreWinGeometry(geom);

                if (typeof FAR.WM.focusWindow === 'function' && FAR.WM.getWindow(win.id)) {
                    try { FAR.WM.focusWindow(win.id); } catch (err) {}
                }

                if (typeof FAR._selectFileInPanel === 'function') {
                    FAR._selectFileInPanel(f, side);
                }

                if (typeof FAR.WM._saveWindowStateDebounced === 'function') {
                    try { FAR.WM._saveWindowStateDebounced(); } catch (err) {}
                }
            } catch (err) {
                console.error('[WM nav] openFile failed:', err);
                restoreWinGeometry(geom);
            }
        });
        return btn;
    };

    const firstAction = actions.firstChild;
    if (prevIdx >= 0) {
        actions.insertBefore(
            createNavBtn('◀', prevIdx, 'Предыдущий файл (то же расширение)'),
            firstAction
        );
    }
    if (nextIdx >= 0) {
        actions.insertBefore(
            createNavBtn('▶', nextIdx, 'Следующий файл (то же расширение)'),
            firstAction
        );
    }
};

// ══════════════════════════════════════════════════════════════
//  Универсальный просмотрщик файлов
// ══════════════════════════════════════════════════════════════

FAR.WM._mountFileViewer = async function (win, props) {
    const item = props.file;
    const side = props.side || FAR.activePanel;

    if (!item) {
        FAR.WM._mountFilePickerPrompt(win, 'Выберите файл для просмотра');
        return;
    }

    const sideCtx = FAR.side[side];
    if (!sideCtx || !sideCtx.db) {
        FAR.WM._mountNotice(win, '⚠️', 'Панель не подключена к БД.');
        return;
    }

    win.el.querySelector('.wm-title-text').textContent = '📄 ' + item.name;

    win.bodyEl.innerHTML =
        '<div style="height:100%;display:flex;flex-direction:column;background:#1e1e2e;min-height:0;">' +
        '  <div data-role="loading" style="flex:1;display:flex;align-items:center;justify-content:center;color:#a6adc8;font-size:13px;">Загрузка…</div>' +
        '  <div data-role="content" style="flex:1;display:none;overflow:auto;"></div>' +
        '</div>';

    const loadingEl = win.bodyEl.querySelector('[data-role="loading"]');
    const contentEl = win.bodyEl.querySelector('[data-role="content"]');

    try {
        const res = await FAR.readFileBodyFromSide(side, item);
        const data = res.data;
        const contentType = res.contentType || item.contentType || 'application/octet-stream';

        loadingEl.style.display = 'none';
        contentEl.style.display = 'block';

        const ext = (item.name.split('.').pop() || '').toLowerCase();
        const imgExts = ['jpg','jpeg','png','gif','webp','svg','bmp','ico'];
        const txtExts = ['txt','md','json','xml','csv','log','html','css','js','py','java','c','cpp','h','ini','cfg','yaml','yml'];

        if (imgExts.indexOf(ext) !== -1) {
            const blob = new Blob([data], {
                type: contentType.indexOf('image/') === 0
                    ? contentType
                    : 'image/' + (ext === 'jpg' ? 'jpeg' : ext)
            });
            const url = URL.createObjectURL(blob);
            FAR.WM._trackBlobUrl(win, url);
            contentEl.innerHTML =
                '<div style="width:100%;height:100%;display:flex;align-items:center;justify-content:center;background:#0b0b12;padding:10px;box-sizing:border-box;">' +
                '  <img src="' + url + '" alt="" style="max-width:100%;max-height:100%;object-fit:contain;display:block;">' +
                '</div>';

            // ── NEW: авто-открытие MiSphere при fisheye ──
            FAR.WM._maybeAutoOpenMisphere(win, item, side, ext);
        } else if (txtExts.indexOf(ext) !== -1 || !item.binary) {
            let text;
            try {
                text = new TextDecoder('utf-8', { fatal: true }).decode(data);
            } catch (e) {
                text = FAR.hexPreview(data);
            }
            contentEl.innerHTML =
                '<pre style="margin:0;padding:14px;font-family:Consolas,\'Courier New\',monospace;' +
                'font-size:12px;line-height:1.45;white-space:pre-wrap;word-break:break-all;color:#cdd6f4;">' +
                FAR.escapeHtml(text) + '</pre>';
        } else {
            contentEl.innerHTML =
                '<div style="padding:14px;color:#f9e2af;font-size:12px;">' +
                'Бинарный файл (' + FAR.formatSize(data.length) + ')</div>' +
                '<pre style="margin:0;padding:14px;font-family:monospace;font-size:11px;color:#a6adc8;white-space:pre-wrap;">' +
                FAR.hexPreview(data) + '</pre>';
        }

        FAR.WM._installViewerNavButtons(win, item, side);

    } catch (e) {
        console.error('[WM file viewer]', e);
        loadingEl.innerHTML = '<div style="padding:20px;color:#f38ba8;">Ошибка: ' + FAR.escapeHtml(e.message) + '</div>';
    }
};

FAR.WM._panoNavigateHotspot = async function (win, hs, side) {
    if (!hs) return;
    if (win._panoNavigating) return;
    win._panoNavigating = true;

    try {
        const currentItem = win.props && win.props.file;
        const resolved = await FAR._panoResolveHotspot(hs, {
            side: side,
            basePath: currentItem && !currentItem._externalUrl
                ? FAR._panoDirOf(currentItem.path || '') : '',
            baseUrl: currentItem && currentItem._externalUrl
                ? currentItem._externalUrl : ''
        });
        const targetItem = resolved
            ? (resolved.kind === 'db'
                ? resolved.item
                : FAR._panoMakeExternalItem(resolved.url))
            : null;

        if (!targetItem) {
            FAR.toast('Целевая панорама не найдена', 'warning');
            return;
        }

        if (Array.isArray(win.props._blobUrls)) {
            for (const u of win.props._blobUrls) {
                try { URL.revokeObjectURL(u); } catch (e) {}
            }
            win.props._blobUrls = [];
        }
        if (win.props._pannellumViewer) {
            try { win.props._pannellumViewer.destroy(); } catch (e) {}
            win.props._pannellumViewer = null;
        }

        win.props.file = targetItem;
        win.props._initialPitch = Number(hs.point_pitch) || 0;
        win.props._initialYaw   = Number(hs.point_yaw)   || 0;
        win.props._initialHfov  = 100;
        win.props._hotspotsOverride = null;

        await FAR.WM._mountPanoramaViewer(win, win.props);

    } catch (e) {
        FAR.toast('Ошибка перехода: ' + e.message, 'error');
    } finally {
        win._panoNavigating = false;
    }
};

FAR.WM._mountPanoramaViewer = async function (win, props) {
    const item = props.file;
    const side = props.side || FAR.activePanel;
    const externalUrl = (item && item._externalUrl) || '';
    const itemBasePath = externalUrl ? '' : FAR._panoDirOf((item && item.path) || '');

    if (!item) {
        FAR.WM._mountFilePickerPrompt(win, 'Выберите панораму (jpg/png/webp)');
        return;
    }

    win.el.querySelector('.wm-title-text').textContent = '🌐 ' + item.name;

    win.bodyEl.innerHTML =
        '<div style="height:100%;position:relative;background:#000;min-height:0;">' +
        '  <div data-role="canvas" style="width:100%;height:100%;"></div>' +
        '  <div data-role="loading" style="position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;color:#a6adc8;background:rgba(0,0,0,0.9);z-index:10;">' +
        '    <div style="width:50px;height:50px;border:4px solid #313244;border-top-color:#89b4fa;border-radius:50%;animation:spin 1s linear infinite;"></div>' +
        '    <div>Загрузка панорамы…</div>' +
        '  </div>' +
        '</div>';

    const canvasEl  = win.bodyEl.querySelector('[data-role="canvas"]');
    const loadingEl = win.bodyEl.querySelector('[data-role="loading"]');

    const uniqueId = 'wm-pano-' + win.id + '-' + Date.now();
    canvasEl.id = uniqueId;

    if (win.props._pannellumViewer) {
        try { win.props._pannellumViewer.destroy(); } catch (e) {}
        win.props._pannellumViewer = null;
    }

    try {
        if (typeof FAR._ensureItemName === 'function') FAR._ensureItemName(item);

        let url;
        if (externalUrl) {
            url = externalUrl;
        } else {
            const res = await FAR.readFileBodyFromSide(side, item);
            const blob = new Blob([res.data], { type: res.contentType || 'image/jpeg' });
            url = URL.createObjectURL(blob);
            FAR.WM._trackBlobUrl(win, url);
        }

        let hotspots = [];
        if (Array.isArray(props._hotspotsOverride)) {
            hotspots = props._hotspotsOverride.map(function (hs) {
                let type = hs.type;
                if (typeof type !== 'string' || !type) type = 'scene';
                return {
                    pitch: Number(hs.pitch) || 0,
                    yaw: Number(hs.yaw) || 0,
                    type: type,
                    text: hs.text || hs.name || 'Переход',
                    source: hs.source || 'url',
                    dbPath: hs.dbPath || '',
                    panorama_url: hs.panorama_url || '',
                    point_pitch: Number(hs.targetPitch) || 0,
                    point_yaw: Number(hs.targetYaw) || 0,
                    _basePath: itemBasePath,
                    _baseUrl: externalUrl ? FAR._panoDirUrl(externalUrl) : '',
                    id: hs.id
                };
            }).filter(function (hs) {
                if (hs.type === 'scene' &&
                    (!hs.panorama_url || !String(hs.panorama_url).trim()) &&
                    !(hs.source === 'db' && hs.dbPath)) {
                    return false;
                }
                return true;
            });
        } else {
            try {
                const jsonData = await FAR._findPanoramaJson(item, side);
                hotspots = externalUrl
                    ? FAR._jsonToPannellumHotspots(jsonData, '', url, FAR._panoDirUrl(externalUrl))
                    : FAR._jsonToPannellumHotspots(jsonData, itemBasePath, url);
            } catch (e) {
                console.warn('[WM pano] hotspots:', e);
            }
        }

        const oldSide = FAR._panoCurrentSide;
        FAR._panoCurrentSide = side;

        if (typeof window.pannellum === 'undefined') {
            throw new Error('Pannellum не загружен');
        }

        const viewer = window.pannellum.viewer(uniqueId, {
            type: 'equirectangular',
            panorama: url,
            autoLoad: true,
            autoRotate: false,
            showControls: true,
            showFullscreenCtrl: true,
            showZoomCtrl: true,
            mouseZoom: true,
            keyboardZoom: true,
            doubleClickZoom: false,
            compass: false,
            hfov:  Number(props._initialHfov)  || 100,
            pitch: Number(props._initialPitch) || 0,
            yaw:   Number(props._initialYaw)   || 0,
            hotSpots: hotspots
        });

        win.props._pannellumViewer = viewer;
        FAR._panoCurrentSide = oldSide;

        viewer.on('load', function () {
            loadingEl.style.display = 'none';
            setTimeout(function () {
                const divs = canvasEl.querySelectorAll('.pnlm-hotspot-base');
                const divsArr = Array.from(divs);

                let hotspotsCfg = [];
                try {
                    const cfg = viewer.getConfig && viewer.getConfig();
                    if (cfg && Array.isArray(cfg.hotSpots)) hotspotsCfg = cfg.hotSpots;
                } catch (e) { }

                divsArr.forEach(function (div, idx) {
                    if (div._farWmIntercepted) return;
                    div._farWmIntercepted = true;

                    let matchedHs = null;
                    for (let i = 0; i < hotspotsCfg.length; i++) {
                        if (hotspotsCfg[i].div === div) {
                            matchedHs = hotspotsCfg[i];
                            break;
                        }
                    }
                    if (!matchedHs && idx < hotspotsCfg.length) {
                        matchedHs = hotspotsCfg[idx];
                    }
                    if (!matchedHs) return;

                    div.addEventListener('click', function (e) {
                        e.stopImmediatePropagation();
                        e.preventDefault();
                        FAR.WM._panoNavigateHotspot(win, matchedHs, side);
                    }, true);
                });

                if (!externalUrl && typeof FAR.WM._attachPanoEditorDblClick === 'function') {
                    FAR.WM._attachPanoEditorDblClick(win, uniqueId, item, side);
                }
            }, 50);
        });

        viewer.on('error', function (msg) {
            console.warn('[WM pano] error:', msg);
            loadingEl.style.display = 'none';
            FAR.toast('Ошибка панорамы: ' + msg, 'error');
        });

        FAR.WM._installViewerNavButtons(win, item, side);

    } catch (e) {
        console.error('[WM pano]', e);
        loadingEl.innerHTML =
            '<div style="padding:20px;color:#f38ba8;text-align:center;">' +
            '  Ошибка: ' + FAR.escapeHtml(e.message) + '</div>';
    }
};

FAR.WM._mountPdfViewer = async function (win, props) {
    const item = props.file;
    const side = props.side || FAR.activePanel;

    if (!item) {
        FAR.WM._mountFilePickerPrompt(win, 'Выберите PDF-файл');
        return;
    }

    win.el.querySelector('.wm-title-text').textContent = '📄 ' + item.name;

    win.bodyEl.innerHTML =
        '<div style="height:100%;display:flex;flex-direction:column;background:#181825;min-height:0;">' +
        '  <div data-role="loading" style="flex:1;display:flex;align-items:center;justify-content:center;color:#a6adc8;font-size:13px;">Загрузка PDF…</div>' +
        '  <div data-role="root" style="flex:1;min-height:0;display:none;"></div>' +
        '</div>';

    const loadingEl = win.bodyEl.querySelector('[data-role="loading"]');
    const rootEl    = win.bodyEl.querySelector('[data-role="root"]');
    const uniqueId  = 'wm-pdf-' + win.id + '-' + Date.now();
    rootEl.id = uniqueId;

    try {
        if (typeof PDFObject === 'undefined' || typeof PDFObject.embed !== 'function') {
            throw new Error('PDFObject не загружен (lib/PDFObject/pdfobject.min.js)');
        }

        const res = await FAR.readFileBodyFromSide(side, item);
        const blob = new Blob([res.data], { type: res.contentType || 'application/pdf' });
        const url = URL.createObjectURL(blob);
        FAR.WM._trackBlobUrl(win, url);

        loadingEl.style.display = 'none';
        rootEl.style.display = 'block';

        if (PDFObject.supportsPDFs) {
            PDFObject.embed(url, '#' + uniqueId, {
                title: item.name || 'PDF'
            });
        } else {
            rootEl.innerHTML =
                '<div style="padding:30px;text-align:center;color:#a6adc8;">' +
                '  <div style="font-size:60px;margin-bottom:16px;">📄</div>' +
                '  <div>Браузер не может встроить PDF inline.<br>' +
                '  Скачайте файл и откройте во внешней программе.</div>' +
                '</div>';
        }

        FAR.WM._installViewerNavButtons(win, item, side);

    } catch (e) {
        console.error('[WM pdf]', e);
        loadingEl.innerHTML =
            '<div style="padding:20px;color:#f38ba8;text-align:center;">' +
            '  Ошибка: ' + FAR.escapeHtml(e.message) + '</div>';
    }
};

FAR.WM._mountVideoViewer = async function (win, props) {
    const item = props.file;
    const side = props.side || FAR.activePanel;

    if (!item) {
        FAR.WM._mountFilePickerPrompt(win, 'Выберите видеофайл');
        return;
    }

    win.el.querySelector('.wm-title-text').textContent = '🎬 ' + item.name;

    win.bodyEl.innerHTML =
        '<div style="height:100%;display:flex;flex-direction:column;background:#000;min-height:0;">' +
        '  <div style="flex:1;min-height:0;display:flex;align-items:center;justify-content:center;">' +
        '    <video data-role="video" controls playsinline ' +
        '           style="max-width:100%;max-height:100%;width:100%;height:100%;object-fit:contain;background:#000;"></video>' +
        '  </div>' +
        '  <div data-role="info" style="padding:6px 12px;background:#181825;color:#a6adc8;font-size:11px;font-family:monospace;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;"></div>' +
        '</div>';

    const video  = win.bodyEl.querySelector('[data-role="video"]');
    const infoEl = win.bodyEl.querySelector('[data-role="info"]');

    const directUrl = FAR.buildDirectFileUrl(item, side);

    if (directUrl) {
        video.src = directUrl;
        if (item.size) {
            infoEl.textContent = FAR.formatSize(item.size) + ' • ' + (item.contentType || 'video/*');
        }

        video.addEventListener('error', async function onErr() {
            video.removeEventListener('error', onErr);
            try {
                infoEl.textContent = 'Прямой URL не сработал, загрузка целиком…';
                const res = await FAR.readFileBodyFromSide(side, item);
                const blob = new Blob([res.data], { type: res.contentType || 'video/mp4' });
                const url = URL.createObjectURL(blob);
                FAR.WM._trackBlobUrl(win, url);
                video.src = url;
                infoEl.textContent = FAR.formatSize(res.data.length) + ' (blob)';
            } catch (e) {
                infoEl.textContent = 'Ошибка: ' + e.message;
                infoEl.style.color = '#f38ba8';
            }
        });
    } else {
        try {
            const res = await FAR.readFileBodyFromSide(side, item);
            const blob = new Blob([res.data], { type: res.contentType || 'video/mp4' });
            const url = URL.createObjectURL(blob);
            FAR.WM._trackBlobUrl(win, url);
            video.src = url;
            infoEl.textContent = FAR.formatSize(res.data.length);
        } catch (e) {
            infoEl.textContent = 'Ошибка: ' + e.message;
            infoEl.style.color = '#f38ba8';
        }
    }

    FAR.WM._installViewerNavButtons(win, item, side);
};

FAR.WM._mountBrowserViewer = async function (win, props) {
    win.el.querySelector('.wm-title-text').textContent = props.title || '🌐 Браузер';

    win.bodyEl.innerHTML = '';
    win.bodyEl.style.display = 'flex';
    win.bodyEl.style.flexDirection = 'column';
    win.bodyEl.style.minHeight = '0';

    if (win.props._browserApi) {
        try { win.props._browserApi.destroy(); } catch (e) {}
        win.props._browserApi = null;
    }

    if (typeof FAR._createBrowser !== 'function') {
        FAR.WM._mountNotice(win, '🌐', 'Модуль браузера не загружен (38-browser-viewer.js).');
        return;
    }

    const api = FAR._createBrowser(win.bodyEl, {
        url: props.url || '',
        homeUrl: props.homeUrl || props.url || '',
        trusted: !!props.trusted,
        onChangeTitle: function (title) {
            const titleEl = win.el.querySelector('.wm-title-text');
            if (titleEl) titleEl.textContent = title;
        }
    });

    win.props._browserApi = api;
};
