// ============================================================
// 30-emulator-viewer.js — Просмотр игр через EmulatorJS (модалка)
// ============================================================
//
// МУЛЬТИ-ЭКЗЕМПЛЯР (2024):
//   • В открытии инстанса НЕ используются глобальные
//     window.EJS_player / EJS_core / EJS_gameUrl / EJS_emulator.
//     Всё передаётся через config-объект во второй аргумент
//     конструктора EmulatorJS.
//   • Ссылка на инстанс — в FAR._emulatorInstance (модалка
//     singleton: одновременно открыта только одна).
//   • WM-окна EmulatorJS живут в win.props._emulatorInstance и
//     никак не пересекаются с модалкой.
//   • _hardStopEmulatorJS(emu) — работает точечно по переданному
//     инстансу, не трогая чужие.
//   • AudioContext модалки отслеживаются в FAR._emuAudioContexts.
//     WM-окна — в emu._farAudioContexts (см. 48-wm-viewers-emu.js).
//     Это разделяет kill модалки и kill WM-окна.
// ============================================================

// ============================================================
// ПАТЧ EmulatorJS.prototype.handleResize
// ============================================================
FAR._patchEmulatorJSResize = function () {
    const E = window.EmulatorJS;
    if (!E || !E.prototype) return false;

    const proto = E.prototype;
    if (proto._farPatchedHandleResize) return true;

    const orig = proto.handleResize;
    if (typeof orig !== 'function') return false;

    proto.handleResize = function () {
        try {
            if (!this || !this.elements || !this.elements.parent) return;
            if (!this.elements.parent.isConnected) return;
            return orig.apply(this, arguments);
        } catch (e) {
            // Зомби-инстанс — гасим молча
        }
    };
    proto._farPatchedHandleResize = true;
    console.log('[EmulatorJS] handleResize патчен (null-safe)');
    return true;
};

FAR._patchEmulatorJSInstanceResize = function (emu) {
    if (!emu || emu._farPatchedResizeInstance) return;
    const orig = emu.handleResize;
    if (typeof orig !== 'function') return;
    emu.handleResize = function () {
        try {
            if (!this || !this.elements || !this.elements.parent) return;
            if (!this.elements.parent.isConnected) return;
            return orig.apply(this, arguments);
        } catch (e) { /* swallow */ }
    };
    emu._farPatchedResizeInstance = true;
};

// Фильтр ошибок — belt-and-suspenders
if (!FAR._ejsResizeErrorFilterInstalled) {
    FAR._ejsResizeErrorFilterInstalled = true;
    window.addEventListener('error', function (ev) {
        try {
            const msg = ev && ev.message ? String(ev.message) : '';
            if (msg.indexOf("Cannot read properties of null") !== -1 &&
                (msg.indexOf("classList") !== -1 || msg.indexOf("parent") !== -1)) {
                try { ev.preventDefault(); ev.stopPropagation(); } catch (e) {}
                return true;
            }
        } catch (e) {}
    }, true);
}

