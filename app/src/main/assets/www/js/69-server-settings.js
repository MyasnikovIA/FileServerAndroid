// ============================================================
// 69-server-settings.js — настройки Android-сервера (только админ)
//
// Возможности:
//   • пользователи: создание, пароль, администратор, квота;
//   • каталоги (shares): имя, физический путь, права, пользователи;
//   • выбор каталогов по файловой системе устройства;
//   • локальные действия Android: доступ к дискам, автозапуск,
//     лаунчер по умолчанию — только через WebView-приложение.
//
// Конфигурация сохраняется через /api/admin/settings и сразу
// перечитывается сервером (reloadConfigNow), без перезагрузки.
// ============================================================
(function () {
    'use strict';

    if (!window.FAR || !FAR.WM) {
        console.warn('[ServerSettings] FAR.WM не загружен');
        return;
    }

    const SS = FAR.ServerSettings = FAR.ServerSettings || {};
    SS._win = null;
    SS.state = {
        users: [],
        shares: [],
        device: null,
        tab: 'users',
        loaded: false,
        busy: false,
        message: '',
        messageType: 'info',
        _lastAdmin: null
    };

    function esc(v) {
        if (typeof FAR.escapeHtml === 'function') {
            return FAR.escapeHtml(String(v == null ? '' : v));
        }
        return String(v == null ? '' : v)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;')
            .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }

    function currentUserName() {
        try {
            const ctx = FAR.side && FAR.side[FAR.activePanel];
            if (ctx && ctx.conn && ctx.conn.user) return ctx.conn.user;
            if (FAR.currentConn && FAR.currentConn.user) return FAR.currentConn.user;
        } catch (e) { /* ignore */ }
        return '';
    }

    function isLocalApp() {
        try {
            return !!(window.AndroidBridge
                && typeof window.AndroidBridge.isAndroidApp === 'function'
                && window.AndroidBridge.isAndroidApp());
        } catch (e) {
            return false;
        }
    }

    function toast(text, type) {
        if (typeof FAR.toast === 'function') {
            FAR.toast(text, type || 'info');
        }
    }

    async function api(path, opts) {
        opts = opts || {};
        opts.credentials = 'include';
        const headers = new Headers(opts.headers || {});
        if (FAR.authToken && !headers.has('Authorization')) {
            headers.set('Authorization', 'Bearer ' + FAR.authToken);
        }
        opts.headers = headers;
        const res = await fetch(path, opts);
        const text = await res.text();
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch (e) { /* ignore */ }
        if (!res.ok) {
            const err = new Error((data && (data.error || data.message))
                || ('HTTP ' + res.status));
            err.status = res.status;
            throw err;
        }
        return data || {};
    }

    function quotaValue(v) {
        const n = Number(v);
        return Number.isFinite(n) ? n : -1;
    }

    // ============================================================
    // Загрузка и сохранение
    // ============================================================

    SS.applySettings = function (settings, device) {
        settings = settings || {};
        const users = Array.isArray(settings.users) ? settings.users : [];
        const shares = Array.isArray(settings.shares) ? settings.shares : [];

        SS.state.users = users.map(function (u) {
            return {
                name: u.name || '',
                password: '',
                admin: !!u.admin,
                console: !!u.console,
                quota: quotaValue(u.quota),
                hasPassword: !!u.hasPassword,
                _origName: u.name || '',
                _new: false
            };
        });

        SS.state.shares = shares.map(function (sh) {
            return {
                name: sh.name || '',
                physical: sh.physical || '',
                type: sh.type || 'folder',
                access: Array.isArray(sh.access) ? sh.access.slice() : ['read'],
                anonymous: !!sh.anonymous,
                users: Array.isArray(sh.users) ? sh.users.slice() : [],
                quota: quotaValue(sh.quota),
                remote: !!sh.remote,
                remoteUrl: sh.remoteUrl || '',
                remoteUser: sh.remoteUser || '',
                hasRemotePass: !!sh.hasRemotePass,
                root: !!sh.root,
                originalName: sh.name || '',
                _new: false
            };
        });

        SS.state.device = device || null;
        SS.state.loaded = true;
    };

    SS.refresh = async function () {
        SS.state.busy = true;
        SS.render();
        try {
            const devicePromise = api('/api/admin/settings/device')
                .catch(function (e) {
                    console.warn('[ServerSettings] device:', e);
                    return null;
                });
            const results = await Promise.all([
                api('/api/admin/settings'),
                devicePromise
            ]);
            SS.applySettings(results[0], results[1]);
            SS.state.message = '';
            SS.state.messageType = 'info';
        } catch (e) {
            SS.state.message = e.message || String(e);
            SS.state.messageType = 'error';
        } finally {
            SS.state.busy = false;
            SS.render();
        }
    };

    SS.refreshDevice = async function () {
        try {
            SS.state.device = await api('/api/admin/settings/device');
            SS.state.message = '';
            SS.state.messageType = 'info';
        } catch (e) {
            SS.state.message = e.message || String(e);
            SS.state.messageType = 'error';
        }
        SS.render();
    };

    SS.buildPayload = function () {
        return {
            users: SS.state.users.map(function (u) {
                const out = {
                    name: String(u.name || '').trim(),
                    admin: !!u.admin,
                    console: !!u.console,
                    quota: quotaValue(u.quota)
                };
                if (u.password) out.password = u.password;
                return out;
            }),
            shares: SS.state.shares.map(function (sh) {
                return {
                    name: String(sh.name || '').trim(),
                    originalName: sh.originalName !== undefined ? sh.originalName : (sh.name || ''),
                    physical: String(sh.physical || '').trim(),
                    type: sh.type || 'folder',
                    access: Array.isArray(sh.access) ? sh.access.slice() : [],
                    anonymous: !!sh.anonymous,
                    users: Array.isArray(sh.users) ? sh.users.slice() : [],
                    quota: quotaValue(sh.quota),
                    remoteUrl: sh.remoteUrl || '',
                    remoteUser: sh.remoteUser || ''
                };
            })
        };
    };

    SS.save = async function () {
        if (SS.state.busy) return;
        for (const u of SS.state.users) {
            if (!String(u.name || '').trim()) {
                SS.setMessage('Имя пользователя не может быть пустым', 'error');
                return;
            }
            if (u._new && !u.password) {
                SS.setMessage('Для нового пользователя задайте пароль: ' + u.name, 'error');
                return;
            }
        }
        const names = new Set();
        for (const u of SS.state.users) {
            const n = String(u.name || '').trim();
            if (names.has(n)) {
                SS.setMessage('Пользователь уже существует: ' + n, 'error');
                return;
            }
            names.add(n);
        }

        SS.state.busy = true;
        SS.setMessage('Сохранение и перечитывание конфигурации…', 'info');
        try {
            const meName = currentUserName();
            const me = SS.state.users.find(function (u) {
                return String(u.name || '').trim() === meName;
            });
            const newPass = me ? me.password : '';

            await api('/api/admin/settings', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(SS.buildPayload())
            });

            // Если администратор сменил себе пароль — обновляем
            // сохранённые данные автоподключения, чтобы следующий
            // вход не выполнялся со старым паролем.
            if (newPass) {
                try {
                    if (FAR.currentConn && FAR.currentConn.user === meName) {
                        FAR.currentConn.pass = newPass;
                        if (typeof FAR.saveConnToLS === 'function') {
                            FAR.saveConnToLS(FAR.currentConn);
                        }
                    }
                    ['left', 'right'].forEach(function (side) {
                        const s = FAR.side && FAR.side[side];
                        if (s && s.conn && s.conn.user === meName) {
                            s.conn.pass = newPass;
                            if (typeof FAR.saveSideConnToLS === 'function') {
                                FAR.saveSideConnToLS(side, s.conn);
                            }
                        }
                    });
                } catch (e) { console.warn('[ServerSettings] save credentials:', e); }
            }

            await SS.refresh();
            SS.setMessage('Настройки сохранены и применены', 'success');
            toast('Настройки сервера сохранены', 'success');
            SS.updateAdminControls();
        } catch (e) {
            SS.setMessage(e.message || String(e), 'error');
            toast('Ошибка сохранения: ' + (e.message || e), 'error');
            SS.state.busy = false;
            SS.render();
        }
    };

    SS.setMessage = function (text, type) {
        SS.state.message = text || '';
        SS.state.messageType = type || 'info';
        SS.render();
    };

    // ============================================================
    // Отрисовка
    // ============================================================

    SS.render = function () {
        const win = SS._win;
        if (!win || !win.bodyEl) return;
        const root = win.bodyEl.querySelector('#ssRoot');
        if (!root) return;

        const msg = root.querySelector('#ssMsg');
        if (msg) {
            msg.textContent = SS.state.message || '';
            msg.style.color = SS.state.messageType === 'error' ? '#f38ba8'
                : (SS.state.messageType === 'success' ? '#a6e3a1' : '#f9e2af');
        }
        const saveBtn = root.querySelector('[data-ss-action="save"]');
        if (saveBtn) saveBtn.disabled = !!SS.state.busy;
        const reloadBtn = root.querySelector('[data-ss-action="reload"]');
        if (reloadBtn) reloadBtn.disabled = !!SS.state.busy;

        root.querySelectorAll('[data-ss-tab]').forEach(function (btn) {
            const active = btn.getAttribute('data-ss-tab') === SS.state.tab;
            btn.style.background = active ? '#89b4fa' : '#313244';
            btn.style.color = active ? '#1e1e2e' : '#cdd6f4';
            btn.style.fontWeight = active ? 'bold' : 'normal';
        });

        const content = root.querySelector('#ssContent');
        if (!content) return;
        if (!SS.state.loaded) {
            content.innerHTML = '<div style="padding:30px;text-align:center;color:#f38ba8;">' +
                esc(SS.state.message || 'Загрузка…') + '</div>';
            return;
        }
        if (SS.state.tab === 'users') content.innerHTML = SS.renderUsers();
        else if (SS.state.tab === 'shares') content.innerHTML = SS.renderShares();
        else content.innerHTML = SS.renderDevice();
    };

    SS.renderUsers = function () {
        const me = currentUserName();
        let h = '<div style="display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:10px;">' +
            '<div style="color:#a6adc8;">Пользователи сервера. Пароль существующего пользователя можно заменить, оставив поле пустым.</div>' +
            '<button data-ss-action="add-user" style="padding:7px 12px;background:#a6e3a1;color:#1e1e2e;border:none;border-radius:5px;cursor:pointer;font-weight:bold;">➕ Добавить пользователя</button></div>';

        if (!SS.state.users.length) {
            h += '<div style="padding:20px;color:#f38ba8;">Нет пользователей. Добавьте хотя бы администратора.</div>';
        }

        SS.state.users.forEach(function (u, i) {
            const isMe = u.name === me;
            h += '<div style="border:1px solid #313244;border-radius:7px;padding:10px;margin-bottom:10px;background:#181825;">' +
                '<div style="display:flex;gap:10px;align-items:flex-end;flex-wrap:wrap;">' +
                '<label style="flex:1;min-width:150px;color:#a6adc8;font-size:12px;">Имя пользователя' +
                '<input data-ss-user="' + i + '" data-ss-field="name" value="' + esc(u.name) + '" ' +
                (u._new ? '' : 'disabled') +
                ' style="width:100%;padding:7px 9px;margin-top:4px;background:#313244;border:1px solid #45475a;border-radius:4px;color:#cdd6f4;' +
                (u._new ? '' : 'opacity:.65;') + '"></label>' +
                '<label style="color:#a6adc8;font-size:12px;">Пароль' +
                '<input type="password" data-ss-user="' + i + '" data-ss-field="password" value="' + esc(u.password) + '" ' +
                'placeholder="' + (u._new ? 'Задайте пароль' : 'Оставьте пустым, чтобы не менять') + '" ' +
                'autocomplete="new-password" style="width:230px;padding:7px 9px;margin-top:4px;background:#313244;border:1px solid #45475a;border-radius:4px;color:#cdd6f4;"></label>' +
                '<label style="color:#a6adc8;font-size:12px;display:flex;align-items:center;gap:5px;padding-bottom:7px;">' +
                '<input type="checkbox" data-ss-user="' + i + '" data-ss-field="admin" ' + (u.admin ? 'checked' : '') +
                (isMe ? ' disabled title="Текущего администратора нельзя снять"' : '') + '> Администратор</label>' +
                '<label style="color:#a6adc8;font-size:12px;display:flex;align-items:center;gap:5px;padding-bottom:7px;">' +
                '<input type="checkbox" data-ss-user="' + i + '" data-ss-field="console" ' + (u.console ? 'checked' : '') + '> Консоль</label>' +
                '<button data-ss-action="del-user" data-ss-user="' + i + '" ' + (isMe ? 'disabled' : '') +
                ' style="padding:7px 11px;background:#f38ba8;color:#1e1e2e;border:none;border-radius:4px;cursor:pointer;' +
                (isMe ? 'opacity:.45;' : '') + '">Удалить</button>' +
                '</div>' +
                '<div style="display:flex;gap:14px;margin-top:8px;color:#6c7086;font-size:11px;">' +
                '<label>Квота, МБ ( -1 = без лимита )<input type="number" data-ss-user="' + i + '" data-ss-field="quota" value="' +
                esc(u.quota) + '" style="width:130px;padding:5px 7px;margin-left:5px;background:#313244;border:1px solid #45475a;border-radius:4px;color:#cdd6f4;"></label>' +
                '<span>' + (u.hasPassword ? 'пароль задан' : 'пароль не задан') + '</span>' +
                '</div></div>';
        });
        return h;
    };

    SS.renderShares = function () {
        let h = '<div style="display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:10px;">' +
            '<div style="color:#a6adc8;">Каталоги, которые видны пользователям. Пустой список пользователей при выключенном «Анонимный доступ» недопустим.</div>' +
            '<button data-ss-action="add-share" style="padding:7px 12px;background:#a6e3a1;color:#1e1e2e;border:none;border-radius:5px;cursor:pointer;font-weight:bold;">➕ Добавить каталог</button></div>';

        if (!SS.state.shares.length) {
            h += '<div style="padding:20px;color:#a6adc8;">Каталогов пока нет.</div>';
        }

        SS.state.shares.forEach(function (sh, i) {
            const access = Array.isArray(sh.access) ? sh.access : [];
            const users = Array.isArray(sh.users) ? sh.users : [];
            let usersHtml = '';
            SS.state.users.forEach(function (u) {
                const un = String(u.name || '').trim();
                if (!un) return;
                usersHtml += '<label style="display:inline-flex;align-items:center;gap:4px;margin-right:11px;color:#cdd6f4;">' +
                    '<input type="checkbox" data-ss-share="' + i + '" data-ss-share-user="' + esc(un) + '" ' +
                    (users.indexOf(un) >= 0 ? 'checked' : '') + '> ' + esc(un) + '</label>';
            });
            if (!usersHtml) usersHtml = '<span style="color:#6c7086;">нет пользователей</span>';

            h += '<div style="border:1px solid #313244;border-radius:7px;padding:10px;margin-bottom:10px;background:#181825;">' +
                '<div style="display:flex;gap:9px;align-items:flex-end;flex-wrap:wrap;">' +
                '<label style="flex:1;min-width:180px;color:#a6adc8;font-size:12px;">Имя каталога' +
                '<input data-ss-share="' + i + '" data-ss-field="name" value="' + esc(sh.name) + '" ' +
                'placeholder="' + (sh.root ? 'Корневой share (имя пустое)' : 'Например, Documents') + '" ' +
                'style="width:100%;padding:7px 9px;margin-top:4px;background:#313244;border:1px solid #45475a;border-radius:4px;color:#cdd6f4;"></label>' +
                '<button data-ss-action="browse-share" data-ss-share="' + i + '" ' +
                (((sh.type || 'folder') === 'folder' && !sh.remote) ? '' : 'disabled ') +
                'style="padding:7px 11px;background:#89b4fa;color:#1e1e2e;border:none;border-radius:4px;cursor:pointer;' +
                (((sh.type || 'folder') === 'folder' && !sh.remote) ? '' : 'opacity:.45;') + '">📁 Выбрать</button>' +
                '<button data-ss-action="del-share" data-ss-share="' + i + '" ' +
                'style="padding:7px 11px;background:#f38ba8;color:#1e1e2e;border:none;border-radius:4px;cursor:pointer;">Удалить</button>' +
                '</div>' +
                '<div style="display:flex;gap:10px;align-items:flex-end;flex-wrap:wrap;margin-top:8px;">' +
                '<label style="flex:1;min-width:280px;color:#a6adc8;font-size:12px;">Путь на диске' +
                '<input data-ss-share="' + i + '" data-ss-field="physical" value="' + esc(sh.physical) + '" ' +
                'placeholder="/storage/emulated/0/Documents" ' +
                'style="width:100%;padding:7px 9px;margin-top:4px;background:#313244;border:1px solid #45475a;border-radius:4px;color:#cdd6f4;font-family:monospace;"></label>' +
                '<label style="color:#a6adc8;font-size:12px;display:flex;align-items:center;gap:5px;padding-bottom:7px;">' +
                '<input type="checkbox" data-ss-share="' + i + '" data-ss-field="anonymous" ' +
                (sh.anonymous ? 'checked' : '') + '> Анонимный доступ</label>' +
                '</div>' +
                '<div style="margin-top:8px;color:#a6adc8;font-size:12px;">Права: ' +
                ['read', 'write', 'delete'].map(function (a) {
                    const label = a === 'read' ? 'Чтение' : (a === 'write' ? 'Запись' : 'Удаление');
                    return '<label style="display:inline-flex;align-items:center;gap:4px;margin-right:11px;">' +
                        '<input type="checkbox" data-ss-share="' + i + '" data-ss-access="' + a + '" ' +
                        (access.indexOf(a) >= 0 ? 'checked' : '') + '> ' + label + '</label>';
                }).join('') +
                '</div>' +
                '<div style="margin-top:8px;color:#a6adc8;font-size:12px;">Доступ пользователям: ' +
                usersHtml + '</div>' +
                (sh.remote ? '<div style="margin-top:6px;color:#f9e2af;font-size:11px;">Удалённый share: ' +
                    esc(sh.remoteUrl || '') + '</div>' : '') +
                '</div>';
        });
        return h;
    };

    SS.renderDevice = function () {
        const local = isLocalApp();
        const d = SS.state.device || {};
        const yes = function (v) {
            return v ? '<span style="color:#a6e3a1;font-weight:bold;">Да</span>'
                : '<span style="color:#f38ba8;font-weight:bold;">Нет</span>';
        };

        let h = '<div style="color:#a6adc8;margin-bottom:12px;">' +
            '<b style="color:#89b4fa;">Лаунчер Android</b><br>' +
            'Запросы системных прав (диски, автозапуск, лаунчер по умолчанию) выполняются ' +
            'только из приложения-лаунчера на самом устройстве. Удалённый браузер их не получает.' +
            '</div>';

        h += '<div style="border:1px solid #313244;border-radius:7px;padding:14px;background:#181825;max-width:760px;">' +
            '<div style="display:grid;grid-template-columns:1fr auto;gap:9px 20px;align-items:center;">' +
            '<div>Доступ ко всем файлам (внутренняя память, USB, microSD):</div><div>' + yes(d.allFilesAccess) + '</div>' +
            '<div>Автозапуск (исключение из battery optimization):</div><div>' + yes(d.ignoringBatteryOptimizations) + '</div>' +
            '<div>Приложение является лаунчером по умолчанию:</div><div>' + yes(d.defaultLauncher) + '</div>' +
            '</div>' +
            (local ? '<div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:15px;">' +
                '<button data-ss-action="device-disk" style="padding:8px 12px;background:#89b4fa;color:#1e1e2e;border:none;border-radius:5px;cursor:pointer;font-weight:bold;">💾 Доступ к дискам</button>' +
                '<button data-ss-action="device-autostart" style="padding:8px 12px;background:#f9e2af;color:#1e1e2e;border:none;border-radius:5px;cursor:pointer;font-weight:bold;">♻ Автозапуск</button>' +
                '<button data-ss-action="device-launcher" style="padding:8px 12px;background:#a6e3a1;color:#1e1e2e;border:none;border-radius:5px;cursor:pointer;font-weight:bold;">🏠 Сделать лаунчером</button>' +
                '<button data-ss-action="device-refresh" style="padding:8px 12px;background:#585b70;color:#cdd6f4;border:none;border-radius:5px;cursor:pointer;">🔄 Обновить статус</button>' +
                '</div>'
                : '<div style="margin-top:15px;padding:10px;background:#313244;border-left:3px solid #f9e2af;border-radius:5px;color:#f9e2af;">' +
                'Этот раздел доступен только внутри Android-приложения (WebView-лаунчера).</div>') +
            '</div>';
        return h;
    };

    // ============================================================
    // Обработчики ввода
    // ============================================================

    SS.onInput = function (ev) {
        const t = ev.target;
        if (!t || !t.dataset) return;

        if (t.dataset.ssUser !== undefined) {
            const i = parseInt(t.dataset.ssUser, 10);
            const u = SS.state.users[i];
            if (!u) return;
            const f = t.dataset.ssField;
            if (!f) return;
            if (f === 'quota') u.quota = t.value === '' ? -1 : Number(t.value);
            else if (t.type === 'checkbox') u[f] = t.checked;
            else u[f] = t.value;
            return;
        }

        if (t.dataset.ssShare !== undefined) {
            const i = parseInt(t.dataset.ssShare, 10);
            const sh = SS.state.shares[i];
            if (!sh) return;
            if (t.dataset.ssAccess) {
                const a = t.dataset.ssAccess;
                const arr = Array.isArray(sh.access) ? sh.access.slice() : [];
                if (t.checked) { if (arr.indexOf(a) < 0) arr.push(a); }
                else { const k = arr.indexOf(a); if (k >= 0) arr.splice(k, 1); }
                sh.access = arr;
                return;
            }
            if (t.dataset.ssShareUser !== undefined) {
                const un = t.dataset.ssShareUser;
                const arr = Array.isArray(sh.users) ? sh.users.slice() : [];
                if (t.checked) { if (arr.indexOf(un) < 0) arr.push(un); }
                else { const k = arr.indexOf(un); if (k >= 0) arr.splice(k, 1); }
                sh.users = arr;
                return;
            }
            const f = t.dataset.ssField;
            if (!f) return;
            if (t.type === 'checkbox') sh[f] = t.checked;
            else sh[f] = t.value;
        }
    };

    SS.onClick = async function (ev) {
        const btn = ev.target && ev.target.closest
            ? ev.target.closest('[data-ss-action]') : null;
        if (!btn) return;

        const action = btn.getAttribute('data-ss-action');
        if (btn.disabled) return;

        if (action === 'tab') {
            SS.state.tab = btn.getAttribute('data-ss-tab') || 'users';
            SS.state.message = '';
            SS.render();
            return;
        }
        if (action === 'reload') {
            await SS.refresh();
            return;
        }
        if (action === 'save') {
            await SS.save();
            return;
        }
        if (action === 'add-user') {
            SS.state.users.push({
                name: '', password: '', admin: false, console: false,
                quota: -1, hasPassword: false, _origName: '', _new: true
            });
            SS.state.tab = 'users';
            SS.render();
            return;
        }
        if (action === 'del-user') {
            const i = parseInt(btn.getAttribute('data-ss-user'), 10);
            const u = SS.state.users[i];
            if (!u) return;
            if (u.name === currentUserName()) {
                toast('Нельзя удалить текущего администратора', 'warning');
                return;
            }
            SS.state.users.splice(i, 1);
            SS.state.shares.forEach(function (sh) {
                if (Array.isArray(sh.users)) {
                    sh.users = sh.users.filter(function (n) { return n !== u.name; });
                }
            });
            SS.render();
            return;
        }
        if (action === 'add-share') {
            let base = 'Share';
            let n = 1;
            while (SS.state.shares.some(function (s) { return s.name === base + n; })) n++;
            const me = currentUserName();
            SS.state.shares.push({
                name: base + n,
                physical: '',
                type: 'folder',
                access: ['read', 'write', 'delete'],
                anonymous: false,
                users: me ? [me] : [],
                quota: -1,
                remote: false,
                remoteUrl: '',
                remoteUser: '',
                hasRemotePass: false,
                root: false,
                originalName: base + n,
                _new: true
            });
            SS.state.tab = 'shares';
            SS.render();
            return;
        }
        if (action === 'del-share') {
            const i = parseInt(btn.getAttribute('data-ss-share'), 10);
            SS.state.shares.splice(i, 1);
            SS.render();
            return;
        }
        if (action === 'browse-share') {
            const i = parseInt(btn.getAttribute('data-ss-share'), 10);
            SS.openDirPicker(i);
            return;
        }
        if (action === 'device-disk') {
            try {
                const ok = window.AndroidBridge && window.AndroidBridge.requestFileAccess();
                toast(ok ? 'Открыты настройки доступа к файлам' : 'Не удалось открыть настройки', ok ? 'info' : 'error');
            } catch (e) { toast('Ошибка: ' + e.message, 'error'); }
            setTimeout(SS.refreshDevice, 800);
            return;
        }
        if (action === 'device-autostart') {
            try {
                const ok = window.AndroidBridge && window.AndroidBridge.openAutostartSettings();
                toast(ok ? 'Открыты настройки автозапуска' : 'Не удалось открыть настройки', ok ? 'info' : 'error');
            } catch (e) { toast('Ошибка: ' + e.message, 'error'); }
            setTimeout(SS.refreshDevice, 800);
            return;
        }
        if (action === 'device-launcher') {
            try {
                const ok = window.AndroidBridge && window.AndroidBridge.requestDefaultLauncher();
                toast(ok ? 'Открыт выбор лаунчера по умолчанию' : 'Не удалось открыть настройки', ok ? 'info' : 'error');
            } catch (e) { toast('Ошибка: ' + e.message, 'error'); }
            setTimeout(SS.refreshDevice, 800);
            return;
        }
        if (action === 'device-refresh') {
            await SS.refreshDevice();
            toast('Статус Android обновлён', 'info');
        }
    };

    // ============================================================
    // Выбор каталога
    // ============================================================

    SS.openDirPicker = function (shareIndex) {
        const win = SS._win;
        const sh = SS.state.shares[shareIndex];
        if (!win || !sh) return;
        if (sh.type && sh.type !== 'folder') {
            toast('Выбор каталога доступен только для папок', 'warning');
            return;
        }

        const old = win.bodyEl.querySelector('#ssDirPicker');
        if (old) old.remove();

        const overlay = document.createElement('div');
        overlay.id = 'ssDirPicker';
        overlay.style.cssText = 'position:absolute;inset:0;z-index:9999;background:rgba(0,0,0,.68);' +
            'display:flex;align-items:center;justify-content:center;padding:20px;';
        overlay.innerHTML =
            '<div style="width:min(780px,96%);max-height:88%;background:#1e1e2e;color:#cdd6f4;' +
            'border:1px solid #45475a;border-radius:9px;display:flex;flex-direction:column;overflow:hidden;">' +
            '<div style="padding:11px 14px;border-bottom:1px solid #313244;display:flex;justify-content:space-between;align-items:center;">' +
            '<b style="color:#89b4fa;">📁 Выбор каталога</b>' +
            '<button data-dir="close" style="background:none;border:none;color:#f38ba8;font-size:18px;cursor:pointer;">✕</button></div>' +
            '<div id="ssDirPath" style="padding:9px 14px;font-family:monospace;font-size:12px;color:#a6e3a1;border-bottom:1px solid #313244;word-break:break-all;"></div>' +
            '<div id="ssDirRoots" style="padding:9px 14px;border-bottom:1px solid #313244;"></div>' +
            '<div id="ssDirList" style="flex:1;min-height:160px;overflow:auto;padding:4px 8px;"></div>' +
            '<div id="ssDirMsg" style="padding:4px 14px;color:#f38ba8;font-size:12px;min-height:20px;"></div>' +
            '<div style="padding:10px 14px;border-top:1px solid #313244;display:flex;gap:8px;justify-content:flex-end;">' +
            '<button data-dir="up" style="padding:7px 12px;background:#585b70;color:#cdd6f4;border:none;border-radius:4px;cursor:pointer;">⬆ Вверх</button>' +
            '<button data-dir="choose" style="padding:7px 12px;background:#a6e3a1;color:#1e1e2e;border:none;border-radius:4px;cursor:pointer;font-weight:bold;" disabled>Выбрать этот каталог</button>' +
            '<button data-dir="cancel" style="padding:7px 12px;background:#585b70;color:#cdd6f4;border:none;border-radius:4px;cursor:pointer;">Отмена</button>' +
            '</div></div>';
        win.bodyEl.appendChild(overlay);

        const pathEl = overlay.querySelector('#ssDirPath');
        const rootsEl = overlay.querySelector('#ssDirRoots');
        const listEl = overlay.querySelector('#ssDirList');
        const msgEl = overlay.querySelector('#ssDirMsg');
        const upBtn = overlay.querySelector('[data-dir="up"]');
        const chooseBtn = overlay.querySelector('[data-dir="choose"]');
        let currentPath = '';
        let currentData = null;

        function close() { overlay.remove(); }

        function renderPicker(data) {
            currentData = data || {};
            currentPath = currentData.path || '';
            pathEl.textContent = currentPath || 'Корни накопителей';
            msgEl.textContent = '';
            chooseBtn.disabled = !currentPath;
            upBtn.disabled = !currentData.parent;

            rootsEl.innerHTML = '';
            const rootsTitle = document.createElement('span');
            rootsTitle.textContent = 'Накопители: ';
            rootsTitle.style.cssText = 'color:#6c7086;margin-right:6px;';
            rootsEl.appendChild(rootsTitle);
            (currentData.roots || []).forEach(function (r) {
                const b = document.createElement('button');
                b.type = 'button';
                b.textContent = (r.removable ? '🔌 ' : '💾 ') + (r.name || r.path);
                b.title = r.path;
                b.style.cssText = 'margin:2px 5px 2px 0;padding:4px 8px;background:#313244;border:1px solid #45475a;' +
                    'border-radius:4px;color:#cdd6f4;cursor:pointer;font-size:11px;';
                b.addEventListener('click', function () { browse(r.path); });
                rootsEl.appendChild(b);
            });

            listEl.innerHTML = '';
            const dirs = currentData.dirs || [];
            if (!dirs.length) {
                listEl.innerHTML = '<div style="padding:18px;color:#6c7086;text-align:center;">Подкаталогов нет</div>';
                return;
            }
            dirs.forEach(function (d) {
                const row = document.createElement('div');
                row.textContent = '📁 ' + d.name;
                row.title = d.path;
                row.style.cssText = 'padding:7px 9px;border-radius:4px;cursor:pointer;color:#cdd6f4;' +
                    'border-bottom:1px solid #232333;';
                row.addEventListener('mouseenter', function () { row.style.background = '#313244'; });
                row.addEventListener('mouseleave', function () { row.style.background = ''; });
                row.addEventListener('click', function () { browse(d.path); });
                listEl.appendChild(row);
            });
        }

        async function browse(path) {
            try {
                const url = '/api/admin/settings/fs' + (path ? ('?path=' + encodeURIComponent(path)) : '');
                const data = await api(url);
                renderPicker(data);
            } catch (e) {
                msgEl.textContent = e.message || String(e);
                if (path) {
                    // Каталог мог быть удалён/недоступен — показываем корни.
                    try {
                        const data = await api('/api/admin/settings/fs');
                        renderPicker(data);
                    } catch (e2) { /* ignore */ }
                }
            }
        }

        overlay.addEventListener('click', function (e) {
            if (e.target === overlay) { close(); return; }
            const b = e.target.closest('[data-dir]');
            if (!b) return;
            const action = b.getAttribute('data-dir');
            if (action === 'close' || action === 'cancel') close();
            else if (action === 'up' && currentData && currentData.parent) browse(currentData.parent);
            else if (action === 'choose' && currentPath) {
                sh.physical = currentPath;
                if (!sh.type) sh.type = 'folder';
                close();
                SS.render();
            }
        });

        if (sh.physical && /^\//.test(sh.physical)) browse(sh.physical);
        else browse('');
    };

    // ============================================================
    // Добавление элементов интерфейса для администратора
    // ============================================================

    SS.ensureTrayButton = function () {
        const admin = !!(FAR.isAdmin && FAR.isAdmin());
        let btn = document.getElementById('wmTrayServerSettings');
        if (!btn) {
            const tray = document.querySelector('#wmTaskbar .wm-tray');
            if (!tray) return;
            btn = document.createElement('div');
            btn.className = 'wm-tray-item';
            btn.id = 'wmTrayServerSettings';
            btn.title = 'Настройки сервера (только администратор)';
            btn.innerHTML = '🛠️ <span>Сервер</span>';
            btn.style.cursor = 'pointer';
            btn.addEventListener('click', function () {
                if (!(FAR.isAdmin && FAR.isAdmin())) {
                    toast('Доступно только администратору', 'warning');
                    return;
                }
                FAR.WM.openApp('server_settings');
            });
            const clock = document.getElementById('wmTrayClock');
            if (clock && clock.parentNode) clock.parentNode.insertBefore(btn, clock);
            else tray.appendChild(btn);
        }
        btn.style.display = admin ? '' : 'none';
    };

    SS.updateAdminControls = function () {
        const admin = !!(FAR.isAdmin && FAR.isAdmin());
        SS.ensureTrayButton();
        if (SS.state._lastAdmin !== admin) {
            SS.state._lastAdmin = admin;
            try {
                const sm = document.getElementById('wmStartMenu');
                if (sm && sm.classList.contains('open') && FAR.WM._renderStartMenu) {
                    FAR.WM._renderStartMenu('');
                }
                if (FAR.WM.state && FAR.WM.state.active && FAR.WM._renderDesktopIcons) {
                    FAR.WM._renderDesktopIcons();
                }
            } catch (e) { /* ignore */ }
        }
    };

    SS.mount = async function (win) {
        if (!(FAR.isAdmin && FAR.isAdmin())) {
            win.bodyEl.innerHTML =
                '<div style="padding:30px;color:#f38ba8;background:#1e1e2e;height:100%;box-sizing:border-box;">' +
                'Настройки сервера доступны только администратору.</div>';
            return;
        }
        SS._win = win;
        if (SS._focusHandler) {
            window.removeEventListener('focus', SS._focusHandler);
        }
        SS._focusHandler = function () {
            if (SS._win && SS.state.loaded) SS.refreshDevice();
        };
        window.addEventListener('focus', SS._focusHandler);
        win.bodyEl.style.position = 'relative';
        win.bodyEl.style.padding = '0';
        win.bodyEl.innerHTML =
            '<div id="ssRoot" style="display:flex;flex-direction:column;height:100%;min-height:0;background:#1e1e2e;color:#cdd6f4;' +
            'font-family:\'Segoe UI\',Arial,sans-serif;font-size:13px;">' +
            '<div style="display:flex;align-items:center;gap:10px;padding:10px 14px;border-bottom:1px solid #313244;flex-shrink:0;">' +
            '<div style="font-weight:700;color:#89b4fa;font-size:15px;">🛠️ Настройки сервера</div>' +
            '<div id="ssMsg" style="flex:1;font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;"></div>' +
            '<button data-ss-action="reload" style="padding:6px 11px;background:#585b70;color:#cdd6f4;border:none;border-radius:4px;cursor:pointer;">Обновить</button>' +
            '<button data-ss-action="save" style="padding:6px 11px;background:#a6e3a1;color:#1e1e2e;border:none;border-radius:4px;cursor:pointer;font-weight:bold;">Сохранить</button>' +
            '</div>' +
            '<div style="display:flex;gap:6px;padding:8px 14px;border-bottom:1px solid #313244;flex-shrink:0;">' +
            '<button data-ss-action="tab" data-ss-tab="users" style="padding:6px 11px;border:none;border-radius:4px;cursor:pointer;">👥 Пользователи</button>' +
            '<button data-ss-action="tab" data-ss-tab="shares" style="padding:6px 11px;border:none;border-radius:4px;cursor:pointer;">📁 Каталоги</button>' +
            '<button data-ss-action="tab" data-ss-tab="device" style="padding:6px 11px;border:none;border-radius:4px;cursor:pointer;">📱 Лаунчер / Android</button>' +
            '</div>' +
            '<div id="ssContent" style="flex:1;min-height:0;overflow:auto;padding:14px;"></div>' +
            '</div>';

        win.bodyEl.addEventListener('input', SS.onInput);
        win.bodyEl.addEventListener('change', SS.onInput);
        win.bodyEl.addEventListener('click', SS.onClick);

        SS.state.tab = 'users';
        SS.state.loaded = false;
        await SS.refresh();
    };

    // ============================================================
    // Регистрация WM-приложения
    // ============================================================

    FAR.WM.registerApp({
        id: 'server_settings',
        title: 'Настройки сервера',
        icon: '🛠️',
        keywords: 'сервер настройки пользователи каталоги права доступ администратор settings server users shares admin',
        adminOnly: true,
        singleton: true,
        width: 1100,
        height: 760,
        open: async function (win) {
            await SS.mount(win);
        },
        onClose: function () {
            SS._win = null;
            if (SS._focusHandler) {
                window.removeEventListener('focus', SS._focusHandler);
                SS._focusHandler = null;
            }
        }
    });
    if (FAR.WM.APP_CATEGORY_MAP) FAR.WM.APP_CATEGORY_MAP['server_settings'] = 'system';
    if (Array.isArray(FAR.WM.DESKTOP_CONDITIONAL)
            && !FAR.WM.DESKTOP_CONDITIONAL.some(function (d) { return d.id === 'server_settings'; })) {
        FAR.WM.DESKTOP_CONDITIONAL.push({ id: 'server_settings', x: 350, y: 20 });
    }

    FAR.openServerSettings = function () {
        if (!(FAR.isAdmin && FAR.isAdmin())) {
            toast('Доступно только администратору', 'warning');
            return;
        }
        FAR.WM.openApp('server_settings');
    };

    // Обновляем видимость кнопок при входе/выходе и смене подключения.
    function installHooks() {
        if (!FAR.WM || FAR.WM._serverSettingsHooked) return;
        FAR.WM._serverSettingsHooked = true;

        const origEnter = FAR.WM.enter;
        FAR.WM.enter = function () {
            const r = origEnter.apply(this, arguments);
            setTimeout(SS.updateAdminControls, 0);
            return r;
        };
        const origExit = FAR.WM.exit;
        FAR.WM.exit = function () {
            const r = origExit.apply(this, arguments);
            setTimeout(SS.updateAdminControls, 0);
            return r;
        };
        if (typeof FAR.updateAuthUI === 'function') {
            const origUpdateAuthUI = FAR.updateAuthUI;
            FAR.updateAuthUI = function () {
                const r = origUpdateAuthUI.apply(this, arguments);
                setTimeout(SS.updateAdminControls, 0);
                return r;
            };
        }
        SS.updateAdminControls();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', installHooks);
    } else {
        setTimeout(installHooks, 0);
    }
})();
