// ============================================================
// Точка входа: WM-режим, автоподключение.
// WM активируется ТОЛЬКО после успешного подключения, у которого
// есть хотя бы один доступный диск (проверка в connectToDb).
//
// МУЛЬТИ-ЭКЗЕМПЛЯР (2024):
//   • _emergencyStopAllGames — при закрытии вкладки / Android-
//     приложения / уходе со страницы: останавливает ВСЕ игры
//     (модальный JSDOS + WM-окна JSDOS + модальный EmulatorJS +
//     WM-окна EmulatorJS). Гарантирует отсутствие «остатков» —
//     играющих в фоне звуков, воркеров, контекстов.
//   • Каждое WM-окно имеет СВОЙ инстанс эмулятора (win.props.
//     _jsdosInstance / _emulatorInstance). Закрытие окна
//     вызывает win.onClose → _stopJsdos / _finalizeViewer,
//     которые убивают ТОЛЬКО этот инстанс.
// ============================================================

FAR.loadModalFragment = function (path) {
    try {
        const xhr = new XMLHttpRequest();
        xhr.open('GET', path, false);
        xhr.send(null);
        if (xhr.status === 0 || (xhr.status >= 200 && xhr.status < 300)) {
            return xhr.responseText;
        }
        throw new Error('HTTP ' + xhr.status);
    } catch (e) {
        console.error('Не удалось загрузить ' + path + ':', e);
        return '<!-- Ошибка загрузки ' + path + ' -->';
    }
};

FAR.injectModals = function () {
    const root = document.getElementById('modalRoot');
    if (!root) {
        console.error('[injectModals] #modalRoot не найден в DOM');
        return;
    }
    // ============================================================
    // Порядок: сначала P2-модалки (используются на старте),
    // потом — 15 модалок из P1.
    //
    // НЕ добавляются (модули не переносятся из P1):
    //   modals/console.html
    //   modals/ollama.html
    //   modals/gpu-monitor.html
    //   modals/videochat-viewer.html
    //   modals/videochat-broadcaster.html
    // ============================================================
    const files = [
        // ── P2-базовые ──
        'modals/connection.html',
        'modals/progress.html',
        'modals/loading.html',
        'modals/desktop.html',

        // ── P1-перенесённые (15 шт.) ──
        'modals/viewer.html',
        'modals/panorama-viewer.html',
        'modals/panorama-editor.html',
        'modals/db-picker.html',
        'modals/mp3-viewer.html',
        'modals/video-viewer.html',
        'modals/jsdos-viewer.html',
        'modals/emulator-viewer.html',
        'modals/pdf-viewer.html',
        'modals/lbrn2-viewer.html',
        'modals/gcode-viewer.html',
        'modals/browser.html',
        'modals/gamepad-setup.html',
        'modals/debug.html',
        'modals/wm-file-dialog.html'
    ];
    let html = '';
    for (const f of files) {
        html += FAR.loadModalFragment(f) + '\n';
    }
    root.innerHTML = html;
};

// ============================================================
// [JSDOS-FIX] Аварийная остановка ВСЕХ игр при закрытии вкладки /
// Android-приложения / уходе со страницы.
//
// Останавливает:
//   • Модальный JSDOS         (FAR._jsdosModalState.ci)
//   • Модальный EmulatorJS    (FAR._emulatorInstance)
//   • Все WM-окна JSDOS       (win.props._jsdosInstance)
//   • Все WM-окна EmulatorJS  (win.props._emulatorInstance)
//
// ВАЖНО: каждое WM-окно имеет СВОЙ инстанс, и kill делается
// ТОЧЕЧНО по этому инстансу. Закрытие одного окна не затронет
// другое — это обеспечивается в 48-wm-viewers-emu.js.
// ============================================================