// ============================================================
// Жёсткая остановка EmulatorJS (модальная версия)
// ============================================================
//
// Работает ТОЧЕЧНО по переданному emu.
// Закрывает:
//   • emu._farAudioContexts (если есть — для совместимости с WM-версией)
//   • FAR._emuAudioContexts (модальная глобальная — для модалки)
//   • собственный audioContext / Module.audioContext эмулятора
//
// НЕ трогает ресурсы других EmulatorJS-инстансов.
// ============================================================
if (!FAR._hardStopEmulatorJS) {
    FAR._hardStopEmulatorJS = function (emu) {
        if (!emu) return;

        // 1. Останавливаем игровой цикл
        try {
            if (emu.gameManager && typeof emu.gameManager.toggleMainLoop === 'function') {
                emu.gameManager.toggleMainLoop(0);
            }
        } catch (e) { /* ignore */ }

        try {
            if (emu.Module && typeof emu.Module.pauseMainLoop === 'function') {
                emu.Module.pauseMainLoop();
            }
        } catch (e) { /* ignore */ }

        // 2. Останавливаем звук (WebAudio) этого инстанса
        try {
            const ctx =
                (emu.Module && emu.Module.AL && emu.Module.AL.currentCtx &&
                    emu.Module.AL.currentCtx.audioCtx) ||
                (emu.Module && emu.Module.audioContext) ||
                (emu.AudioContext) ||
                (emu.audioContext) ||
                null;

            if (ctx && typeof ctx.close === 'function' && ctx.state !== 'closed') {
                try { ctx.close(); } catch (e) {}
            }
        } catch (e) { /* ignore */ }

        // 2b. Локальные AudioContext этого инстанса (WM-стиль)
        try {
            if (Array.isArray(emu._farAudioContexts)) {
                for (const c of emu._farAudioContexts) {
                    try {
                        if (c && typeof c.close === 'function' && c.state !== 'closed') c.close();
                    } catch (e) {}
                }
                emu._farAudioContexts = [];
            }
        } catch (e) { /* ignore */ }

        // 2c. Модальные AudioContext (FAR._emuAudioContexts)
        //     Используется только модалкой (singleton). WM-окна
        //     используют emu._farAudioContexts и сюда не попадают.
        try {
            if (Array.isArray(FAR._emuAudioContexts)) {
                for (const c of FAR._emuAudioContexts) {
                    try {
                        if (c && typeof c.close === 'function' && c.state !== 'closed') c.close();
                    } catch (e) {}
                }
                FAR._emuAudioContexts = [];
            }
        } catch (e) { /* ignore */ }

        // 3. Встроенные pause / stop / destroy
        try { if (typeof emu.pause === 'function')   emu.pause(true); } catch (e) {}
        try { if (typeof emu.stop === 'function')    emu.stop();      } catch (e) {}
        try { if (typeof emu.destroy === 'function') emu.destroy();   } catch (e) {}

        // 4. Прерываем WASM
        try {
            if (emu.Module && typeof emu.Module.abort === 'function') {
                emu.Module.abort();
            }
        } catch (e) { /* ignore */ }

        // 5. Гасим <audio>/<video>/<iframe> внутри контейнеров
        try {
            const containers = [];
            const byRoot = document.getElementById('emulatorRoot');
            const byEmu  = document.getElementById('emulator');
            if (byRoot) containers.push(byRoot);
            if (byEmu)  containers.push(byEmu);
            document.querySelectorAll('.emulator-root').forEach(function (el) {
                containers.push(el);
            });

            for (const container of containers) {
                if (!container) continue;
                container.querySelectorAll('audio, video, iframe').forEach(function (el) {
                    try {
                        if (typeof el.pause === 'function') el.pause();
                        el.src = '';
                        if (typeof el.load === 'function') el.load();
                    } catch (e) {}
                });
            }
        } catch (e) { /* ignore */ }

        // 6. Обнуляем глобальную ссылку — только если это тот же инстанс
        try {
            if (window.EJS_emulator === emu) window.EJS_emulator = null;
        } catch (e) { /* ignore */ }
    };
}

FAR._emulatorInstance = null;
FAR._emulatorCurrentItem = null;
FAR._emulatorCurrentSide = null;
FAR._emulatorBlobUrls = [];
FAR._emuAudioContexts = [];
FAR._ejsLoaderPromise = null;
FAR._ejsLibraryLoaded = false;
FAR._emulatorKeyHandler = null;

FAR.EMULATOR_EXT_TO_CORE = {
    // NES (Денди)
    'nes': 'nes', 'unf': 'nes', 'unif': 'nes',
    // SNES
    'smc': 'snes', 'fig': 'snes', 'sfc': 'snes', 'gd3': 'snes',
    'gd7': 'snes', 'dx2': 'snes', 'bsx': 'snes', 'swc': 'snes',
    // N64
    'z64': 'n64', 'n64': 'n64',
    // PC Engine
    'pce': 'pce',
    // NeoGeo Pocket
    'ngp': 'ngp', 'ngc': 'ngp',
    // WonderSwan
    'ws': 'ws', 'wsc': 'ws',
    // ColecoVision
    'col': 'coleco', 'cv': 'coleco',
    // Commodore 64
    'd64': 'vice_x64sc',
    // Nintendo DS / GBA / GB / GBC
    'nds': 'nds', 'gba': 'gba', 'gb': 'gb', 'gbc': 'gb', 'sgb': 'gb',
    // PSX
    'psx': 'psx', 'bin': 'psx', 'cue': 'psx', 'img': 'psx',
    'iso': 'psx', 'pbp': 'psx', 'chd': 'psx',
    'vb': 'vb', 'vboy': 'vb',
    'md': 'segaMD', 'gen': 'segaMD', 'smd': 'segaMD',
    'sms': 'segaMS',
    '32x': 'sega32x',
    'gg': 'segaGG',
    'lnx': 'lynx',
    'j64': 'jaguar', 'jag': 'jaguar',
    'a78': 'atari7800',
    'a26': 'atari2600',
    'zip': 'arcade',
    'pcfx': 'pcfx',
    'x128': 'vice_x128',
    'xvic': 'vice_xvic',
    'xplus4': 'vice_xplus4',
    'xpet': 'vice_xpet'
};

