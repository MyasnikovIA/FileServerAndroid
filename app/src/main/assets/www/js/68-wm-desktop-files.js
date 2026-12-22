// ============================================================
// 68-wm-desktop-files.js — рабочий стол как реальная папка.
//
// Делает рабочий стол настоящей папкой «Desktop» (share в config.json,
// физически /sdcard/FileServerAndroid/Desktop):
//
//   • отображает файлы / папки / ярлыки, лежащие в папке Desktop,
//     как иконки рабочего стола (рядом с ярлыками приложений);
//   • запоминает положение каждой иконки (localStorage);
//   • создание папок на рабочем столе;
//   • копирование файлов на рабочий стол;
//   • создание ярлыков (Windows-стиль) на рабочем столе и в каталогах;
//   • открытие ярлыков (app / file / folder / url).
//
// Ярлык — это обычный файл с расширением «.desktop», внутри JSON:
//   { "fsShortcut":1, "kind":"app|file|folder|url",
//     "target":"...", "label":"...", "icon":"..." }
//
// Модуль только НАРАЩИВАЕТ существующие функции (обёртки), ничего
// не ломая из 43-wm-desktop.js / 46-wm-explorer.js.
// ============================================================

(function () {
    if (!window.FAR || !window.FAR.WM) return;
    if (FAR.WM.DesktopFiles) return; // уже установлен

    var DF = {};
    var SHARE = 'Desktop';
    var SHORTCUT_EXT = '.desktop';
    var LS_POS = 'filebd_wm_desktop_file_pos';

    // ---------------------------------------------------------
    // Вспомогательные
    // ---------------------------------------------------------

    function getDb() {
        var s = FAR.side && FAR.side.left;
        return (s && s.db) ? s.db : null;
    }

    function norm(p) { return FAR.normPath(p || ''); }

    function isShortcutName(n) {
        n = String(n || '').toLowerCase();
        return n.length > SHORTCUT_EXT.length && n.slice(-SHORTCUT_EXT.length) === SHORTCUT_EXT;
    }

    function fileEmoji(name, isFolder) {
        if (isFolder) return '📁';
        var ext = String(name || '').split('.').pop().toLowerCase();
        var map = {
            png:'🖼', jpg:'🖼', jpeg:'🖼', gif:'🖼', webp:'🖼', svg:'🖼', bmp:'🖼', ico:'🖼', avif:'🖼',
            mp3:'🎵', m4a:'🎵', wav:'🎵', flac:'🎵', ogg:'🎵', opus:'🎵', aac:'🎵',
            mp4:'🎬', mkv:'🎬', webm:'🎬', mov:'🎬', avi:'🎬', ts:'🎬',
            pdf:'📕', txt:'📄', md:'📄', log:'📄', json:'📄', js:'📄', mjs:'📄',
            html:'🌐', htm:'🌐', css:'📄', xml:'📄', csv:'📄',
            zip:'🗜', rar:'🗜', '7z':'🗜', tar:'🗜', gz:'🗜',
            apk:'📱', gcode:'🛠', lbrn2:'🖼', p12:'🔑'
        };
        return map[ext] || '📄';
    }

    function toBase64(str) {
        var bytes = new TextEncoder().encode(str);
        var bin = '';
        for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
        return btoa(bin);
    }

    // ---------------------------------------------------------
    // Позиции файлов/ярлыков (localStorage: name -> {x,y})
    // ---------------------------------------------------------

    function loadPos() {
        try {
            var raw = localStorage.getItem(LS_POS);
            if (!raw) return {};
            var o = JSON.parse(raw);
            return (o && typeof o === 'object') ? o : {};
        } catch (e) { return {}; }
    }

    function savePos(map) {
        try { localStorage.setItem(LS_POS, JSON.stringify(map)); } catch (e) {}
    }

    // ---------------------------------------------------------
    // Список содержимого папки Desktop
    // ---------------------------------------------------------

    DF.list = async function () {
        var d = getDb();
        if (!d) return [];
        try {
            var res = await d._fetchWithRetry(d._url('/api/list', { path: SHARE, recursive: 0 }));
            if (!res.ok) return [];
            var data = await res.json();
            var entries = data.entries || [];
            return entries.map(function (e) {
                var p = norm(e.path);
                var nm = e.name || (p ? p.split('/').pop() : '');
                return {
                    path: p,
                    name: nm,
                    isFolder: !!e.isFolder,
                    size: e.size || 0,
                    mtime: e.mtime || 0,
                    isShortcut: !e.isFolder && isShortcutName(nm)
                };
            });
        } catch (e) {
            return [];
        }
    };

    // ---------------------------------------------------------
    // Автопозиция для новой иконки
    // ---------------------------------------------------------

    function autoPlace(occupied) {
        var used = {};
        occupied.forEach(function (p) {
            used[Math.round(p.x) + ',' + Math.round(p.y)] = 1;
        });
        var x = 460, y = 20, step = 108, maxY = 760;
        while (used[x + ',' + y]) {
            y += step;
            if (y > maxY) { y = 20; x += step; }
        }
        return { x: x, y: y };
    }

    // ---------------------------------------------------------
    // Чтение / запись ярлыка (.desktop)
    // ---------------------------------------------------------

    DF.readShortcut = async function (item) {
        var d = getDb();
        if (!d) throw new Error('Нет подключения к серверу');
        var id = 'f:' + encodeURIComponent(norm(item.path));
        var text = await d.getAttachment(id, 'b', { binary: false });
        if (typeof text !== 'string') {
            if (text && typeof text.text === 'function') text = await text.text();
            else throw new Error('Не удалось прочитать ярлык');
        }
        var obj = JSON.parse(text);
        if (!obj || obj.fsShortcut !== 1) throw new Error('Файл не является ярлыком');
        return obj;
    };

    DF.writeShortcut = async function (name, obj) {
        var d = getDb();
        if (!d) throw new Error('Нет подключения к серверу');
        obj.fsShortcut = 1;
        var path = SHARE + '/' + name;
        var json = JSON.stringify(obj);
        await d.put({
            _id: 'f:' + encodeURIComponent(path),
            type: 'file',
            path: path,
            name: name,
            contentType: 'application/json',
            _attachments: { b: { content_type: 'application/json', data: toBase64(json) } }
        });
        return path;
    };

    // ---------------------------------------------------------
    // Операции
    // ---------------------------------------------------------

    DF.createFolder = async function (name) {
        name = (name || '').trim();
        if (!name) return;
        var d = getDb();
        if (!d) { FAR.toast('Нет подключения', 'warning'); return; }
        var path = norm(SHARE + '/' + name);
        await d.put({ _id: 'd:' + encodeURIComponent(path), type: 'folder', path: path, name: name, mtime: Date.now() });
        FAR.toast('Папка "' + name + '" создана', 'success');
        DF.refresh();
    };

    DF.copyToDesktop = async function (srcPath) {
        var d = getDb();
        if (!d) { FAR.toast('Нет подключения', 'warning'); return; }
        srcPath = norm(srcPath);
        if (!srcPath) return;
        var name = srcPath.split('/').pop();
        var dst = SHARE + '/' + name;
        var res = await d._fetchWithRetry(d._url('/api/copy', { from: srcPath, to: dst }), { method: 'POST' });
        if (!res.ok) {
            var msg = await FAR.FsClient._errorFromResponse(res);
            throw new Error(msg);
        }
        FAR.toast('Скопировано на рабочий стол', 'success');
        DF.refresh();
    };

    // Создать ярлык на item: в той же папке, что и item (Windows-стиль).
    // Если item — корень шары (нет родительской папки) — кладём на рабочий стол.
    DF.createShortcutForItem = async function (item) {
        var kind = item.isFolder ? 'folder' : 'file';
        var target = norm(item.path);
        var d = getDb();
        if (!d) { FAR.toast('Нет подключения', 'warning'); return; }

        var parts = target.split('/');
        var dir = parts.length > 1 ? parts.slice(0, -1).join('/') : '';
        var nm = (item.name || parts[parts.length - 1]) + ' — ярлык' + SHORTCUT_EXT;

        var obj = {
            kind: kind,
            target: target,
            label: item.name || target,
            icon: item.isFolder ? '📁' : fileEmoji(item.name, false)
        };

        var scPath;
        var onDesktop = false;
        if (dir) {
            scPath = dir + '/' + nm;
        } else {
            onDesktop = true;
            scPath = SHARE + '/' + nm;
        }

        obj.fsShortcut = 1;
        var json = JSON.stringify(obj);

        await d.put({
            _id: 'f:' + encodeURIComponent(norm(scPath)),
            type: 'file',
            path: norm(scPath),
            name: nm,
            contentType: 'application/json',
            _attachments: { b: { content_type: 'application/json', data: toBase64(json) } }
        });
        FAR.toast('Ярлык создан', 'success');
        // обновить проводник текущей панели, если она в этой папке
        try { if (FAR.reloadPanel) FAR.reloadPanel(FAR.activePanel); } catch (e) {}
        if (onDesktop || dir === SHARE) DF.refresh();
    };

    // ---------------------------------------------------------
    // Запуск цели ярлыка
    // ---------------------------------------------------------

    DF._openFolder = async function (p) {
        var side = FAR.activePanel || 'left';
        FAR.activePanel = side;
        try {
            await FAR.loadFilesForSide(side, { path: norm(p), silent: true });
            FAR.renderPanel(side);
            FAR.WM.openApp('explorer', { props: { side: side } });
        } catch (e) {
            FAR.toast('Не удалось открыть папку: ' + e.message, 'error');
        }
    };

    DF._openUrl = function (u) {
        if (!u) return;
        if (window.AndroidBridge && typeof window.AndroidBridge.openInAppBrowser === 'function') {
            try { window.AndroidBridge.openInAppBrowser(u); return; } catch (e) {}
        }
        if (window.AndroidBridge && typeof window.AndroidBridge.openExternalUrl === 'function') {
            try { window.AndroidBridge.openExternalUrl(u); return; } catch (e) {}
        }
        window.open(u, '_blank', 'noopener');
    };

    DF.launchShortcut = async function (item) {
        var sc = await DF.readShortcut(item);
        switch (sc.kind) {
            case 'app': {
                var app = FAR.WM.getApp(sc.target);
                if (app) { FAR.WM._invokeApp(app); }
                else FAR.toast('Приложение не найдено: ' + sc.target, 'error');
                break;
            }
            case 'file': {
                var side = FAR.activePanel || 'left';
                var p = norm(sc.target);
                var fileItem = {
                    _id: 'f:' + encodeURIComponent(p),
                    path: p,
                    name: p.split('/').pop(),
                    isFolder: false
                };
                await FAR.openFile(fileItem, side);
                break;
            }
            case 'folder':
                DF._openFolder(sc.target);
                break;
            case 'url':
                DF._openUrl(sc.target);
                break;
            default:
                FAR.toast('Неизвестный тип ярлыка', 'error');
        }
    };

    // ---------------------------------------------------------
    // Диалог создания ярлыка (WM-окно)
    // ---------------------------------------------------------

    DF.openShortcutDialog = function (presetTarget) {
        var win = FAR.WM.openWindow({
            title: 'Создать ярлык',
            icon: '🔗',
            width: 460,
            height: 500,
            appId: 'desktop-new-shortcut',
            modal: true
        });
        win.bodyEl.innerHTML =
            '<div style="padding:16px;background:#1e1e2e;color:#cdd6f4;height:100%;box-sizing:border-box;overflow:auto;display:flex;flex-direction:column;gap:10px;">' +
            '<label style="font-size:12px;color:#a6adc8;">Имя ярлыка' +
            '<input data-r="name" type="text" style="width:100%;margin-top:4px;padding:8px;background:#313244;border:1px solid #45475a;border-radius:5px;color:#cdd6f4;"></label>' +
            '<label style="font-size:12px;color:#a6adc8;">Тип' +
            '<select data-r="kind" style="width:100%;margin-top:4px;padding:8px;background:#313244;border:1px solid #45475a;border-radius:5px;color:#cdd6f4;">' +
            '<option value="app">Приложение</option>' +
            '<option value="file">Файл</option>' +
            '<option value="folder">Папка</option>' +
            '<option value="url">Ссылка (URL)</option>' +
            '</select></label>' +
            '<div data-r="appBox">' +
            '<label style="font-size:12px;color:#a6adc8;">Приложение' +
            '<select data-r="app" style="width:100%;margin-top:4px;padding:8px;background:#313244;border:1px solid #45475a;border-radius:5px;color:#cdd6f4;"></select></label>' +
            '</div>' +
            '<div data-r="targetBox" style="display:none;">' +
            '<div data-r="targetLabel" style="font-size:12px;color:#a6adc8;margin-bottom:4px;">Цель</div>' +
            '<input data-r="target" type="text" style="width:100%;padding:8px;background:#313244;border:1px solid #45475a;border-radius:5px;color:#cdd6f4;font-family:monospace;">' +
            '</div>' +
            '<div data-r="err" style="color:#f38ba8;font-size:12px;min-height:16px;"></div>' +
            '<div style="display:flex;justify-content:flex-end;gap:8px;margin-top:auto;">' +
            '<button data-r="cancel" style="padding:8px 16px;background:#585b70;color:#cdd6f4;border:none;border-radius:5px;cursor:pointer;">Отмена</button>' +
            '<button data-r="ok" style="padding:8px 16px;background:#a6e3a1;color:#1e1e2e;border:none;border-radius:5px;cursor:pointer;font-weight:bold;">Создать</button>' +
            '</div></div>';

        var nameEl = win.bodyEl.querySelector('[data-r="name"]');
        var kindEl = win.bodyEl.querySelector('[data-r="kind"]');
        var appSel = win.bodyEl.querySelector('[data-r="app"]');
        var appBox = win.bodyEl.querySelector('[data-r="appBox"]');
        var targetBox = win.bodyEl.querySelector('[data-r="targetBox"]');
        var targetLabel = win.bodyEl.querySelector('[data-r="targetLabel"]');
        var targetEl = win.bodyEl.querySelector('[data-r="target"]');
        var errEl = win.bodyEl.querySelector('[data-r="err"]');

        // заполнить список приложений
        var apps = FAR.WM.getApps().filter(function (a) { return a && a.id; });
        apps.forEach(function (a) {
            var o = document.createElement('option');
            o.value = a.id; o.textContent = a.title || a.id;
            appSel.appendChild(o);
        });

        function syncTargetUI() {
            var k = kindEl.value;
            appBox.style.display = (k === 'app') ? 'block' : 'none';
            targetBox.style.display = (k === 'app') ? 'none' : 'block';
            if (k === 'file') targetLabel.textContent = 'Путь к файлу (например: UsersDir/photo.jpg)';
            else if (k === 'folder') targetLabel.textContent = 'Путь к папке (например: UsersDir/Music)';
            else targetLabel.textContent = 'URL (например: https://example.com)';
        }
        kindEl.addEventListener('change', syncTargetUI);

        if (presetTarget) {
            if (presetTarget.kind === 'file' || presetTarget.kind === 'folder') {
                kindEl.value = presetTarget.kind;
                targetEl.value = presetTarget.target;
            }
            nameEl.value = (presetTarget.label || '') + ' — ярлык';
        }
        syncTargetUI();

        win.bodyEl.querySelector('[data-r="cancel"]').onclick = function () { FAR.WM.closeWindow(win.id); };

        win.bodyEl.querySelector('[data-r="ok"]').onclick = async function () {
            var k = kindEl.value;
            var name = nameEl.value.trim();
            var target = (k === 'app') ? appSel.value : targetEl.value.trim();
            var label = name;

            if (!name) { errEl.textContent = 'Укажите имя'; return; }
            if (k !== 'app' && !target) { errEl.textContent = 'Укажите цель'; return; }
            if (!/\.desktop$/i.test(name)) name += SHORTCUT_EXT;

            var obj = {
                kind: k,
                target: target,
                label: label,
                icon: (k === 'app') ? (FAR.WM.getApp(target) ? (FAR.WM.getApp(target).icon || '📦') : '📦')
                     : (k === 'folder' ? '📁' : (k === 'url' ? '🌐' : '📄'))
            };
            try {
                await DF.writeShortcut(name, obj);
                FAR.WM.closeWindow(win.id);
                DF.refresh();
            } catch (e) {
                errEl.textContent = 'Ошибка: ' + e.message;
            }
        };
    };

    // ---------------------------------------------------------
    // Рендер иконок файлов/папок/ярлыков (дополняет иконки приложений)
    // ---------------------------------------------------------

    function bindIconInteractions(el, entry) {
        // Двойной клик — открыть
        el.addEventListener('dblclick', function () {
            if (entry.isFolder) { DF._openFolder(entry.path); return; }
            if (entry.isShortcut) { DF.launchShortcut(entry).catch(function (e) { FAR.toast('Ошибка ярлыка: ' + e.message, 'error'); }); return; }
            var side = FAR.activePanel || 'left';
            var fileItem = { _id: 'f:' + encodeURIComponent(entry.path), path: entry.path, name: entry.name, isFolder: false };
            FAR.openFile(fileItem, side).catch(function (e) { FAR.toast('Ошибка: ' + e.message, 'error'); });
        });

        // Правая кнопка мыши — контекстное меню
        el.addEventListener('contextmenu', function (e) {
            e.preventDefault(); e.stopPropagation();
            DF._showFileCtxMenu(e.clientX, e.clientY, entry);
        });

        // Перетаскивание + long-press контекстное меню
        el.addEventListener('pointerdown', function (e) {
            if (e.button !== 0 && e.pointerType === 'mouse') return;
            e.stopPropagation();
            document.querySelectorAll('.wm-desktop-icon.selected').forEach(function (x) { x.classList.remove('selected'); });
            el.classList.add('selected');

            var startX = e.clientX, startY = e.clientY;
            var origLeft = parseInt(el.style.left, 10) || 0;
            var origTop = parseInt(el.style.top, 10) || 0;
            var moved = false, longPress = false;

            var timer = setTimeout(function () {
                longPress = true;
                DF._showFileCtxMenu(startX, startY, entry);
                if (navigator.vibrate) { try { navigator.vibrate(30); } catch (err) {} }
            }, 500);

            var onMove = function (ev) {
                if (longPress) return;
                var dx = ev.clientX - startX, dy = ev.clientY - startY;
                if (!moved && (Math.abs(dx) > 5 || Math.abs(dy) > 5)) {
                    clearTimeout(timer); moved = true; el.classList.add('dragging');
                }
                if (!moved) return;
                el.style.left = Math.max(0, origLeft + dx) + 'px';
                el.style.top = Math.max(0, origTop + dy) + 'px';
            };
            var onUp = function () {
                clearTimeout(timer);
                document.removeEventListener('pointermove', onMove);
                document.removeEventListener('pointerup', onUp);
                el.classList.remove('dragging');
                if (longPress) return;
                if (moved) {
                    var map = loadPos();
                    if (!map[entry.name]) map[entry.name] = {};
                    map[entry.name].x = parseInt(el.style.left, 10) || 0;
                    map[entry.name].y = parseInt(el.style.top, 10) || 0;
                    savePos(map);
                }
            };
            document.addEventListener('pointermove', onMove);
            document.addEventListener('pointerup', onUp);
        });
    }

    DF._appendFiles = async function () {
        var container = document.getElementById('wmDesktopIcons');
        if (!container) return;
        var d = getDb();
        if (!d) return;

        var files = await DF.list();
        var map = loadPos();

        // занятые позиции: приложения + уже размещённые файлы
        var occupied = [];
        var appLayout = (typeof FAR.WM._loadDesktopIcons === 'function')
            ? (FAR.WM._loadDesktopIcons() || []) : [];
        appLayout.forEach(function (e) { occupied.push({ x: e.x || 0, y: e.y || 0 }); });
        Object.keys(map).forEach(function (k) {
            if (map[k]) occupied.push({ x: map[k].x || 0, y: map[k].y || 0 });
        });

        var changed = false;
        files.forEach(function (f) {
            if (!map[f.name]) {
                map[f.name] = autoPlace(occupied);
                occupied.push(map[f.name]);
                changed = true;
            }
        });
        if (changed) savePos(map);

        // очистить старые позиции для удалённых файлов
        var names = {};
        files.forEach(function (f) { names[f.name] = 1; });
        var cleaned = false;
        Object.keys(map).forEach(function (k) {
            if (!names[k]) { delete map[k]; cleaned = true; }
        });
        if (cleaned) savePos(map);

        files.forEach(function (f) {
            var pos = map[f.name] || { x: 20, y: 20 };
            var el = document.createElement('div');
            el.className = 'wm-desktop-icon';
            el.style.left = pos.x + 'px';
            el.style.top = pos.y + 'px';
            el.dataset.filePath = f.path;

            var emoji = f.isShortcut ? (f.isFolder ? '📁' : '🔗') : fileEmoji(f.name, f.isFolder);
            var badge = f.isShortcut ? '<span style="position:absolute;right:2px;bottom:2px;font-size:14px;line-height:1;filter:drop-shadow(0 0 2px #000);">↗</span>' : '';

            el.innerHTML =
                '<span class="wm-di-emoji" style="position:relative;">' + emoji + badge + '</span>' +
                '<span class="wm-di-label">' + FAR.escapeHtml(f.name) + '</span>';

            bindIconInteractions(el, f);
            container.appendChild(el);
        });
    };

    DF.refresh = function () {
        if (typeof FAR.WM._renderDesktopIcons === 'function') {
            try { FAR.WM._renderDesktopIcons(); } catch (e) {}
        }
    };

    // ---------------------------------------------------------
    // Контекстное меню иконки файла/папки/ярлыка
    // ---------------------------------------------------------

    DF._showFileCtxMenu = function (x, y, entry) {
        var menu = document.getElementById('wmContextMenu');
        if (!menu) return;
        menu.innerHTML = '';

        if (entry.isFolder) {
            FAR.WM._addCtxItem(menu, '📂 Открыть', function () { DF._openFolder(entry.path); });
        } else if (entry.isShortcut) {
            FAR.WM._addCtxItem(menu, '🔗 Открыть', function () { DF.launchShortcut(entry).catch(function (e) { FAR.toast('Ошибка: ' + e.message, 'error'); }); });
        } else {
            FAR.WM._addCtxItem(menu, '📄 Открыть', function () {
                var side = FAR.activePanel || 'left';
                FAR.openFile({ _id: 'f:' + encodeURIComponent(entry.path), path: entry.path, name: entry.name, isFolder: false }, side);
            });
        }
        FAR.WM._addCtxItem(menu, '🔗 Создать ярлык', function () {
            DF.createShortcutForItem(entry).catch(function (e) { FAR.toast('Ошибка: ' + e.message, 'error'); });
        });
        FAR.WM._addCtxSep(menu);
        FAR.WM._addCtxItem(menu, '🗑 Удалить', function () {
            DF.deleteEntry(entry);
        });

        FAR.WM._positionContextMenu(menu, x, y);
    };

    DF.deleteEntry = async function (entry) {
        var d = getDb();
        if (!d) { FAR.toast('Нет подключения', 'warning'); return; }
        var id = (entry.isFolder ? 'd:' : 'f:') + encodeURIComponent(entry.path);
        try {
            await d.remove(id);
            FAR.toast('Удалено', 'success');
            DF.refresh();
        } catch (e) {
            FAR.toast('Ошибка удаления: ' + e.message, 'error');
        }
    };

    // ---------------------------------------------------------
    // Обёртки: рендер + контекстное меню рабочего стола
    // ---------------------------------------------------------

    var origRenderDesktop = FAR.WM._renderDesktopIcons;
    FAR.WM._renderDesktopIcons = function () {
        if (origRenderDesktop) origRenderDesktop.call(FAR.WM);
        DF._appendFiles();
    };

    var origDesktopCtx = FAR.WM._showDesktopContextMenu;
    FAR.WM._showDesktopContextMenu = function (x, y) {
        if (origDesktopCtx) origDesktopCtx.call(FAR.WM, x, y);
        var menu = document.getElementById('wmContextMenu');
        if (!menu) return;

        // вставить пункты создания в начало меню
        var first = menu.firstChild;
        function prepend(el) { menu.insertBefore(el, first); }

        var sepTop = document.createElement('div');
        sepTop.className = 'wm-ctx-sep';

        var newFolder = document.createElement('div');
        newFolder.className = 'wm-ctx-item';
        newFolder.textContent = '📁 Создать папку';
        newFolder.addEventListener('click', function () {
            FAR.WM._hideContextMenu();
            var name = prompt('Имя папки:');
            if (name && name.trim()) DF.createFolder(name.trim()).catch(function (e) { FAR.toast('Ошибка: ' + e.message, 'error'); });
        });

        var newShortcut = document.createElement('div');
        newShortcut.className = 'wm-ctx-item';
        newShortcut.textContent = '🔗 Создать ярлык…';
        newShortcut.addEventListener('click', function () {
            FAR.WM._hideContextMenu();
            DF.openShortcutDialog();
        });

        prepend(sepTop);
        prepend(newShortcut);
        prepend(newFolder);

        FAR.WM._positionContextMenu(menu, x, y);
    };

    // ---------------------------------------------------------
    // Обёртка: контекстное меню проводника — добавить пункты
    // ---------------------------------------------------------

    function getSelectedItem(side) {
        var c = FAR.side[side];
        if (!c || !c.selectedIdx || c.selectedIdx.size === 0) return null;
        var idx = Array.from(c.selectedIdx).sort(function (a, b) { return a - b; })[0];
        return (c.files || [])[idx] || null;
    }

    var origExplorerCtx = FAR.WM._showExplorerContextMenu;
    FAR.WM._showExplorerContextMenu = function (x, y, win, side) {
        if (origExplorerCtx) origExplorerCtx.call(FAR.WM, x, y, win, side);
        var menu = document.getElementById('wmContextMenu');
        if (!menu) return;

        var item = getSelectedItem(side);
        if (!item) { FAR.WM._positionContextMenu(menu, x, y); return; }

        var sep = document.createElement('div');
        sep.className = 'wm-ctx-sep';
        menu.appendChild(sep);

        var mkShortcut = document.createElement('div');
        mkShortcut.className = 'wm-ctx-item';
        mkShortcut.textContent = '🔗 Создать ярлык';
        mkShortcut.addEventListener('click', function () {
            FAR.WM._hideContextMenu();
            DF.createShortcutForItem(item).catch(function (e) { FAR.toast('Ошибка: ' + e.message, 'error'); });
        });
        menu.appendChild(mkShortcut);

        if (!item.isFolder) {
            var copyToDesktop = document.createElement('div');
            copyToDesktop.className = 'wm-ctx-item';
            copyToDesktop.textContent = '🖥 Копировать на рабочий стол';
            copyToDesktop.addEventListener('click', function () {
                FAR.WM._hideContextMenu();
                DF.copyToDesktop(item.path).catch(function (e) { FAR.toast('Ошибка: ' + e.message, 'error'); });
            });
            menu.appendChild(copyToDesktop);
        }

        FAR.WM._positionContextMenu(menu, x, y);
    };

    // ---------------------------------------------------------
    // Обёртка openFile: разрешение .desktop-ярлыков
    // ---------------------------------------------------------

    var origOpenFile = FAR.openFile;
    FAR.openFile = async function (item, side, index) {
        if (item && item.name && isShortcutName(item.name)) {
            try {
                await DF.launchShortcut(item);
                return;
            } catch (e) {
                console.warn('[DesktopFiles] ярлык не распознан, открываю как текст:', e);
            }
        }
        return origOpenFile.apply(this, arguments);
    };

    // ---------------------------------------------------------
    // Перерендер при входе в WM (уже обрабатывается через enter,
    // но на случай повторного входа).
    // ---------------------------------------------------------
    var origEnter = FAR.WM.enter;
    FAR.WM.enter = function () {
        if (origEnter) origEnter.apply(this, arguments);
        setTimeout(function () { DF._appendFiles(); }, 200);
    };

    // Правая кнопка мыши на пустом месте рабочего стола →
    // контекстное меню (Windows-стиль, для Chrome на ПК).
    document.addEventListener('contextmenu', function (e) {
        if (!e.target || !e.target.closest) return;
        if (!e.target.closest('#wmDesktop')) return;
        if (e.target.closest('.wm-window') || e.target.closest('.wm-desktop-icon')) return;
        e.preventDefault();
        e.stopPropagation();
        if (typeof FAR.WM._showDesktopContextMenu === 'function') {
            FAR.WM._showDesktopContextMenu(e.clientX, e.clientY);
        }
    });

    FAR.WM.DesktopFiles = DF;
})();