FAR._emergencyStopAllGames = function () {
    // ────────────────────────────────────────────────────────
    // 1. Модальный JSDOS (28-jsdos-viewer.js)
    // ────────────────────────────────────────────────────────
    try {
        if (FAR._jsdosModalState && FAR._jsdosModalState.ci) {
            const ci = FAR._jsdosModalState.ci;
            const before = FAR._jsdosModalState.captureBefore;

            if (typeof FAR._hardSilenceJsdos === 'function') {
                try {
                    FAR._hardSilenceJsdos(ci, document.getElementById('jsdosRoot'));
                } catch (e) {}
            }

            // Точечный kill ресурсов модального JSDOS
            if (typeof FAR._killEmulatorPointwise === 'function') {
                try { FAR._killEmulatorPointwise(ci, before); } catch (e) {}
            }

            try { if (typeof ci.stop === 'function') ci.stop(); } catch (e) {}
            try { if (typeof ci.exit === 'function') ci.exit(); } catch (e) {}
            try {
                if (ci.dosWorker) ci.dosWorker.terminate();
            } catch (e) {}
            try {
                if (ci.worker) ci.worker.terminate();
            } catch (e) {}
        }
    } catch (e) { /* ignore */ }

    // ────────────────────────────────────────────────────────
    // 2. Все WM-окна JSDOS (48-wm-viewers-emu.js)
    // ────────────────────────────────────────────────────────
    try {
        if (typeof FAR.WM !== 'undefined'
            && FAR.WM.state
            && Array.isArray(FAR.WM.state.windows)) {
            for (const w of FAR.WM.state.windows) {
                if (w && w.props && w.props._jsdosInstance) {
                    try {
                        if (typeof FAR.WM._stopJsdos === 'function') {
                            // _stopJsdos сам сделает _hardSilence +
                            // точечный kill через ci._farAudioContexts
                            FAR.WM._stopJsdos(w);
                        } else {
                            // Fallback: если _stopJsdos недоступен —
                            // делаем минимальный kill
                            const ci = w.props._jsdosInstance;
                            if (typeof FAR._hardSilenceJsdos === 'function') {
                                try { FAR._hardSilenceJsdos(ci, w.bodyEl); } catch (e) {}
                            }
                            try { if (typeof ci.stop === 'function') ci.stop(); } catch (e) {}
                            try { if (typeof ci.exit === 'function') ci.exit(); } catch (e) {}
                        }
                    } catch (e) { /* ignore */ }
                }
            }
        }
    } catch (e) { /* ignore */ }

    // ────────────────────────────────────────────────────────
    // 3. Модальный EmulatorJS (30-emulator-viewer.js)
    // ────────────────────────────────────────────────────────
    try {
        if (FAR._emulatorInstance) {
            if (typeof FAR._hardStopEmulatorJS === 'function') {
                try {
                    FAR._hardStopEmulatorJS(FAR._emulatorInstance);
                } catch (e) {}
            }
            // Дополнительно: закрыть модальные AudioContext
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
            try { FAR._emulatorInstance = null; } catch (e) {}
        }
    } catch (e) { /* ignore */ }

    // ────────────────────────────────────────────────────────
    // 4. Все WM-окна EmulatorJS (48-wm-viewers-emu.js)
    // ────────────────────────────────────────────────────────
    try {
        if (typeof FAR.WM !== 'undefined'
            && FAR.WM.state
            && Array.isArray(FAR.WM.state.windows)) {
            for (const w of FAR.WM.state.windows) {
                if (w && w.props && w.props._emulatorInstance) {
                    try {
                        if (typeof FAR.WM._hardStopEmulatorJS === 'function') {
                            // Точечный kill по этому инстансу
                            FAR.WM._hardStopEmulatorJS(w.props._emulatorInstance);
                        } else if (typeof FAR._hardStopEmulatorJS === 'function') {
                            FAR._hardStopEmulatorJS(w.props._emulatorInstance);
                        }
                        w.props._emulatorInstance = null;
                    } catch (e) { /* ignore */ }
                }
            }
        }
    } catch (e) { /* ignore */ }
};

// Регистрируем один раз. pagehide вызывается и при закрытии вкладки,
// и при bfcache-navigation. beforeunload — на всякий случай для
// старых браузеров. Оба срабатывают и в Android WebView (когда
// активность разрушается / WebView detach).
(function installJsdosEmergencyStop() {
    if (window._farJsdosEmergencyInstalled) return;
    window._farJsdosEmergencyInstalled = true;

    const handler = function () {
        try { FAR._emergencyStopAllGames(); } catch (e) { /* ignore */ }
    };

    window.addEventListener('pagehide', handler);
    window.addEventListener('beforeunload', handler);
})();

// Совместимость: старое имя (может вызываться из других модулей)
FAR._emergencyStopAllJsdos = function () {
    try { FAR._emergencyStopAllGames(); } catch (e) {}
};