FAR._getEmulatorCore = function(item) {
    if (!item || item.isFolder) return null;
    const ext = (item.name.split('.').pop() || '').toLowerCase();
    return FAR.EMULATOR_EXT_TO_CORE[ext] || null;
};

FAR.isEmulatorFile = function(item) {
    return FAR._getEmulatorCore(item) !== null;
};

FAR._loadEmulatorLoader = function() {
    if (FAR._ejsLibraryLoaded && window.EmulatorJS) {
        try { FAR._patchEmulatorJSResize(); } catch (e) {}
        return Promise.resolve();
    }
    if (FAR._ejsLoaderPromise) {
        return FAR._ejsLoaderPromise;
    }

    FAR._ejsLoaderPromise = new Promise(function(resolve, reject) {
        const script = document.createElement('script');
        script.src = 'lib/js-emulator/loader.js';
        script.async = true;

        let elapsed = 0;
        const STEP = 50;
        const TIMEOUT = 30000;

        const poll = function() {
            if (typeof window.EmulatorJS === 'function') {
                FAR._ejsLibraryLoaded = true;
                try { FAR._patchEmulatorJSResize(); } catch (e) {}
                console.log('[EmulatorJS] loader.js выполнен, window.EmulatorJS доступен');
                resolve();
                return;
            }
            elapsed += STEP;
            if (elapsed >= TIMEOUT) {
                FAR._ejsLoaderPromise = null;
                reject(new Error('loader.js не завершился за ' + TIMEOUT + ' мс'));
                return;
            }
            setTimeout(poll, STEP);
        };

        script.onerror = function() {
            FAR._ejsLoaderPromise = null;
            reject(new Error('Не удалось загрузить lib/js-emulator/loader.js'));
        };

        document.head.appendChild(script);
        setTimeout(poll, STEP);
    });

    return FAR._ejsLoaderPromise;
};

