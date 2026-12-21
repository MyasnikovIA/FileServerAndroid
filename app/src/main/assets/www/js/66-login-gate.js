// ============================================================
// 66-login-gate.js — центральная кнопка «Войти» на главном экране
// ============================================================
//
// Показывает по центру экрана большую кнопку «Войти», пока
// пользователь не подключён к FileServer и не активирован
// WM-режим. Кнопка открывает модалку авторизации (#connModal).
//
// ВАЖНО:
//   • Обработчик навешивается через addEventListener (клик +
//     touchend с дебаунсом), чтобы гарантированно работать
//     на тачпадах, тачскринах и в WebView.
//   • Гейт СКРЫВАЕТСЯ, когда открывается любой модал (в первую
//     очередь #connModal). Это решает проблему «модалка открылась,
//     но её не видно под оверлеем».
//   • Если #connModal ещё не вставлен в DOM — пробуем вызвать
//     FAR.injectModals() повторно и сообщаем пользователю об
//     ошибке через alert, чтобы клик не выглядел «мёртвым».

FAR.updateLoginGate = function () {
    const gate = document.getElementById('loginGate');
    if (!gate) return;

    const isWM = !!(FAR.WM && FAR.WM.state && FAR.WM.state.active);
    const isConnected = !!FAR.db;

    // Модалка подключения может быть уже открыта (в т.ч. поверх гейта)
    let isConnModalOpen = false;
    const connModal = document.getElementById('connModal');
    if (connModal && !connModal.classList.contains('hidden')) {
        isConnModalOpen = true;
    }

    if (isWM || isConnected || isConnModalOpen) {
        gate.classList.add('hidden');
    } else {
        gate.classList.remove('hidden');
    }
};

// ============================================================
// Обработчик кнопки «Войти»
// ============================================================

(function bindLoginGateButton() {

    let lastFire = 0;

    function fire(e) {
        if (e) {
            try { e.preventDefault(); } catch (err) {}
            try { e.stopPropagation(); } catch (err) {}
        }

        // Дебаунс: touchend и click могут прийти подряд — обрабатываем один раз
        const now = Date.now();
        if (now - lastFire < 350) return;
        lastFire = now;

        if (typeof FAR.openConnModal !== 'function') {
            console.error('[LoginGate] FAR.openConnModal is not defined');
            alert('Не удалось открыть окно входа: модуль подключения не загружен.\n' +
                  'Перезагрузите страницу.');
            return;
        }

        // Если модалки нет в DOM — пробуем инжектировать повторно
        if (!document.getElementById('connModal')) {
            try {
                if (typeof FAR.injectModals === 'function') FAR.injectModals();
            } catch (err) {
                console.warn('[LoginGate] injectModals retry failed:', err);
            }
        }

        if (!document.getElementById('connModal')) {
            alert('Не удалось открыть окно входа: модалка #connModal не найдена.\n' +
                  'Проверьте, что файл modals/connection.html существует, ' +
                  'и перезагрузите страницу.');
            return;
        }

        FAR.openConnModal(false);   // false → пользователь может отменить
    }

    function bind() {
        const btn = document.getElementById('loginGateBtn');
        if (!btn || btn._farLoginBound) return;
        btn._farLoginBound = true;

        btn.addEventListener('click', fire);
        // Резервный путь для тач-устройств: если браузер не сгенерирует click
        btn.addEventListener('touchend', fire, { passive: true });
        // И для стилуса/пера
        btn.addEventListener('pointerup', function (e) {
            if (e.pointerType === 'pen' || e.pointerType === 'touch') fire(e);
        });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', bind);
    } else {
        bind();
    }
})();

// ============================================================
// Хуки: пересчитываем видимость гейта при смене состояния
// ============================================================

(function installLoginGateHooks() {

    // 1) applyConnectionToSide / applyConnectionToBoth
    function hookConnection() {
        if (typeof FAR.applyConnectionToSide !== 'function') {
            setTimeout(hookConnection, 100); return;
        }
        if (FAR._loginGateConnHooked) return;
        FAR._loginGateConnHooked = true;

        const origSide = FAR.applyConnectionToSide;
        FAR.applyConnectionToSide = function () {
            const r = origSide.apply(this, arguments);
            setTimeout(FAR.updateLoginGate, 0);
            return r;
        };

        const origBoth = FAR.applyConnectionToBoth;
        FAR.applyConnectionToBoth = function () {
            const r = origBoth.apply(this, arguments);
            setTimeout(FAR.updateLoginGate, 0);
            return r;
        };
    }
    hookConnection();

    // 2) WM.enter / WM.exit
    function hookWM() {
        if (typeof FAR.WM === 'undefined' || typeof FAR.WM.enter !== 'function') {
            setTimeout(hookWM, 100); return;
        }
        if (FAR.WM._loginGateHooked) return;
        FAR.WM._loginGateHooked = true;

        const origEnter = FAR.WM.enter;
        FAR.WM.enter = function () {
            const r = origEnter.apply(this, arguments);
            setTimeout(FAR.updateLoginGate, 0);
            return r;
        };

        const origExit = FAR.WM.exit;
        FAR.WM.exit = function () {
            const r = origExit.apply(this, arguments);
            setTimeout(FAR.updateLoginGate, 0);
            return r;
        };
    }
    hookWM();

    // 3) openConnModal / closeConnModal — прячем гейт, когда открыт модал
    function hookConnModal() {
        if (typeof FAR.openConnModal !== 'function') {
            setTimeout(hookConnModal, 100); return;
        }
        if (FAR._loginGateConnModalHooked) return;
        FAR._loginGateConnModalHooked = true;

        const origOpen = FAR.openConnModal;
        FAR.openConnModal = function () {
            const r = origOpen.apply(this, arguments);
            setTimeout(FAR.updateLoginGate, 0);
            return r;
        };

        if (typeof FAR.closeConnModal === 'function') {
            const origClose = FAR.closeConnModal;
            FAR.closeConnModal = function () {
                const r = origClose.apply(this, arguments);
                setTimeout(FAR.updateLoginGate, 0);
                return r;
            };
        }
    }
    hookConnModal();
})();

// ============================================================
// Первичный рендер
// ============================================================

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () {
        setTimeout(FAR.updateLoginGate, 0);
    });
} else {
    setTimeout(FAR.updateLoginGate, 0);
}