document.addEventListener('DOMContentLoaded', async function () {
    FAR.injectModals();

    FAR.updateAuthUI();
    FAR.setupKeyboard();

    if (typeof FAR.initBrowser === 'function') FAR.initBrowser();
    if (typeof FAR.initConsole === 'function') FAR.initConsole();

    FAR._installPannellumDbWrapper();

    if (typeof FAR.restoreAuthTokenFromCookie === 'function') {
        FAR.restoreAuthTokenFromCookie();
    }

    if (typeof FAR.Autostart !== 'undefined') {
        setTimeout(() => { FAR.Autostart.run(); }, 1500);
    }

    // ── Автоподключение ──
    const savedGlobal = FAR.loadConnFromLS();
    const savedLeft   = (typeof FAR.loadSideConnFromLS === 'function')
        ? FAR.loadSideConnFromLS('left')  : null;
    const savedRight  = (typeof FAR.loadSideConnFromLS === 'function')
        ? FAR.loadSideConnFromLS('right') : null;

    let saved = savedGlobal || savedLeft || savedRight;

    if (saved && saved.url) {
        if (saved.url.includes('127.0.0.1') &&
            location.hostname !== '127.0.0.1' &&
            location.hostname !== 'localhost') {
            console.log('[AutoConnect] Replacing 127.0.0.1 with current origin:', location.origin);
            saved.url = location.origin;
        }
    }

    // Пустой user → даже не пытаемся. Сервер вернёт info без шар,
    // connectToDb выбросит NoAccessError. Лучше сразу показать
    // модалку — без лишнего сетевого запроса и с понятным UX.
    if (!saved || !saved.user) {
        if (typeof FAR.updateLoginGate === 'function') {
            FAR.updateLoginGate();
        }
        return;
    }

    FAR.showLoading('Подключение к FileServer…', saved.url);

    let autoError = null;
    let autoResult = null;
    try {
        const timeoutPromise = new Promise((_, reject) =>
            setTimeout(() => reject(new Error('Таймаут подключения к серверу (10 сек)')), 10000)
        );
        autoResult = await Promise.race([FAR.connectToDb(saved), timeoutPromise]);
    } catch (e) {
        autoError = e;
    }

    FAR.hideLoading();

    if (autoError) {
        // ── АВТОПОДКЛЮЧЕНИЕ НЕ УДАЛОСЬ ──
        console.error('auto-connect error:', autoError);

        FAR.side.left  = FAR.createSideContext('left');
        FAR.side.right = FAR.createSideContext('right');
        FAR.currentConn = null;

        FAR.updateAuthUI();
        FAR.openConnModal(true);

        const errEl  = document.getElementById('connError');
        const passEl = document.getElementById('connPass');
        const urlEl  = document.getElementById('connUrl');
        const userEl = document.getElementById('connUser');

        let msg = autoError.message || String(autoError);
        let focusEl = urlEl;
        let clearPassword = false;

        if (autoError.name === 'NoAccessError') {
            msg = autoError.message;
            focusEl = autoError.userMissing ? userEl : passEl;
        } else if (autoError.status === 401) {
            msg = 'Неверный логин или пароль (сохранённые данные устарели). ' +
                  'Введите корректные данные.';
            focusEl = passEl;
            clearPassword = true;
        } else if (autoError.status === 404) {
            msg = 'Адрес не найден (404). Проверьте URL FileServer.';
        } else if (autoError.name === 'NetworkError' || msg === 'Failed to fetch') {
            msg = 'Сервер недоступен (сеть/CORS). Проверьте адрес и доступность.';
        }

        if (errEl) errEl.textContent = '❌ ' + msg;

        if (clearPassword) {
            if (passEl) passEl.value = '';
            try {
                const raw = localStorage.getItem(FAR.LS_KEY);
                if (raw) {
                    const obj = JSON.parse(raw);
                    if (obj && obj.pass) {
                        obj.pass = '';
                        localStorage.setItem(FAR.LS_KEY, JSON.stringify(obj));
                    }
                }
            } catch (e) { /* ignore */ }
        }

        setTimeout(function () {
            try {
                if (focusEl && focusEl.focus) {
                    focusEl.focus();
                    if (focusEl.tagName === 'INPUT') focusEl.select();
                }
            } catch (e) { /* ignore */ }
        }, 100);

        FAR.toast('Не удалось автоподключиться — введите данные заново', 'warning');
        return;
    }

    // ── АВТОПОДКЛЮЧЕНИЕ УСПЕШНО ──
    FAR.applyConnectionToBoth(saved, autoResult.db, autoResult.fullUrl);
    FAR.updateAuthUI();
    FAR.toast('Подключение восстановлено', 'success');

    await FAR.loadFilesForSide('left',  { path: '/', silent: true });
    await FAR.loadFilesForSide('right', { path: '/', silent: true });

    if (typeof FAR.WM !== 'undefined') {
        try {
            FAR.WM.enter();
        } catch (e) {
            console.warn('[WM] enter on startup failed:', e);
        }
    }
});