FAR.openEmulatorViewer = async function (item, side) {
    side = side || FAR.activePanel;

    if (!FAR.ensureDb()) return;
    if (typeof FAR._ensureItemName === 'function') {
        FAR._ensureItemName(item);
    }

    const core = FAR._getEmulatorCore(item);
    if (!core) {
        FAR.toast('Формат не поддерживается эмулятором', 'warning');
        return;
    }

    // Если открыто окно WM — запускаем там
    if (typeof FAR.WM !== 'undefined' && FAR.WM.state && FAR.WM.state.active) {
        return FAR.WM.openApp('emulator', { props: { file: item, side: side } });
    }

    try { FAR.closeViewer(); } catch (e) {}
    try { FAR.closePanoramaViewer(); } catch (e) {}
    try { if (typeof FAR.closeJsdosViewer === 'function') FAR.closeJsdosViewer(); } catch (e) {}

    FAR._emulatorCurrentItem = item;
    FAR._emulatorCurrentSide = side;
    FAR._emulatorBlobUrls.forEach(function(u) { try { URL.revokeObjectURL(u); } catch (e) {} });
    FAR._emulatorBlobUrls = [];

    const modal = document.getElementById('emulatorViewerModal');
    const title = document.getElementById('emulatorViewerTitle');
    const info = document.getElementById('emulatorViewerInfo');
    const coreHint = document.getElementById('emulatorCoreHint');
    const loading = document.getElementById('emulatorLoading');
    const loadingText = document.getElementById('emulatorLoadingText');
    const root = document.getElementById('emulatorRoot');

    title.textContent = '🕹️ ' + item.name;
    info.textContent = '';
    coreHint.textContent = 'Ядро: ' + core;
    modal.classList.remove('hidden');
    loading.classList.remove('hidden');
    loadingText.textContent = 'Загрузка библиотеки эмулятора…';

    FAR._destroyEmulator();
    root.innerHTML = '';
    root.id = 'emulatorRoot';

    loadingText.textContent = 'Загрузка модуля сохранений…';
    try {
        if (typeof FAR._installEmulatorStateHooks !== 'function') {
            await FAR.loadScriptOnce('js/32-emulator-state-db.js');
        }
        FAR._installEmulatorStateHooks();
    } catch (e) {
        console.warn('[EmuState] Не удалось загрузить модуль состояний:', e);
    }

    let blobUrl = null;
    try {
        const { data, contentType } = await FAR.readFileBodyFromSide(side, item);
        const blob = new Blob([data], { type: contentType || 'application/octet-stream' });
        blobUrl = URL.createObjectURL(blob);
        FAR._emulatorBlobUrls.push(blobUrl);
        info.textContent = `💾 ${FAR.formatSize(data.length)}`;
    } catch (e) {
        console.error('openEmulatorViewer: readFileBodyFromSide failed:', e);
        loading.classList.add('hidden');
        FAR.toast('Не удалось загрузить ROM: ' + e.message, 'error');
        return;
    }

    // ⚠ ВАЖНО: НЕ присваиваем window.EJS_player / EJS_core / EJS_gameUrl /
    //   EJS_gameName / EJS_pathtodata / EJS_color / EJS_startOnLoaded.
    //   Всё передаётся в config-объект при создании инстанса.
    //
    //   Эти глобалы могут читать WM-окна EmulatorJS, и их перезапись
    //   сломала бы параллельный запуск (два окна с играми).

    FAR._emulatorSuppressEnter();

    try {
        await FAR._runEmulator(root, blobUrl, {
            core: core,
            gameName: item.name,
            color: '#89b4fa',
            startOnLoad: true
        });
        FAR._emulatorInstance = FAR._emulatorInstance || null;
        loading.classList.add('hidden');
        FAR.setStatus('🕹️ EmulatorJS: ' + item.name + ' (' + core + ')');
        FAR.toast('Игра запущена: ' + core, 'success');
        FAR._emulatorFocus(root);

        if (typeof FAR.VirtualGamepad !== 'undefined') {
            FAR.VirtualGamepad.mount(root, core);
        }
    } catch (e) {
        console.error('openEmulatorViewer: run failed:', e);
        loading.classList.add('hidden');
        FAR.toast('Не удалось запустить игру: ' + e.message, 'error');
    }
};

/**
 * Запуск EmulatorJS.
 *
 * ⚠ Упрощено (в сравнении с P2):
 *   • Удалена _waitForEjsEmulator — она ждала window.EJS_emulator,
 *     который мы больше НЕ выставляем.
 *   • Всегда создаём инстанс через new EmulatorJS(selector, config) —
 *     это стандартный API EmulatorJS 4.x.
 *   • После _loadEmulatorLoader() window.EmulatorJS уже определён —
 *     никакого polling для «появления инстанса» не нужно.
 */
FAR._runEmulator = async function(rootContainer, blobUrl, meta) {
    if (!FAR._ejsLibraryLoaded) {
        await FAR._loadEmulatorLoader();
    }
    return new Promise(function(resolve, reject) {
        FAR._createEmulatorInstance(rootContainer, blobUrl, meta, resolve, reject);
    });
};

FAR._emulatorSuppressEnter = function() {
    if (FAR._emulatorKeyHandler) return;

    FAR._emulatorKeyHandler = function(e) {
        const modal = document.getElementById('emulatorViewerModal');
        if (!modal || modal.classList.contains('hidden')) return;

        if (e.key === 'Enter' || e.key === ' ' || e.code === 'Space') {
            e.stopImmediatePropagation();
            e.preventDefault();
        }
    };

    document.addEventListener('keydown', FAR._emulatorKeyHandler, true);
};

FAR._emulatorFocus = function(root) {
    if (!root) return;
    try {
        root.setAttribute('tabindex', '0');
        root.focus();
    } catch (e) { /* ignore */ }
};

