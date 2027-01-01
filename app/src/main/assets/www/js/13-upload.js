// ============================================================
// Загрузка файлов и папок в текущую директорию панели.
// ============================================================
//
// Каждый вызов uploadFilesToPath создаёт СВОЙ инстанс прогресса —
// параллельные загрузки не конфликтуют.
//
// ВАЖНО: файлы записываются ОДНИМ запросом PUT /api/write
// (FsClient.putAttachment). Атомарность: либо файл создан
// полностью, либо не создан вовсе.

FAR.uploadFilesToPath = async function(files, targetPath) {
    if (!FAR.ensureDb()) return { ok: 0, err: 0 };
    if (!files.length) return { ok: 0, err: 0 };

    const side = FAR.activePanel;
    const ctx = FAR.side[side];
    if (!ctx || !ctx.db) { FAR.toast('Панель не подключена', 'warning'); return { ok: 0, err: 0 }; }

    const baseTarget = FAR.normPath(targetPath);
    const targetName = baseTarget === '' ? 'корень' : baseTarget;

    const foldersToCreate = new Set();
    for (const f of files) {
        const rel = FAR.normPath(f.relativePath || '');
        if (!rel) continue;
        const parts = rel.split('/').filter(Boolean);
        let acc = '';
        for (const p of parts) { acc = acc ? acc + '/' + p : p; foldersToCreate.add(acc); }
    }

    const totalSteps = foldersToCreate.size + files.length;

    const prog = FAR.startProgress(
        '📤',
        `Загрузка ${files.length} файлов${foldersToCreate.size ? ` + ${foldersToCreate.size} папок` : ''} в "${targetName}"`,
        totalSteps,
        function() {}
    );

    await FAR._nextPaint();

    let ok = 0, foldersOk = 0, err = 0, step = 0;
    // Папки, которые не удалось создать с первого раза. Повторим их
    // после загрузки файлов: сервер сам создаёт родительские каталоги
    // при /api/write, поэтому в большинстве случаев папка уже появится.
    const pendingFolders = [];

    // 1. Создание папок (сначала родительские — сортировка по длине пути).
    // ВАЖНО: mkdir идемпотентна, поэтому предварительный GET /api/stat
    // не нужен. Лишний stat-запрос не только удваивал число запросов,
    // но и ронял всю загрузку папок при сетевой ошибке проверки.
    const sortedFolders = Array.from(foldersToCreate).sort((a, b) => a.length - b.length);
    for (const relFolder of sortedFolders) {
        if (prog.state.cancelled) break;
        step++;
        const fullPath = FAR.normPath(baseTarget === '' ? relFolder : baseTarget + '/' + relFolder);
        const docId = 'd:' + encodeURIComponent(fullPath);
        const folderName = relFolder.split('/').pop();
        prog.update(step - 1, totalSteps, `📁 ${fullPath}`, err);

        const doc = { _id: docId, type: 'folder', path: fullPath, name: folderName, mtime: Date.now() };
        try {
            await ctx.db.put(doc);
            foldersOk++;
            prog.log(`📁 ✅ ${fullPath}`, 'ok');
        } catch (e) {
            pendingFolders.push({ fullPath: fullPath, doc: doc });
            prog.log(`📁 ⏳ ${fullPath}: ${e.message} — повторим после загрузки файлов`, 'warn');
        }
        prog.update(step, totalSteps, `📁 ${fullPath}`, err);
    }

    // 2. Загрузка файлов — одним запросом через putAttachment
    for (let i = 0; i < files.length; i++) {
        if (prog.state.cancelled) break;
        const f = files[i]; step++;
        const rel = FAR.normPath(f.relativePath || '');
        const parts = [];
        if (baseTarget) parts.push(baseTarget);
        if (rel) parts.push(rel);
        parts.push(f.name);
        const cleanPath = FAR.normPath(parts.filter(Boolean).join('/'));
        prog.update(step - 1, totalSteps, cleanPath, err);
        prog.log(`↑ ${cleanPath} (${FAR.formatSize(f.blob.size)})`, 'info');

        try {
            const contentType = f.contentType || f.blob.type || 'application/octet-stream';
            const docId = 'f:' + encodeURIComponent(cleanPath);
            await ctx.db.putAttachment(docId, 'b', null, f.blob, contentType);
            ok++;
            prog.log(`✅ ${cleanPath}`, 'ok');
        } catch (e) {
            err++;
            prog.log(`❌ ${f.name}: ${e.message}`, 'err');
        }
        prog.update(step, totalSteps, cleanPath, err);
    }

    // 3. Повторно создаём папки, которые не удалось создать сразу.
    // Если файлы уже были загружены, сервер мог создать эти каталоги
    // сам — тогда повторный mkdir просто вернёт 200.
    for (const item of pendingFolders) {
        if (prog.state.cancelled) break;
        try {
            await ctx.db.put(item.doc);
            foldersOk++;
            prog.log(`📁 ✅ ${item.fullPath}`, 'ok');
        } catch (e) {
            err++;
            prog.log(`📁 ❌ ${item.fullPath}: ${e.message}`, 'err');
        }
    }

    prog.finish(err);
    prog.log(`━━━ Готово: ${ok} файлов, ${foldersOk} папок, ${err} ошибок`, err === 0 ? 'ok' : 'err');

    await FAR.reloadPanel(side);
    FAR.setStatus(`✅ Загружено: ${ok} файлов, ${foldersOk} папок, ${err} ошибок`);
    FAR.toast(`Загружено ${ok} файлов, ${foldersOk} папок, ${err} ошибок`, err === 0 ? 'success' : 'error');
    return { ok, err };
};

FAR.uploadFile = function() {
    if (!FAR.ensureDb()) return;
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.onchange = async function(e) {
        const files = Array.from(e.target.files);
        if (!files.length) return;
        const side = FAR.activePanel;
        const ctx = FAR.side[side];
        const targetPath = ctx ? ctx.path : '/';
        const converted = files.map(function(f) {
            return {
                name: f.name, blob: f,
                contentType: f.type || 'application/octet-stream',
                relativePath: ''
            };
        });
        await FAR.uploadFilesToPath(converted, targetPath);
    };
    input.click();
};
