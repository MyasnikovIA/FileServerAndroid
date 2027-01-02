// ============================================================
// js/09-auth.js — UI авторизации и logout.
// В WM-only режиме элементов тулбара нет, поэтому все DOM-
// обращения — null-safe. После logout WM остаётся скрытым,
// а сохранённое состояние окон СОХРАНЯЕТСЯ — при следующем
// входе рабочий стол восстановится в том же виде.
// ============================================================

/**
 * Является ли текущий пользователь выбранной панели администратором.
 * Флаг приходит из /api/info (FsClient.info) и хранится в db.admin.
 */
FAR.isAdmin = function (side) {
    try {
        const s = FAR.side && FAR.side[side || FAR.activePanel];
        return !!(s && s.db && s.db.admin);
    } catch (e) {
        return false;
    }
};

FAR.updateAuthUI = function () {
    const btn = document.getElementById('btnAuth');
    if (btn) {
        if (FAR.db) {
            btn.textContent = '🔓 LogOut';
            btn.title = 'Выйти и очистить сохранённые данные подключения';
        } else {
            btn.textContent = '🔐 LogIn';
            btn.title = 'Войти в базу данных';
        }
    }

    const ids = ['btnUpload', 'btnMkdir', 'btnCopy', 'btnMove', 'btnDownload',
        'btnZip', 'btnDelete', 'btnRefresh', 'btnDebug', 'btnMigrate'];
    for (const id of ids) {
        const el = document.getElementById(id);
        if (!el) continue;
        if (id === 'btnRefresh' || id === 'btnDebug' || id === 'btnMigrate'
            || id === 'btnUpload' || id === 'btnMkdir') {
            el.disabled = !FAR.db;
        } else {
            if (!FAR.db) el.disabled = true;
        }
    }

    const btnConsole = document.getElementById('btnConsole');
    if (btnConsole) btnConsole.style.display = FAR.consoleEnabled ? '' : 'none';

    if (FAR.db && typeof FAR.updateButtons === 'function') {
        FAR.updateButtons();
    }
};

FAR.onAuthButton = function () {
    if (!FAR.db) {
        FAR.openConnModal(true);
        return;
    }

    if (!confirm('Выйти из системы?\nСохранённые данные подключения будут удалены.')) {
        return;
    }

    if (typeof FAR.WM !== 'undefined' && typeof FAR.WM.closeStartMenu === 'function') {
        try { FAR.WM.closeStartMenu(); } catch (e) { /* ignore */ }
    }

    FAR.clearConnFromLS();
    try { localStorage.removeItem(FAR.LS_CONN_LEFT); } catch (e) {}
    try { localStorage.removeItem(FAR.LS_CONN_RIGHT); } catch (e) {}

    if (typeof FAR.clearAuthToken === 'function') {
        try { FAR.clearAuthToken(); } catch (e) { /* ignore */ }
    }

    // WM.exit() СОХРАНЯЕТ состояние окон (LS_WINDOWS_KEY) перед
    // принудительным закрытием — при следующем входе восстановим.
    if (typeof FAR.WM !== 'undefined' && FAR.WM.state && FAR.WM.state.active) {
        try { FAR.WM.exit(); } catch (e) { /* ignore */ }
    }

    // ── НЕ очищаем saved-window-state: пользователь должен
    //    вернуться к тому же рабочему столу после повторного входа.

    FAR.consoleEnabled = false;
    if (typeof FAR.WM !== 'undefined' && typeof FAR.WM.unregisterConsoleApp === 'function') {
        try { FAR.WM.unregisterConsoleApp(); } catch (e) {}
    }

    FAR.side.left  = FAR.createSideContext('left');
    FAR.side.right = FAR.createSideContext('right');
    FAR.currentConn = null;

    FAR.updateAuthUI();
    if (typeof FAR.updateTotalSize === 'function') FAR.updateTotalSize();
    if (typeof FAR.updateConnIndicators === 'function') FAR.updateConnIndicators();

    if (typeof FAR.updateLoginGate === 'function') {
        FAR.updateLoginGate();
    }
};