FAR._createEmulatorInstance = function(rootContainer, blobUrl, meta, resolve, reject) {
    try {
        // Патчим EmulatorJS.prototype.handleResize ДО создания инстанса
        try { FAR._patchEmulatorJSResize(); } catch (e) {}

        const playerSelector = '#' + (rootContainer && rootContainer.id ? rootContainer.id : 'emulatorRoot');

        const config = {
            gameUrl:        blobUrl,
            dataPath:       'lib/js-emulator/',
            system:         meta && meta.core ? meta.core : window.EJS_core,
            biosUrl:        undefined,
            gameName:       (meta && meta.gameName) || 'ROM',
            color:          (meta && meta.color) || '#89b4fa',
            startOnLoad:    meta && meta.startOnLoad !== undefined ? meta.startOnLoad : true,
            // Прочие опции — дефолты EmulatorJS 4.x.
            // Не передаём window.EJS_* — только то, что нужно этому инстансу.
            noAutoFocus:    true
        };

        // ⚠ КЛЮЧЕВОЕ: НЕ window.EJS_emulator = new EmulatorJS(...).
        //    Иначе второй инстанс перезапишет первый, и первый
        //    «потеряется» — его ресурсы никогда не будут остановлены.
        const emu = new window.EmulatorJS(playerSelector, config);
        FAR._emulatorInstance = emu;

        // Патч на случай, если handleResize привязан как own-property
        try { FAR._patchEmulatorJSInstanceResize(emu); } catch (e) {}

        // Сохраняем AudioContext именно этого инстанса (для модалки —
        // в FAR._emuAudioContexts; для WM — в emu._farAudioContexts).
        // Так закрытие одного эмулятора не затронет другой.
        try {
            setTimeout(function() {
                try {
                    if (!emu) return;
                    const c =
                        (emu.Module && emu.Module.AL && emu.Module.AL.currentCtx &&
                            emu.Module.AL.currentCtx.audioCtx) ||
                        (emu.Module && emu.Module.audioContext) ||
                        (emu.AudioContext) ||
                        (emu.audioContext) ||
                        null;
                    if (c) {
                        // Локальный массив (WM-стиль)
                        if (!Array.isArray(emu._farAudioContexts)) emu._farAudioContexts = [];
                        if (emu._farAudioContexts.indexOf(c) === -1) emu._farAudioContexts.push(c);
                        // Модальный (для _hardStopEmulatorJS)
                        if (!Array.isArray(FAR._emuAudioContexts)) FAR._emuAudioContexts = [];
                        if (FAR._emuAudioContexts.indexOf(c) === -1) FAR._emuAudioContexts.push(c);
                    }
                } catch (e) { /* ignore */ }
            }, 100);
        } catch (e) { /* ignore */ }

        if (typeof FAR._emuStateOnSave === 'function') {
            try {
                emu.on('saveState', FAR._emuStateOnSave);
                emu.on('loadState', FAR._emuStateOnLoad);
                emu._farStateHooksAttached = true;
                console.log('[EmuState] хуки привязаны к новому инстансу EmulatorJS');
            } catch (e) {
                console.warn('[EmuState] attach failed:', e);
            }
        }

        setTimeout(resolve, 200);
    } catch (e) {
        reject(e);
    }
};

FAR._ensureNipplejs = function() {
    if (typeof window.nipplejs !== 'undefined') return Promise.resolve();
    if (FAR._nipplejsPromise) return FAR._nipplejsPromise;

    FAR._nipplejsPromise = new Promise(function(resolve, reject) {
        const s = document.createElement('script');
        s.src = 'lib/js-emulator/src/nipplejs.js';
        s.async = true;
        s.onload = function() { resolve(); };
        s.onerror = function() { reject(new Error('nipplejs.js не найден')); };
        document.head.appendChild(s);
    });

    return FAR._nipplejsPromise;
};

FAR._destroyEmulator = function() {
    const root = document.getElementById('emulatorRoot');
    if (root && typeof FAR.VirtualGamepad !== 'undefined') {
        FAR.VirtualGamepad.unmount(root);
    }

    // ⚠ НЕ используем window.EJS_emulator (его может выставить WM).
    //    Только FAR._emulatorInstance — инстанс, принадлежащий модалке.
    const emu = FAR._emulatorInstance;

    if (emu) {
        try { FAR._hardStopEmulatorJS(emu); } catch (e) {
            console.warn('[emu destroy] _hardStopEmulatorJS:', e);
        }
    }

    // Дополнительно: закрыть сохранённые AudioContext модалки
    // (FAR._emuAudioContexts — только модальные; WM-окна их не
    //  используют, у них emu._farAudioContexts).
    try {
        if (Array.isArray(FAR._emuAudioContexts)) {
            for (const c of FAR._emuAudioContexts) {
                try {
                    if (c && typeof c.close === 'function' && c.state !== 'closed') c.close();
                } catch (e) {}
            }
            FAR._emuAudioContexts = [];
        }
    } catch (e) {}

    if (FAR._emulatorKeyHandler) {
        try {
            document.removeEventListener('keydown', FAR._emulatorKeyHandler, true);
        } catch (e) {}
        FAR._emulatorKeyHandler = null;
    }

    FAR._emulatorInstance = null;

    if (FAR._emulatorBlobUrls && FAR._emulatorBlobUrls.length) {
        FAR._emulatorBlobUrls.forEach(function(u) {
            try { URL.revokeObjectURL(u); } catch (e) {}
        });
        FAR._emulatorBlobUrls = [];
    }

    if (root) {
        try {
            const canvases = root.querySelectorAll('canvas');
            for (let i = 0; i < canvases.length; i++) {
                try { canvases[i].width = 0; canvases[i].height = 0; } catch (e) {}
            }
            const media = root.querySelectorAll('audio, video, iframe');
            for (let i = 0; i < media.length; i++) {
                try { media[i].src = ''; media[i].remove(); } catch (e) {}
            }
        } catch (e) {}
        root.innerHTML = '';
    }

    try { if (root) root.blur(); } catch (e) {}
    try { document.body.focus(); } catch (e) {}
};

FAR.closeEmulatorViewerOutside = function(e) {
    if (e.target === e.currentTarget) FAR.closeEmulatorViewer();
};

FAR.downloadCurrentEmulator = async function() {
    if (!FAR._emulatorCurrentItem) {
        FAR.toast('Нет активной игры', 'warning');
        return;
    }
    const side = FAR._emulatorCurrentSide || FAR.activePanel;
    try {
        const { data, contentType } = await FAR.readFileBodyFromSide(side, FAR._emulatorCurrentItem);
        const blob = new Blob([data], { type: contentType || 'application/octet-stream' });
        FAR.saveBlobAs(blob, FAR.sanitizeFileName(FAR._emulatorCurrentItem.name));
        FAR.toast('Файл сохранён', 'success');
    } catch (e) {
        FAR.toast('Ошибка скачивания: ' + e.message, 'error');
    }
};

/**
 * Закрывает модалку эмулятора и ПОЛНОСТЬЮ выгружает игру из памяти.
 *
 * ⚠ Работает ТОЧЕЧНО по FAR._emulatorInstance — WM-окна
 *   EmulatorJS (win.props._emulatorInstance) НЕ затрагиваются.
 */
FAR.closeEmulatorViewer = function () {
    const modal = document.getElementById('emulatorViewerModal');
    if (modal) modal.classList.add('hidden');

    // === 1. Жёстко останавливаем именно модальный EmulatorJS ===
    try { FAR._destroyEmulator(); } catch (e) {
        console.warn('[closeEmulatorViewer] _destroyEmulator:', e);
    }

    // === 2. Страховка: если что-то осталось в FAR._emulatorInstance ===
    //    (не трогаем window.EJS_emulator — его может выставить WM!)
    try { if (FAR._emulatorInstance) FAR._hardStopEmulatorJS(FAR._emulatorInstance); } catch (e) {}
    try { FAR._emulatorInstance = null; } catch (e) {}

    // === 3. Сбрасываем контекст файла ===
    FAR._emulatorCurrentItem = null;
    FAR._emulatorCurrentSide = null;

    // === 4. Обновляем кнопки навигации ◀ / ▶ ===
    if (typeof FAR._viewerUpdateNavButtons === 'function') {
        try { FAR._viewerUpdateNavButtons(); } catch (e) {}
    }

    // === 5. Снимаем фокус ===
    try {
        if (document.activeElement && document.activeElement !== document.body) {
            document.activeElement.blur();
        }
    } catch (e) {}
};