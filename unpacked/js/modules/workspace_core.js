// --- addToRecentFolders.js ---
async function addToRecentFolders(handle) {
    const folders = getRecentFolders();
    const existingIdx = folders.findIndex(f => entryMatchesHandle(f, handle));
    const prev = existingIdx !== -1 ? folders[existingIdx] : null;
    let entry;
    if (handle.isWebDAV) {
        entry = {
            name: handle.name,
            type: 'webdav',
            url: handle.url,
            webdavPath: handle.path,
            auth: handle.auth,
            lastAccessed: Date.now()
        };
    } else {
        entry = { name: handle.name, lastAccessed: Date.now() };
    }
    if (prev && prev.id) entry.id = prev.id;
    const storageKey = handle._storageKey || (prev && prev.storageKey);
    if (storageKey) entry.storageKey = storageKey;
    if (existingIdx !== -1) folders.splice(existingIdx, 1);
    folders.unshift(entry);
    saveRecentFolders(folders);
    if (!handle.isWebDAV && !handle.isVirtual) {
        await saveRecentHandleToDB(handle.name, handle);
    }
    renderRecentFoldersList();
}

// --- AST_EXPORTS_START ---
window.addToRecentFolders = addToRecentFolders;
// --- AST_EXPORTS_END ---

// --- closeWorkspace.js ---
function closeWorkspace() {
    if (!rootHandle) return;
    const wasReadOnly = !!window.isWorkspaceReadOnly?.();

    if (isAnySessionRunning()) {
        for (const s of Object.values(state.sessions)) {
            if (s._gen && (s._gen.isRunning || s._gen.compressionInFlight)) {
                abortGeneration({ showResumeUI: false, sessionId: s.id, discard: true });
            }
        }
    }
    window.subagentsCore?.clearAllSubagents?.('Workspace closed');

    if (typeof closeWebDAVEvents === 'function') closeWebDAVEvents();
    if (rootHandle.isVirtual) vfsFlush(rootHandle);
    if (!wasReadOnly && rootHandle.isWebDAV && typeof AppConfig !== 'undefined' && AppConfig.get('webdav-sync-agent') !== 'true') {
        const wsKey = wsStorageName(rootHandle);
        try {
            if (AppConfig._data) window.lsSafeSet(`app_config_${wsKey}`, JSON.stringify(AppConfig._data));
            if (typeof MODEL_PROVIDERS !== 'undefined') window.lsSafeSet(`models_${wsKey}`, JSON.stringify({ version: MODELS_SCHEMA_VERSION, providers: MODEL_PROVIDERS, defaults: (typeof MODEL_DEFAULTS !== 'undefined' ? MODEL_DEFAULTS : {}) }));
            if (typeof MODE_PROMPTS !== 'undefined') window.lsSafeSet(`mode_prompts_${wsKey}`, JSON.stringify(MODE_PROMPTS));
            if (typeof getWorkspaceToolsConfig === 'function') {
                const cfg = getWorkspaceToolsConfig();
                if (cfg) window.lsSafeSet(`tools_config_${wsKey}`, JSON.stringify(cfg));
            }
            if (typeof getWorkspaceViewersConfig === 'function') {
                const vcfg = getWorkspaceViewersConfig();
                if (vcfg) window.lsSafeSet(`viewers_config_${wsKey}`, JSON.stringify(vcfg));
            }
        } catch(e) {}
    }
    if (typeof window.remoteReleaseWorkspaceLease === 'function') {
        window.remoteReleaseWorkspaceLease();
    }
    if (typeof window.setWorkspaceReadOnly === 'function') {
        window.setWorkspaceReadOnly(false);
    }
    rootHandle = null;
    document.body.classList.add('no-workspace');
    document.body.classList.remove('has-workspace');
    updateWorkspaceTitle();
    updateSessionPillLabel();   // -> "workbench - Workspaces"

    // Drop the session that belonged to the workspace we just left: the next
    // workspace creates its own set, and nothing from this one can leak back.
    clearAllSessionControls();
    state.sessions = {};
    state.sessionIds = null;
    state.sessionMeta = null;
    state.activeSessionId = 'sess_' + Math.random().toString(36).substring(2, 9);

    // Auto-collapse the sidebar when leaving a workspace; restore it on the next open.
    if (!window.innerWidth <= 768) setSidebarCollapsed(true);

    if (typeof disposeWorkspaceModels === 'function') {
        disposeWorkspaceModels({ keepDirty: false });
    }
    registry.files = {};
    registry.originalFiles = {};
    registry.meta = {};
    registry.opsLog = {};
    registry.compressionHistory = [];
    state.skills = {};
    state.modifiedFiles.clear();
    state.linesAdded = 0;
    state.linesRemoved = 0;
    state.messages = [];
    term.innerHTML = '';
    resetScrollState();

    if (typeof hideWorkspacePopover === 'function') hideWorkspacePopover();

    window._bgBlobCache = null;
    window._imageBlobCache = new Map();
    window._imageBlobInflight = new Map();
    if (typeof applyBackgroundImage === 'function') {
        applyBackgroundImage();
    } else {
        document.body.classList.remove('has-custom-bg');
        const bgLayer = document.getElementById('bg-image-layer');
        if (bgLayer) bgLayer.style.backgroundImage = 'none';
    }

    if (typeof resetToolRegistry === 'function') {
        resetToolRegistry();
    } else {
        registerToolsVirtualFiles();
    }
    if (typeof resetViewerRegistry === 'function') {
        resetViewerRegistry();
    } else if (typeof registerViewersVirtualFiles === 'function') {
        registerViewersVirtualFiles();
    }
    registerModelsVirtualFile();
    registerConfigVirtualFile();
    registerPromptsVirtualFile();
    if (typeof registerToolsVirtualFile === 'function') {
        registerToolsVirtualFile();
    }
    if (typeof registerViewersVirtualFile === 'function') {
        registerViewersVirtualFile();
    }
    if (typeof renderToolsList === 'function') {
        renderToolsList();
    }
    if (typeof renderViewersList === 'function') {
        renderViewersList();
    }
    if (typeof refreshPermBanner === 'function') {
        refreshPermBanner();
    }

    if (btnExitWorkspace) btnExitWorkspace.style.display = 'none';
    if (btnSessionToggle) btnSessionToggle.style.display = 'none';
    const wsBtnClose = document.getElementById('btn-workspace-display');
    if (wsBtnClose) wsBtnClose.style.display = 'none';
    const wsSepClose = document.getElementById('header-ws-sep');
    if (wsSepClose) wsSepClose.style.display = 'none';
    const sessionSepClose = document.getElementById('header-session-sep');
    if (sessionSepClose) sessionSepClose.style.display = 'none';
    const brandBtnClose = document.getElementById('btn-header-brand');
    if (brandBtnClose) {
        brandBtnClose.title = 'workbench';
        brandBtnClose.classList.remove('can-exit');
    }

    const noFolderOverlay = document.getElementById('no-folder-overlay');
    if (noFolderOverlay) noFolderOverlay.classList.remove('hidden');
    renderRecentFoldersList();
    // Rebuild the start screen with fresh catalog + session data. Null-guarded
    // so a missing landing module can't break closing a workspace.
    if (typeof window.refreshLandingSoft === 'function') { try { window.refreshLandingSoft(); } catch (e) {} }

    renderExplorerTree();
    renderChangesPanel();
    updateStatusInfo();
    state.checkpointModalFile = null;
    state.checkpointModalMode = 'all';
    graphBreadcrumb.classList.remove('visible');
    graphPanelLabel.style.display = '';
    renderAllPromptGroups();
}

// --- AST_EXPORTS_START ---
window.closeWorkspace = closeWorkspace;
// --- AST_EXPORTS_END ---

// --- closeWorkspaceNoConfirm.js ---
async function closeWorkspaceNoConfirm() {
    const dirtyTabs = state.openTabs.filter(tabId => isFileDirty(tabId));
    for (const tabId of dirtyTabs) {
        closeTabNoConfirm(tabId);
    }
    closeWorkspace();
}

// --- AST_EXPORTS_START ---
window.closeWorkspaceNoConfirm = closeWorkspaceNoConfirm;
// --- AST_EXPORTS_END ---

// --- currentWsName.js ---
function currentWsName() {
    return rootHandle ? wsStorageName(rootHandle) : '_default_ws_';
}

// --- AST_EXPORTS_START ---
window.currentWsName = currentWsName;
// --- AST_EXPORTS_END ---

// --- deleteAgentFileFromDisk.js ---
async function deleteAgentFileFromDisk(filePath) {
    if (!rootHandle) return;
    if (rootHandle.isWebDAV && AppConfig.get('webdav-sync-agent') !== 'true') return;
    try {
        await rawDelete(filePath);
    } catch(e) {}
}

// --- AST_EXPORTS_START ---
window.deleteAgentFileFromDisk = deleteAgentFileFromDisk;
// --- AST_EXPORTS_END ---

// --- ensureWorkspaceFresh.js ---
// Full refresh for tools that need the whole file list: waits out an in-progress editor save, then
// runs a sync that is guaranteed to start after this call (never reuses a scan that began earlier).
async function ensureWorkspaceFresh() {
    if (!rootHandle) return;
    for (let i = 0; state.isSaving && i < 40; i++) await new Promise(r => setTimeout(r, 50));
    await syncWorkspace(true);
}

// --- AST_EXPORTS_START ---
window.ensureWorkspaceFresh = ensureWorkspaceFresh;
// --- AST_EXPORTS_END ---

// --- fastTraverseDirectory.js ---
async function fastTraverseDirectory(handle, path = "", targetMap) {
    const subdirs = [];
    for await (const entry of handle.values()) {
        const fullPath = path ? `${path}/${entry.name}` : entry.name;
        if (shouldSkipScanEntry(entry.name, fullPath, entry.kind === 'directory')) continue;
        if (entry.kind === 'file') {
            let size = 0;
            let isBinary = isBinaryByExtension(entry.name);   // hint only; resolveIsBinary() confirms from content on first use

            targetMap[fullPath] = {
                kind: 'file',
                size,
                isBinary,
                handle: entry
            };

            if (entry.name === '.gitignore') {
                try {
                    const file = await window.getFileByPath(fullPath, { handle: entry });
                    const text = await file.text();
                    registerGitignoreRules(fullPath, text);
                } catch(e) {}
            }
        } else if (entry.kind === 'directory') {
            targetMap[fullPath] = {
                kind: 'directory',
                size: 0,
                isBinary: false,
                handle: entry
            };
            subdirs.push({ handle: entry, fullPath });
        }
    }
    if (subdirs.length > 0) {
        const BATCH_SIZE = 4;
        for (let i = 0; i < subdirs.length; i += BATCH_SIZE) {
            const batch = subdirs.slice(i, i + BATCH_SIZE);
            await Promise.all(batch.map(d => fastTraverseDirectory(d.handle, d.fullPath, targetMap)));
        }
    }
}

// --- AST_EXPORTS_START ---
window.fastTraverseDirectory = fastTraverseDirectory;
// --- AST_EXPORTS_END ---

// --- getRecentFolders.js ---
function getRecentFolders() {
    try {
        const stored = localStorage.getItem('recent_folders_json');
        return stored ? JSON.parse(stored) : [];
    } catch(e) { return []; }
}

// --- AST_EXPORTS_START ---
window.getRecentFolders = getRecentFolders;
// --- AST_EXPORTS_END ---

// --- getWorkspaceSessionKey.js ---
function getWorkspaceSessionKey() {
    const ws = rootHandle ? wsStorageName(rootHandle) : '_default_ws_';
    return `codeagent_sessions_${ws}`;
}

// --- AST_EXPORTS_START ---
window.getWorkspaceSessionKey = getWorkspaceSessionKey;
// --- AST_EXPORTS_END ---

// --- isNoFolderOverlayHidden.js ---
function isNoFolderOverlayHidden() {
    const overlay = document.getElementById('no-folder-overlay');
    return !overlay || overlay.classList.contains('hidden');
}

// --- AST_EXPORTS_START ---
window.isNoFolderOverlayHidden = isNoFolderOverlayHidden;
// --- AST_EXPORTS_END ---

// --- loadRecentHandleFromDB.js ---
async function loadRecentHandleFromDB(name) {
    try {
        const db = await getDB();
        return new Promise((res) => {
            const tx = db.transaction(STORE_HANDLES, 'readonly');
            const req = tx.objectStore(STORE_HANDLES).get('recent_' + name);
            req.onsuccess = () => res(req.result);
            req.onerror = () => res(null);
        });
    } catch(e) { return null; }
}

// --- AST_EXPORTS_START ---
window.loadRecentHandleFromDB = loadRecentHandleFromDB;
// --- AST_EXPORTS_END ---

// --- markNoFsApi.js ---
function markNoFsApi() {   // called when the picker turns out to be unusable at runtime
    HAS_FS_API = false;
    document.documentElement.classList.add('no-fsa');
    const rb = document.getElementById('no-folder-btn'); if (rb) rb.hidden = true;
    renderRecentFoldersList();
}

// --- AST_EXPORTS_START ---
window.markNoFsApi = markNoFsApi;
// --- AST_EXPORTS_END ---

// --- markRecentFolderAccessed.js ---
function markRecentFolderAccessed(folderName, matchObj = null) {
    const folders = getRecentFolders();
    let folder = (matchObj && matchObj.id) ? folders.find(f => f.id === matchObj.id) : null;
    if (!folder) {
        folder = matchObj && matchObj.type === 'webdav'
            ? folders.find(f => f.type === 'webdav' && f.name === folderName && (f.url || '') === (matchObj.url || '') && (f.webdavPath || '') === (matchObj.webdavPath || ''))
            : folders.find(f => f.name === folderName);
    }
    if (folder) {
        folder.lastAccessed = Date.now();
        saveRecentFolders(folders);
    }
}

// --- AST_EXPORTS_START ---
window.markRecentFolderAccessed = markRecentFolderAccessed;
// --- AST_EXPORTS_END ---

// --- mergeWorkspaceMeta.js ---
// Merges a fresh disk scan into registry.meta instead of replacing it, so per-file state
// (resolved isBinary, encoding, size) survives and entries added mid-scan are not lost.
// Returns true when the set of paths or their kinds changed.
function mergeWorkspaceMeta(scanned, allowRemoval) {
    let structChanged = false;
    for (const p of Object.keys(scanned)) {
        const fresh = scanned[p];
        const cur = registry.meta[p];
        if (!cur || cur.kind !== fresh.kind || cur.virtual) {
            registry.meta[p] = fresh;
            structChanged = true;
        } else {
            cur.handle = fresh.handle;   // refresh the handle, keep everything we have learned about the file
            if (fresh._freshAt !== undefined) {
                cur._freshAt = fresh._freshAt;
                cur._freshEpoch = fresh._freshEpoch;
                cur._freshExt = fresh._freshExt;
                cur._freshRoot = fresh._freshRoot;
            }
            if (fresh.mtime !== undefined) {
                const changed = (cur.mtime !== undefined && cur.mtime !== fresh.mtime) ||
                                (cur.size !== undefined && cur.size !== fresh.size);
                cur.mtime = fresh.mtime;
                cur.size = fresh.size;
                if (changed && (typeof isFileDirty !== 'function' || !isFileDirty(p))) {
                    delete registry.files[p];
                    if (window.viewerHost && typeof window.viewerHost.notifyFileChanged === 'function') {
                        window.viewerHost.notifyFileChanged(p, 'sync');
                    }
                }
            }
        }
    }
    if (allowRemoval) {
        for (const p of Object.keys(registry.meta)) {
            if (scanned[p]) continue;
            const cur = registry.meta[p];
            if (cur && (cur.virtual || cur.attachment)) continue;   // owned by the register*VirtualFile() calls
            delete registry.meta[p];
            structChanged = true;
        }
    }
    return structChanged;
}

// --- AST_EXPORTS_START ---
window.mergeWorkspaceMeta = mergeWorkspaceMeta;
// --- AST_EXPORTS_END ---

// --- pickFolderWithMemory.js ---
async function pickFolderWithMemory() {
    if (!HAS_FS_API) throw new Error('showDirectoryPicker is not supported in this browser');
    const options = { mode: 'readwrite', id: 'code_agent_workspace' };
    if (rootHandle) options.startIn = rootHandle;
    return await window.showDirectoryPicker(options);
}

// --- AST_EXPORTS_START ---
window.pickFolderWithMemory = pickFolderWithMemory;
// --- AST_EXPORTS_END ---

// --- refreshPathMeta.js ---
const WEBDAV_FRESH_TTL_MS = 5000;
let _webdavExternalEpoch = 0;

// Cheap per-path refresh straight from disk: used by tools so a single read/edit/exists never works from stale metadata.
async function refreshPathMeta(fp, opts = {}) {
    const root = rootHandle;
    if (!root || typeof fp !== 'string' || !fp) return;
    fp = fp.trim().replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/^(\.\/)+/, '').replace(/^\/+|\/+$/g, '');
    if (!fp) return;
    const parts = fp.split('/').filter(Boolean);
    if (!parts.length || parts.some(seg => seg === '.' || seg === '..')) return;

    const alive = () => rootHandle === root;
    const cur = registry.meta[fp];
    if (cur && (cur.virtual || cur.attachment)) return;
    if ((isAgentPath(fp) && !isSkillPath(fp)) || isToolFilePath(fp) || isAttachmentPath(fp) || fp === MODELS_FILE || fp === CONFIG_FILE || fp === TOOLS_FILE || isPromptFileMode(fp)) return;
    if (fp === PLAN_FILE || !isScanVisiblePath(fp)) return;   // the plan file can live only in memory

    // On WebDAV, skip redundant PROPFINDs when the entry is already verified by a recent
    // fast-tree scan or per-path stat and no local or SSE-reported mutations occurred since.
    // Missing paths (!cur) and mutating calls (opts.force) still verify against the server.
    const force = !!(opts && opts.force);
    if (!force && root.isWebDAV && cur &&
        cur._freshRoot === root &&
        cur._freshEpoch === wsMutationEpoch &&
        cur._freshExt === _webdavExternalEpoch &&
        (Date.now() - cur._freshAt) < WEBDAV_FRESH_TTL_MS) {
        return;
    }

    const checkEpoch = wsMutationEpoch;
    const checkExt = _webdavExternalEpoch;
    let kind = null, handle = null;
    if (root.isWebDAV) {
        try {
            const probe = await getHandleByPath(fp, false, root);
            if (probe && typeof probe._statKind === 'function') {
                const statKind = await probe._statKind();
                if (statKind === 'file') {
                    handle = probe;
                    kind = 'file';
                } else if (statKind === 'directory') {
                    handle = await getDirectoryHandleByPath(fp, false, root);
                    kind = 'directory';
                }
            }
        } catch (e) {}
    } else {
        try {
            handle = await getHandleByPath(fp, false, root);
            kind = 'file';
        } catch (e) {
            if (e && e.name === 'TypeMismatchError') {
                try { handle = await getDirectoryHandleByPath(fp, false, root); kind = 'directory'; } catch (e2) {}
            }
        }
    }
    if (!alive()) return;

    if (!kind) {
        // Gone from disk: drop it (and anything beneath it) from the registry.
        if (cur) {
            for (const k of Object.keys(registry.meta)) {
                if (k === fp || k.startsWith(fp + '/')) {
                    if (registry.meta[k] && (registry.meta[k].virtual || registry.meta[k].attachment)) continue;
                    delete registry.meta[k];
                    if (typeof isFileDirty !== 'function' || !isFileDirty(k)) {
                        delete registry.files[k];
                    }
                }
            }
            renderExplorerTree();
        }
        return;
    }
    if (kind === 'directory' && !isScanVisiblePath(fp, true)) return;

    let added = false;
    // Make sure every ancestor folder is known so the explorer can show the file.
    let dirPath = '';
    for (let i = 0; i < parts.length - 1; i++) {
        dirPath = dirPath ? `${dirPath}/${parts[i]}` : parts[i];
        if (!registry.meta[dirPath] || registry.meta[dirPath].kind !== 'directory') {
            let dh = null;
            try { dh = await getDirectoryHandleByPath(dirPath, false, root); } catch (e) {}
            if (!alive()) return;
            registry.meta[dirPath] = { kind: 'directory', size: 0, isBinary: false, handle: dh };
            added = true;
        }
    }
    if (!alive()) return;
    const liveCur = registry.meta[fp];
    if (!liveCur || liveCur.kind !== kind) {
        if (liveCur && liveCur.kind === 'directory' && kind === 'file') {
            for (const k of Object.keys(registry.meta)) {
                if (k.startsWith(fp + '/')) {
                    if (registry.meta[k] && (registry.meta[k].virtual || registry.meta[k].attachment)) continue;
                    delete registry.meta[k];
                    if (typeof isFileDirty !== 'function' || !isFileDirty(k)) {
                        delete registry.files[k];
                    }
                }
            }
        }
        registry.meta[fp] = kind === 'file'
            ? { kind: 'file', size: 0, isBinary: isBinaryByExtension(parts[parts.length - 1]), handle }
            : { kind: 'directory', size: 0, isBinary: false, handle };
        added = true;
    } else {
        liveCur.handle = handle;
    }
    if (root.isWebDAV && registry.meta[fp]) {
        registry.meta[fp]._freshAt = Date.now();
        registry.meta[fp]._freshEpoch = checkEpoch;
        registry.meta[fp]._freshExt = checkExt;
        registry.meta[fp]._freshRoot = root;
    }
    if (added) renderExplorerTree();
    if (isSkillPath(fp) && typeof window.scanWorkspaceSkills === 'function') {
        window.scanWorkspaceSkills().catch(() => {});
    }
}

// --- AST_EXPORTS_START ---
window.refreshPathMeta = refreshPathMeta;
// --- AST_EXPORTS_END ---

// --- removeFromRecentFolders.js ---
function removeFromRecentFolders(folderName) {
    const folders = getRecentFolders().filter(f => f.name !== folderName);
    saveRecentFolders(folders);
    renderRecentFoldersList();
}

// --- AST_EXPORTS_START ---
window.removeFromRecentFolders = removeFromRecentFolders;
// --- AST_EXPORTS_END ---

// --- renderRecentFoldersList.js ---
function renderRecentFoldersList() {
    if (!recentFoldersList) return;
    const folders = getRecentFolders().filter(f => f.virtual || f.type === 'webdav' || HAS_FS_API);
    folders.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
    if (folders.length === 0) {
        recentFoldersSection.style.display = 'none';
        return;
    }
    recentFoldersSection.style.display = 'block';
    recentFoldersList.innerHTML = folders.map(folder => {
        const isWebDAV = folder.type === 'webdav';
        const editBtn = folder.virtual
            ? `<button class="recent-folder-edit icon-btn" data-edit-vid="${escapeHTML(folder.vid)}" data-edit-name="${escapeHTML(folder.name)}" title="Rename virtual workspace"><span class="icon" style="font-size:14px;">edit</span></button>`
            : (isWebDAV
                ? `<button class="recent-folder-edit icon-btn" data-edit-webdav="${escapeHTML(folder.name)}" data-webdav-url="${escapeHTML(folder.url || '')}" data-webdav-path="${escapeHTML(folder.webdavPath || '')}" title="Edit WebDAV setup"><span class="icon" style="font-size:14px;">edit</span></button>`
                : '');
        const iconStr = folder.virtual ? 'cloud_queue' : (isWebDAV ? 'dns' : 'folder');
        const dataAttrs = folder.virtual 
            ? `data-vid="${escapeHTML(folder.vid)}"` 
            : (isWebDAV 
                ? `data-webdav="true" data-webdav-url="${escapeHTML(folder.url || '')}" data-webdav-path="${escapeHTML(folder.webdavPath || '')}"` 
                : '');
        return `
        <div class="recent-folder-item" data-folder-name="${escapeHTML(folder.name)}" ${dataAttrs} title="${escapeHTML(folder.name)}">
            <span class="icon folder-icon ${folder.virtual || isWebDAV ? 'filled' : ''}">${iconStr}</span>
            <div class="recent-folder-info">
                <div class="recent-folder-name">${escapeHTML(folder.name)}</div>
            </div>
            ${editBtn}
            <button class="recent-folder-remove icon-btn" data-remove-name="${escapeHTML(folder.name)}" ${folder.virtual ? `data-remove-vid="${escapeHTML(folder.vid)}"` : ''} ${isWebDAV ? `data-remove-webdav="true" data-remove-url="${escapeHTML(folder.url || '')}" data-remove-path="${escapeHTML(folder.webdavPath || '')}"` : ''} title="${folder.virtual ? 'Delete virtual workspace' : 'Remove from list'}">
                <span class="icon" style="font-size:14px;">close</span>
            </button>
        </div>
    `; }).join('');

    recentFoldersList.querySelectorAll('.recent-folder-item').forEach(item => {
        item.addEventListener('click', async (e) => {
            if (isNoFolderOverlayHidden()) return;
            if (e.target.closest('.recent-folder-remove')) return;
            if (e.target.closest('.recent-folder-edit')) return;

            const folderName = item.dataset.folderName;
            if (rootHandle) await closeWorkspaceNoConfirm();
            if (item.dataset.vid) { await openVirtualWorkspaceById(item.dataset.vid); return; }
            if (item.dataset.webdav) {
                const folders = getRecentFolders();
                const reqUrl = item.dataset.webdavUrl || '';
                const reqPath = item.dataset.webdavPath || '';
                const f = folders.find(x => x.type === 'webdav' && x.name === folderName && (x.url || '') === reqUrl && (x.webdavPath || '') === reqPath)
                    || folders.find(x => x.type === 'webdav' && (x.url || '') === reqUrl && (x.webdavPath || '') === reqPath)
                    || folders.find(x => x.name === folderName && x.type === 'webdav');
                if (f) {
                    try {
                        const targetUrl = f.sameOrigin ? window.location.origin : f.url;
                        const handle = new WebDAVDirHandle(targetUrl, f.webdavPath || '/', f.auth, f.name);
                        if (f.storageKey) handle._storageKey = f.storageKey;
                        await handle._checkExists('');
                        await setWorkspace(handle);
                        markRecentFolderAccessed(folderName, f);
                    } catch(e) {
                        showToast('Failed to connect to WebDAV workspace: ' + e.message, 'error');
                    }
                }
                return;
            }

            try {
                const handle = await loadRecentHandleFromDB(folderName);
                if (handle) {
                    const perm = await handle.requestPermission({ mode: 'readwrite' });
                    if (perm === 'granted') {
                        markRecentFolderAccessed(folderName);
                        await setWorkspace(handle);
                        return;
                    }
                }
            } catch (err) { /* fall through to picker */ }

            // Handle gone or permission denied -> let user repick
            try {
                const newHandle = await pickFolderWithMemory();
                await setWorkspace(newHandle);
                await addToRecentFolders(newHandle);
            } catch (e2) { /* user cancelled */ }
        });
    });

    recentFoldersList.querySelectorAll('.recent-folder-remove').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (isNoFolderOverlayHidden()) return;
            if (btn.dataset.removeVid) { removeVirtualWorkspace(btn.dataset.removeVid, btn.dataset.removeName); return; }
            if (btn.dataset.removeWebdav) {
                const folders = getRecentFolders().filter(f => !(f.type === 'webdav' && f.name === btn.dataset.removeName && (f.url || '') === (btn.dataset.removeUrl || '') && (f.webdavPath || '') === (btn.dataset.removePath || '')));
                saveRecentFolders(folders);
                renderRecentFoldersList();
                return;
            }
            removeFromRecentFolders(btn.dataset.removeName);
        });
    });

    recentFoldersList.querySelectorAll('.recent-folder-edit').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (isNoFolderOverlayHidden()) return;
            if (btn.dataset.editWebdav) {
                const folders = getRecentFolders();
                const f = folders.find(x => x.type === 'webdav' && x.name === btn.dataset.editWebdav && (x.url || '') === (btn.dataset.webdavUrl || '') && (x.webdavPath || '') === (btn.dataset.webdavPath || ''))
                    || folders.find(x => x.type === 'webdav' && x.name === btn.dataset.editWebdav);
                if (f && typeof window.openWebDAVConfig === 'function') {
                    window.openWebDAVConfig(f);
                }
                return;
            }
            if (!btn.dataset.editVid) return;   // only virtual workspaces are editable
            const vid = btn.dataset.editVid;
            const origName = btn.dataset.editName;
            const nameEl = btn.closest('.recent-folder-item')?.querySelector('.recent-folder-name');
            if (!nameEl) return;

            // Guard: if already editing, focus the existing input and return.
            if (nameEl.querySelector('input.recent-folder-name-input')) {
                nameEl.querySelector('input.recent-folder-name-input').focus();
                return;
            }

            const input = document.createElement('input');
            input.type = 'text';
            input.className = 'recent-folder-name-input';
            input.value = origName;
            input.maxLength = 60;
            input.spellcheck = false;
            input.autocomplete = 'off';
            input.setAttribute('data-editing-vid', vid);

            function commit() {
                const newName = input.value.replace(/[\/\\]/g, '-').trim();
                if (!newName) { showToast('Name cannot be empty', 'error'); return; }
                if (newName === origName) { renderRecentFoldersList(); return; }

                if (
                    rootHandle && rootHandle.isVirtual &&
                    rootHandle._n && rootHandle._n._ws && rootHandle._n._ws.vid === vid &&
                    window.isWorkspaceReadOnly?.()
                ) {
                    showToast('Workspace is read-only', 'error');
                    renderRecentFoldersList();
                    return;
                }

                // Update recent-folders entry in localStorage (by vid, not name).
                const folders = getRecentFolders();
                const f = folders.find(x => x.vid === vid);
                if (f) { f.name = newName; saveRecentFolders(folders); }

                // If the workspace is currently open, rename the live VFS root and
                // persist to IndexedDB via the debounced flush.
                if (rootHandle && rootHandle.isVirtual && rootHandle._n && rootHandle._n._ws && rootHandle._n._ws.vid === vid) {
                    rootHandle._n.name = newName;
                    vfsChanged(rootHandle._n);
                    updateWorkspaceTitle();
                    updateSessionPillLabel();
                }
                renderRecentFoldersList();
            }

            function cancel() {
                nameEl.textContent = '';
                renderRecentFoldersList();
            }

            input.addEventListener('keydown', (ev) => {
                if (ev.key === 'Enter') { ev.preventDefault(); commit(); }
                else if (ev.key === 'Escape') { ev.preventDefault(); cancel(); }
            });
            input.addEventListener('blur', () => {
                // Only commit if this input is still the active editor for this row
                // (i.e. renderRecentFoldersList() hasn't rebuilt the list yet).
                if (nameEl.querySelector('input.recent-folder-name-input') === input) commit();
            });

            nameEl.textContent = '';
            nameEl.appendChild(input);
            input.focus();
            input.select();
        });
    });
}

// --- AST_EXPORTS_START ---
window.renderRecentFoldersList = renderRecentFoldersList;
// --- AST_EXPORTS_END ---

// --- runSyncWorkspace.js ---
async function runSyncWorkspace(silent = true) {
    const root = rootHandle;
    if (!root || state.isSaving) return;
    const alive = () => rootHandle === root;

    try {
        const perm = await root.queryPermission({ mode: 'readwrite' });
        if (!alive() || perm !== 'granted') {
            return;
        }
    } catch(e) {
        return;
    }

    try {
        // Scan, and rescan if a write/delete/rename landed on disk while we were walking the tree.
        let newMeta, epoch, tries = 0;
        do {
            if (!alive()) return;
            epoch = wsMutationEpoch;
            gitignoreCache.clear();

            let fastData = null;
            if (root.isWebDAV && typeof root.fetchFastTree === 'function') {
                fastData = await root.fetchFastTree();
                if (!alive()) return;
            }

            if (fastData && Array.isArray(fastData.entries)) {
                newMeta = {};
                const scanFreshAt = Date.now();
                const scanFreshExt = _webdavExternalEpoch;
                // Register .gitignore files and cache inlined .agent text files
                for (const entry of fastData.entries) {
                    if (entry.content !== undefined) {
                        if (entry.path === '.gitignore' || entry.path.endsWith('/.gitignore')) {
                            if (typeof registerGitignoreRules === 'function') {
                                registerGitignoreRules(entry.path, entry.content);
                            }
                        }
                        // Subagent logs are excluded: their content is re-read on demand and
                        // caching every .md/.json here would pin up to 256 KB per run forever.
                        const _isLog = (typeof isSubagentLogPath === 'function' && isSubagentLogPath(entry.path))
                            || entry.path.startsWith('.agent/subagent/') || entry.path.startsWith('.agent\\subagent\\');
                        if ((entry.path.startsWith('.agent/') || entry.path.startsWith('.agent\\')) && !_isLog) {
                            registry.files[entry.path] = entry.content;
                        }
                    }
                }

                const FileCtor = window.WebDAVFileHandle || (typeof WebDAVFileHandle !== 'undefined' ? WebDAVFileHandle : null);
                const DirCtor = window.WebDAVDirHandle || (typeof WebDAVDirHandle !== 'undefined' ? WebDAVDirHandle : null);

                for (const entry of fastData.entries) {
                    const name = entry.path.split('/').pop();
                    if (typeof shouldSkipScanEntry === 'function' && shouldSkipScanEntry(name, entry.path, entry.kind === 'directory')) {
                        continue;
                    }
                    if (entry.kind === 'file') {
                        const fileWebdavPath = root.path + entry.path;
                        const fileHandle = FileCtor ? new FileCtor(root.url, fileWebdavPath, root.auth, name) : null;
                        newMeta[entry.path] = {
                            kind: 'file',
                            size: entry.size || 0,
                            mtime: entry.mtime,
                            isBinary: typeof isBinaryByExtension === 'function' ? isBinaryByExtension(name) : false,
                            handle: fileHandle,
                            _freshAt: scanFreshAt,
                            _freshEpoch: epoch,
                            _freshExt: scanFreshExt,
                            _freshRoot: root
                        };
                    } else if (entry.kind === 'directory') {
                        const dirWebdavPath = root.path + entry.path + '/';
                        const dirHandle = DirCtor ? new DirCtor(root.url, dirWebdavPath, root.auth, name) : null;
                        newMeta[entry.path] = {
                            kind: 'directory',
                            size: 0,
                            isBinary: false,
                            handle: dirHandle,
                            _freshAt: scanFreshAt,
                            _freshEpoch: epoch,
                            _freshExt: scanFreshExt,
                            _freshRoot: root
                        };
                    }
                }
            } else {
                await prescanGitignoreFiles(root, "");
                if (!alive()) return;
                newMeta = {};
                await fastTraverseDirectory(root, "", newMeta);
                if (!alive()) return;
            }
        } while (epoch !== wsMutationEpoch && ++tries < 3);
        if (!alive()) return;
        // If it still raced, only add/update this round; removals wait for the next clean scan.
        const allowRemoval = epoch === wsMutationEpoch;

        // Reload configuration early to prevent UI fallback flashes if it was written recently
        if (newMeta && newMeta[CONFIG_FILE]) {
         try {
          const cText = await readDisk(CONFIG_FILE);
          if (!alive()) return;
          if (cText) {
           const c = JSON.parse(cText);
           AppConfig._data = { ...CONFIG_DEFAULTS, ...c };
           window.lsSafeSet('app_config_json', JSON.stringify(AppConfig._data));
          }
         } catch(e) {}
        }
        if (!alive()) return;

        if (registry.files[PLAN_FILE] && !newMeta[PLAN_FILE]) {
            newMeta[PLAN_FILE] = { kind: 'file', size: registry.files[PLAN_FILE].length, isBinary: false };
        }

        const structChanged = mergeWorkspaceMeta(newMeta, allowRemoval);

        registerToolsVirtualFiles();
        if (typeof registerViewersVirtualFiles === 'function') {
            registerViewersVirtualFiles();
        }
        registerModelsVirtualFile();
        registerConfigVirtualFile();
        registerPromptsVirtualFile();
        registerAttachmentsVirtualFiles();

        if (typeof window.scanWorkspaceSkills === 'function') {
            await window.scanWorkspaceSkills();
            if (!alive()) return;
        }

        if (structChanged || !silent) {
            renderExplorerTree();
            renderChangesPanel();
            updateStatusInfo();
        }

        await saveWorkspaceCacheToDB(wsStorageName(root), registry.meta);
        if (!alive()) return;

        if (state.activeTab && state.activeTab !== 'chat' && !state.activeTab.startsWith('filediff:') && !state.activeTab.startsWith('attachment:')) {
            const fp = state.activeTab;
            const meta = registry.meta[fp];
            if (meta && meta.kind === 'file' && !meta.isBinary) {
                // Avoid redundant re-reading on WebDAV if server-reported size and mtime have not changed
                const contentAlreadyLoaded = registry.files[fp] !== undefined;
                const mtimeUnchanged = root.isWebDAV && meta.mtime !== undefined && meta._syncedMtime === meta.mtime;
                const sizeUnchanged = root.isWebDAV && meta.size !== undefined && meta._syncedSize === meta.size;
                // Back off after a failed refresh: the 3s auto-sync poll must not
                // re-attempt (and re-log) the same aborted read on every tick.
                // When content is not loaded yet, only a user opening the tab
                // (switchTab) should drive the read; the poll must not fight it.
                // The backoff is cleared on the next successful refresh.
                const lastFail = window._readRefreshFailures?.get(fp) || 0;
                const refreshBackedOff = Date.now() - lastFail < 30000;
                if ((!contentAlreadyLoaded || !mtimeUnchanged || !sizeUnchanged) && !refreshBackedOff) {
                    // throwOnError: a failed force-read must not wipe the editor or
                    // poison registry.files with "" while meta.size still says non-zero.
                    let freshContent;
                    try {
                        freshContent = await readFileContent(fp, { force: true, throwOnError: true });
                        if (window._readRefreshFailures) window._readRefreshFailures.delete(fp);
                    } catch (e) {
                        if (window._readRefreshFailures) window._readRefreshFailures.set(fp, Date.now());
                        if (typeof console !== 'undefined' && console.warn) console.warn('[runSyncWorkspace] active-tab refresh read failed, keeping current content:', fp, e);
                        return;
                    }
                    if (!alive()) return;
                    const metaNow = registry.meta[fp];
                    if (metaNow) {
                        metaNow._syncedMtime = metaNow.mtime;
                        metaNow._syncedSize = metaNow.size;
                    }
                    if (monacoEditor && !isFileDirty(fp)) {
                        const model = monacoModels.get(fp);
                        if (model) {
                            if (typeof setModelFromDisk === 'function') {
                                setModelFromDisk(fp, model, freshContent);
                            } else if (model.getValue() !== freshContent) {
                                withDirtyTrackingSuppressed(() => model.setValue(freshContent));
                            }
                            registry.files[fp] = freshContent;
                        }
                        if (window.viewerHost && typeof window.viewerHost.notifyFileChanged === 'function') {
                            window.viewerHost.notifyFileChanged(fp, 'sync');
                        }
                    }
                }
            }
        }

    } catch(e) {
    }
}

// --- AST_EXPORTS_START ---
window.runSyncWorkspace = runSyncWorkspace;
// --- AST_EXPORTS_END ---

// --- saveRecentFolders.js ---
function saveRecentFolders(folders) {
    let realCount = 0;   // virtual & webdav workspaces are never evicted
    const keep = folders.filter(f => f.virtual || f.type === 'webdav' || (realCount++ < MAX_RECENT_FOLDERS));
    const genId = typeof window.makeSyncId === 'function'
        ? window.makeSyncId
        : () => 'cat_' + Date.now().toString(36) + Math.random().toString(36).substring(2, 10);
    for (const entry of keep) {
        if (!entry || typeof entry !== 'object') continue;
        if (!entry.id) entry.id = genId();
        if (entry.type === 'webdav') {
            const normUrl = (entry.url || '').replace(/\/+$/, '');
            if (normUrl && normUrl === window.location.origin) {
                entry.sameOrigin = true;
            } else if (normUrl && normUrl !== window.location.origin) {
                delete entry.sameOrigin;
            } else if (entry.sameOrigin && !normUrl) {
                entry.url = window.location.origin;
            }
        }
    }
    window.lsSafeSet('recent_folders_json', JSON.stringify(keep));
    if (typeof window.remoteSyncCatalogDiff === 'function') {
        window.remoteSyncCatalogDiff(keep);
    }
    // Observer hook only: the start screen repaints itself when *someone else*
    // changes the catalog. The landing page never calls saveRecentFolders.
    if (typeof window.refreshLandingSoft === 'function') { try { window.refreshLandingSoft(); } catch (e) {} }
}

// --- AST_EXPORTS_START ---
window.saveRecentFolders = saveRecentFolders;
// --- AST_EXPORTS_END ---

// --- saveRecentHandleToDB.js ---
async function saveRecentHandleToDB(name, handle) {
    try {
        const db = await getDB();
        const tx = db.transaction(STORE_HANDLES, 'readwrite');
        tx.objectStore(STORE_HANDLES).put(handle, 'recent_' + name);
        return new Promise(res => tx.oncomplete = res);
    } catch(e) {}
}

// --- AST_EXPORTS_START ---
window.saveRecentHandleToDB = saveRecentHandleToDB;
// --- AST_EXPORTS_END ---

// --- setWorkspace.js ---
async function setWorkspace(handle, opts = {}) {
    const isReopen = !!(opts && opts.reopen);
    const keepView = !!(opts && opts.keepView);
    const prevView = keepView ? {
        sessionId: state.activeSessionId,
        openTabs: Array.isArray(state.openTabs) ? state.openTabs.slice() : ['chat'],
        activeTab: state.activeTab || 'chat',
        tabViewModes: state.tabViewModes ? { ...state.tabViewModes } : {}
    } : null;

    if (!isReopen && rootHandle && rootHandle !== handle) {
        await closeWorkspaceNoConfirm();
    }
    window.subagentsCore?.clearAllSubagents?.(isReopen ? 'Workspace reloaded' : 'Workspace switched');
    if (typeof resetToolRegistry === 'function') {
        resetToolRegistry();
    }
    if (typeof resetViewerRegistry === 'function') {
        resetViewerRegistry();
    }
    ensureCatalogEntry(handle);
    rootHandle = handle;
    // Record this workspace as most-recently-used for storage_guard's LRU, then
    // let it reclaim space if we are past the eviction threshold. Fire-and-forget:
    // eviction must never block or fail a workspace open.
    if (typeof window.noteWorkspaceScopeUsed === 'function') {
        window.noteWorkspaceScopeUsed(wsStorageName(handle));
        Promise.resolve().then(() => window.maybeEnforceStorageBudget?.()).catch(() => {});
    }
    if (!isReopen && typeof window.remoteAcquireWorkspaceLease === 'function') {
        await window.remoteAcquireWorkspaceLease(currentWsName());
    }
    if (typeof window.setWorkspaceReadOnly === 'function') {
        window.setWorkspaceReadOnly(!!window.isWorkspaceReadOnly?.());
    }
    document.body.classList.remove('no-workspace');
    document.body.classList.add('has-workspace');
    updateWorkspaceTitle();

    if (btnExitWorkspace) btnExitWorkspace.style.display = 'inline-flex';
    if (btnSessionToggle) btnSessionToggle.style.display = 'inline-flex';
    const wsBtnSet = document.getElementById('btn-workspace-display');
    if (wsBtnSet) wsBtnSet.style.display = 'inline-flex';
    const wsSepSet = document.getElementById('header-ws-sep');
    if (wsSepSet) wsSepSet.style.display = '';
    const sessionSepSet = document.getElementById('header-session-sep');
    if (sessionSepSet) sessionSepSet.style.display = '';
    const brandBtnSet = document.getElementById('btn-header-brand');
    if (brandBtnSet) {
        brandBtnSet.title = 'workbench (click to close workspace)';
        brandBtnSet.classList.add('can-exit');
    }

    if (isReopen) {
        if (typeof disposeWorkspaceModels === 'function') {
            disposeWorkspaceModels({ keepDirty: true });
        }
        clearAllSessionControls();
        state.sessions = {};
        state.sessionIds = null;
        state.sessionMeta = null;
        registry.meta = {};
    }
    registry.files = {};
    registry.originalFiles = {};
    registry.opsLog = {};
    registry.compressionHistory = [];
    state.modifiedFiles.clear();
    state.linesAdded = 0;
    state.linesRemoved = 0;

    // Run syncWorkspace first to retrieve the fast tree and inline .agent configurations
    await syncWorkspace(true);

    await syncAgentFilesWithWorkspace();

    applyConfigToUI();
    registerConfigVirtualFile();
    if (typeof registerModelsVirtualFile === 'function') {
        registerModelsVirtualFile();
    }
    if (typeof registerToolsVirtualFile === 'function') {
        registerToolsVirtualFile();
    }
    if (typeof registerViewersVirtualFile === 'function') {
        registerViewersVirtualFile();
    }
    if (typeof renderToolsList === 'function') {
        renderToolsList();
    }
    if (typeof renderViewersList === 'function') {
        renderViewersList();
    }
    if (typeof refreshPermBanner === 'function') {
        refreshPermBanner();
    }
    if (typeof renderModelDropdown === 'function') {
        renderModelDropdown();
    }

    if (window.RemoteStore && window.RemoteStore.enabled && typeof window.remoteHydrate === 'function') {
        await window.remoteHydrate('sessions', getWorkspaceSessionKey() + '::');
        await window.remoteHydrate('baselines', currentWsName() + '::');
    }

    await selectInitialSession();
    await syncWorkspace(true);
    await restoreActiveSessionContent();

    if (prevView) {
        if (
            prevView.sessionId &&
            prevView.sessionId !== state.activeSessionId &&
            Array.isArray(state.sessionIds) &&
            state.sessionIds.includes(prevView.sessionId) &&
            typeof switchSession === 'function'
        ) {
            await switchSession(prevView.sessionId);
        }
        const restoredTabs = prevView.openTabs.filter(t => {
            if (t === 'chat' || t.startsWith('attachment:')) return true;
            if (t.startsWith('filediff:')) {
                const fp = t.slice('filediff:'.length).split('::')[0];
                return !!registry.meta[fp];
            }
            return !!registry.meta[t];
        });
        if (!restoredTabs.includes('chat')) restoredTabs.unshift('chat');
        state.openTabs = restoredTabs;
        const restoredModes = {};
        for (const [k, v] of Object.entries(prevView.tabViewModes || {})) {
            if (restoredTabs.includes(k)) restoredModes[k] = v;
        }
        state.tabViewModes = restoredModes;
        renderTabs();
        const targetTab = (prevView.activeTab && restoredTabs.includes(prevView.activeTab))
            ? prevView.activeTab
            : 'chat';
        await switchTab(targetTab, { keepFocus: true });
    }

    if (isReopen && state.dirtyFiles && state.dirtyFiles.size > 0 && state.fileBase) {
        let conflictCount = 0;
        for (const fp of state.dirtyFiles) {
            const base = state.fileBase.get(fp);
            if (base === undefined) continue;
            if ((typeof isVirtualAgentFile === 'function' && isVirtualAgentFile(fp)) ||
                (typeof isToolFilePath === 'function' && isToolFilePath(fp)) ||
                (typeof isAttachmentPath === 'function' && isAttachmentPath(fp))) {
                continue;
            }
            try {
                const disk = await readFileContent(fp, { fromDisk: true });
                if (disk !== base) conflictCount++;
            } catch (e) {}
        }
        if (conflictCount > 0 && typeof showToast === 'function') {
            showToast(
                `${conflictCount} unsaved file${conflictCount === 1 ? '' : 's'} ${conflictCount === 1 ? 'was' : 'were'} also changed in the other window. Saving will ask before overwriting.`,
                'info',
                5000
            );
        }
    }

    renderSessionPopoverList();

    const noFolderOverlay = document.getElementById('no-folder-overlay');
    if (noFolderOverlay) noFolderOverlay.classList.add('hidden');

    // Open a workspace with the sidebar expanded. If it is currently collapsed
    // (e.g. freshly loaded, or left collapsed after closing a previous workspace),
    // expand it and restore its saved width.
    if (sidebarEl.classList.contains('collapsed') && window.innerWidth > 768) {
        setSidebarCollapsed(false);
        if (savedSidebarWidth) applySidebarWidth(savedSidebarWidth);
    }

    updateStatusInfo();
    renderExplorerTree();
    renderChangesPanel();
    if (typeof setupWebDAVEvents === 'function') setupWebDAVEvents(handle);
    if (!keepView) focusPrompt();
}

// --- AST_EXPORTS_START ---
window.setWorkspace = setWorkspace;
// --- AST_EXPORTS_END ---

// --- syncAgentFilesWithWorkspace.js ---
async function syncAgentFilesWithWorkspace() {
    if (!rootHandle) return;
    const wsKey = wsStorageName(rootHandle);

    if (rootHandle.isWebDAV && AppConfig.get('webdav-sync-agent') !== 'true') {
        try {
            const wsConfigKey = `app_config_${wsKey}`;
            const storedConfig = localStorage.getItem(wsConfigKey);
            if (storedConfig) {
                AppConfig._data = { ...CONFIG_DEFAULTS, ...JSON.parse(storedConfig) };
            } else {
                AppConfig._data = { ...CONFIG_DEFAULTS };
            }
            window.lsSafeSet('app_config_json', JSON.stringify(AppConfig._data));

            const wsModelsKey = `models_${wsKey}`;
            const storedModels = localStorage.getItem(wsModelsKey);
            if (storedModels && window.adoptModelsFromText) {
                await window.adoptModelsFromText(storedModels, `workspace-ls:${wsKey}`);
            }

            const wsPromptsKey = `mode_prompts_${wsKey}`;
            const storedPrompts = localStorage.getItem(wsPromptsKey);
            if (storedPrompts) {
                MODE_PROMPTS = JSON.parse(storedPrompts);
                if (MODE_PROMPTS.system === undefined) MODE_PROMPTS.system = seedDefaultModePrompts().system;
                if (typeof upgradeLegacyModePrompts === 'function') upgradeLegacyModePrompts(MODE_PROMPTS);
                window.lsSafeSet('mode_prompts_json', JSON.stringify(MODE_PROMPTS));
            }

            const wsToolsKey = `tools_config_${wsKey}`;
            const storedTools = localStorage.getItem(wsToolsKey);
            let toolsCfg = null;
            if (storedTools) {
                try { toolsCfg = JSON.parse(storedTools); } catch(e) {}
            }
            if (!toolsCfg || typeof toolsCfg !== 'object') {
                toolsCfg = typeof toolsDefaults === 'function' ? toolsDefaults() : {};
            }
            if (typeof setWorkspaceToolsConfig === 'function') {
                setWorkspaceToolsConfig(toolsCfg);
            }
            const filesMap = typeof loadToolFilesState === 'function' ? loadToolFilesState() : {};
            if (Array.isArray(toolsCfg.customTools)) {
                for (const t of toolsCfg.customTools) {
                    if (t.enabled !== false && filesMap[t.name]) {
                        const fp = t.file || toolFilePath(t.name);
                        registry.files[fp] = filesMap[t.name];
                        registry.meta[fp] = { kind: 'file', size: filesMap[t.name].length, isBinary: false, virtual: true };
                    }
                }
            }
            if (typeof rebuildToolRegistryFromFiles === 'function') {
                rebuildToolRegistryFromFiles();
            }
            if (typeof registerToolsVirtualFiles === 'function') {
                registerToolsVirtualFiles();
            }

            const wsViewersKey = `viewers_config_${wsKey}`;
            const storedViewers = localStorage.getItem(wsViewersKey);
            let viewersCfg = null;
            if (storedViewers) {
                try { viewersCfg = JSON.parse(storedViewers); } catch(e) {}
            }
            if (!viewersCfg || typeof viewersCfg !== 'object') {
                viewersCfg = typeof viewersDefaults === 'function' ? viewersDefaults() : {};
            }
            if (typeof setWorkspaceViewersConfig === 'function') {
                setWorkspaceViewersConfig(viewersCfg);
            }
            const viewerFilesMap = typeof loadViewerFilesState === 'function' ? loadViewerFilesState() : {};
            if (Array.isArray(viewersCfg.customViewers)) {
                for (const v of viewersCfg.customViewers) {
                    const key = v.id || v.name;
                    if (key && viewerFilesMap[key]) {
                        const fp = v.file || viewerFilePath(key);
                        registry.files[fp] = viewerFilesMap[key];
                        registry.meta[fp] = { kind: 'file', size: viewerFilesMap[key].length, isBinary: false, virtual: true };
                    }
                }
            }
            if (typeof rebuildViewerRegistryFromFiles === 'function') {
                rebuildViewerRegistryFromFiles();
            }
            if (typeof registerViewersVirtualFiles === 'function') {
                registerViewersVirtualFiles();
            }
        } catch(e) {}
        return;
    }

    let hasAgentDir = false;
    if (typeof workspaceDirExists === 'function') {
        hasAgentDir = await workspaceDirExists(CUSTOM_TOOLS_DIR);
    } else {
        try {
            await getDirectoryHandleByPath(CUSTOM_TOOLS_DIR, false);
            hasAgentDir = true;
        } catch (e) {}
    }

    if (hasAgentDir) {
        const readDisk = async (path) => {
            if (registry.files[path] !== undefined) return registry.files[path];
            try {
                const f = await window.getFileByPath(path);
                const text = await f.text();
                registry.files[path] = text;
                return text;
            } catch(e) { return null; }
        };

        // Force a real disk read: registry.files may hold a generated virtual copy.
        let mText = null;
        try {
            const f = await window.getFileByPath(MODELS_FILE);
            mText = await f.text();
        } catch(e) { mText = null; }
        if (mText) {
            if (window.adoptModelsFromText) {
                await window.adoptModelsFromText(mText, 'disk');
            }
        } else if (!Array.isArray(MODEL_PROVIDERS) || !MODEL_PROVIDERS.length) {
            await writeAgentFileToDisk(MODELS_FILE, modelsFileContent());
        }

        const cText = await readDisk(CONFIG_FILE);
        if (cText) {
            try {
                const c = JSON.parse(cText);
                AppConfig._data = { ...CONFIG_DEFAULTS, ...c };
                window.lsSafeSet('app_config_json', JSON.stringify(AppConfig._data));
            } catch(e) {}
        } else {
            await writeAgentFileToDisk(CONFIG_FILE, configFileText());
        }

        let loadedPrompts = new Set();
        const promptPaths = Object.keys(registry.meta).filter(k => k.startsWith(PROMPTS_DIR + '/') && k.endsWith('.md'));
        if (promptPaths.length > 0) {
            for (const pPath of promptPaths) {
                const pText = await readDisk(pPath);
                if (pText) {
                    const body = stripPromptFileHeader(pText);
                    const mode = pPath.slice((PROMPTS_DIR + '/').length, -3);
                    if (body) {
                        MODE_PROMPTS[mode] = body;
                        loadedPrompts.add(mode);
                        if (!PROMPT_MODE_ORDER.includes(mode)) {
                            PROMPT_MODE_ORDER.push(mode);
                            MODE_PROMPT_FILES[mode] = pPath;
                            PROMPT_FILE_MODES[pPath] = mode;
                        }
                    }
                }
            }
        } else {
            try {
                const hasPromptsDir = !rootHandle.isWebDAV || (typeof workspaceDirExists === 'function' && await workspaceDirExists(PROMPTS_DIR));
                const pDir = hasPromptsDir ? await getDirectoryHandleByPath(PROMPTS_DIR, false) : null;
                if (pDir) {
                    for await (const entry of pDir.values()) {
                        if (entry.kind === 'file' && entry.name.endsWith('.md')) {
                            const text = await (await window.getFileByPath(`${PROMPTS_DIR}/${entry.name}`, { handle: entry })).text();
                            const body = stripPromptFileHeader(text);
                            const mode = entry.name.slice(0, -3);
                            if (body) {
                                MODE_PROMPTS[mode] = body;
                                loadedPrompts.add(mode);
                                if (!PROMPT_MODE_ORDER.includes(mode)) {
                                    PROMPT_MODE_ORDER.push(mode);
                                    MODE_PROMPT_FILES[mode] = `${PROMPTS_DIR}/${entry.name}`;
                                    PROMPT_FILE_MODES[`${PROMPTS_DIR}/${entry.name}`] = mode;
                                }
                            }
                        }
                    }
                }
            } catch(e) {}
        }

        if (MODE_PROMPTS.system === undefined) MODE_PROMPTS.system = seedDefaultModePrompts().system;

        for (const mode of PROMPT_MODE_ORDER) {
            if (loadedPrompts.has(mode)) continue;
            const pText = await readDisk(MODE_PROMPT_FILES[mode]);
            if (pText) {
                const body = stripPromptFileHeader(pText);
                if (body) MODE_PROMPTS[mode] = body;
            } else {
                await writeAgentFileToDisk(MODE_PROMPT_FILES[mode], promptFileContent(mode));
            }
        }
        for (const mode of upgradeLegacyModePrompts(MODE_PROMPTS)) {
            await writeAgentFileToDisk(MODE_PROMPT_FILES[mode], promptFileContent(mode));
        }
        window.lsSafeSet('mode_prompts_json', JSON.stringify(MODE_PROMPTS));

        let tDir = null;
        try {
            const hasToolsDir = !rootHandle.isWebDAV || (typeof workspaceDirExists === 'function' && await workspaceDirExists(TOOLS_DIR));
            if (hasToolsDir) {
                tDir = await getDirectoryHandleByPath(TOOLS_DIR, false);
            }
        } catch(e) {}

        const toolsManifestText = await readDisk(TOOLS_FILE);
        let toolsConfig = null;
        if (toolsManifestText) {
            try {
                toolsConfig = JSON.parse(toolsManifestText);
            } catch(e) {}
        }

        if (toolsConfig && typeof toolsConfig === 'object') {
            if (typeof reconcileWorkspaceTools === 'function') {
                await reconcileWorkspaceTools(tDir);
            } else if (typeof setWorkspaceToolsConfig === 'function') {
                setWorkspaceToolsConfig(toolsConfig);
            }
        } else {
            if (typeof reconcileWorkspaceTools === 'function') {
                toolsConfig = await reconcileWorkspaceTools(tDir);
            } else if (typeof setWorkspaceToolsConfig === 'function') {
                toolsConfig = typeof toolsDefaults === 'function' ? toolsDefaults() : {};
                setWorkspaceToolsConfig(toolsConfig);
            }
            if (toolsConfig) {
                await writeAgentFileToDisk(TOOLS_FILE, JSON.stringify(toolsConfig, null, 2) + '\n');
            }
        }

        const activeCfg = typeof getWorkspaceToolsConfig === 'function' ? getWorkspaceToolsConfig() : null;
        if (activeCfg && Array.isArray(activeCfg.customTools)) {
            const filesMap = typeof loadToolFilesState === 'function' ? loadToolFilesState() : {};
            let filesMapChanged = false;
            for (const t of activeCfg.customTools) {
                const fp = t.file || toolFilePath(t.name);
                const diskContent = await readDisk(fp);
                if (diskContent !== null) {
                    registry.files[fp] = diskContent;
                    registry.meta[fp] = { kind: 'file', size: diskContent.length, isBinary: false, virtual: true };
                    filesMap[t.name] = diskContent;
                    filesMapChanged = true;
                } else if (filesMap[t.name]) {
                    registry.files[fp] = filesMap[t.name];
                    registry.meta[fp] = { kind: 'file', size: filesMap[t.name].length, isBinary: false, virtual: true };
                    await writeAgentFileToDisk(fp, filesMap[t.name]);
                }
            }
            if (filesMapChanged && typeof saveToolFilesState === 'function') {
                saveToolFilesState(filesMap);
            }
        }
        if (typeof rebuildToolRegistryFromFiles === 'function') {
            rebuildToolRegistryFromFiles();
        }
        if (typeof registerToolsVirtualFiles === 'function') {
            registerToolsVirtualFiles();
        }

        let vDir = null;
        try {
            const viewersDirPath = typeof VIEWERS_DIR !== 'undefined' ? VIEWERS_DIR : '.agent/viewers';
            const hasViewersDir = !rootHandle.isWebDAV || (typeof workspaceDirExists === 'function' && await workspaceDirExists(viewersDirPath));
            if (hasViewersDir) {
                vDir = await getDirectoryHandleByPath(viewersDirPath, false);
            }
        } catch(e) {}

        if (typeof reconcileWorkspaceViewers === 'function') {
            await reconcileWorkspaceViewers(vDir);
        }
        const activeViewersCfg = typeof getWorkspaceViewersConfig === 'function' ? getWorkspaceViewersConfig() : null;
        if (activeViewersCfg && Array.isArray(activeViewersCfg.customViewers)) {
            const vFilesMap = typeof loadViewerFilesState === 'function' ? loadViewerFilesState() : {};
            let vFilesChanged = false;
            for (const v of activeViewersCfg.customViewers) {
                const key = v.id || v.name;
                if (!key) continue;
                const fp = v.file || viewerFilePath(key);
                const diskContent = await readDisk(fp);
                if (diskContent !== null) {
                    registry.files[fp] = diskContent;
                    registry.meta[fp] = { kind: 'file', size: diskContent.length, isBinary: false, virtual: true };
                    vFilesMap[key] = diskContent;
                    vFilesChanged = true;
                } else if (vFilesMap[key]) {
                    registry.files[fp] = vFilesMap[key];
                    registry.meta[fp] = { kind: 'file', size: vFilesMap[key].length, isBinary: false, virtual: true };
                    await writeAgentFileToDisk(fp, vFilesMap[key]);
                }
            }
            if (vFilesChanged && typeof saveViewerFilesState === 'function') {
                saveViewerFilesState(vFilesMap);
            }
        }
        if (typeof rebuildViewerRegistryFromFiles === 'function') {
            rebuildViewerRegistryFromFiles();
        }
        if (typeof registerViewersVirtualFiles === 'function') {
            registerViewersVirtualFiles();
        }

    } else {
        if (!Array.isArray(MODEL_PROVIDERS) || !MODEL_PROVIDERS.length) {
            await writeAgentFileToDisk(MODELS_FILE, modelsFileContent());
        }
        await writeAgentFileToDisk(CONFIG_FILE, configFileText());

        for (const mode of PROMPT_MODE_ORDER) {
            await writeAgentFileToDisk(MODE_PROMPT_FILES[mode], promptFileContent(mode));
        }

        const cleanDefaults = typeof toolsDefaults === 'function' ? toolsDefaults() : {};
        if (typeof setWorkspaceToolsConfig === 'function') {
            setWorkspaceToolsConfig(cleanDefaults);
        }
        if (typeof saveWorkspaceToolsState === 'function') {
            saveWorkspaceToolsState(wsKey, cleanDefaults);
        }
        await writeAgentFileToDisk(TOOLS_FILE, JSON.stringify(cleanDefaults, null, 2) + '\n');

        if (typeof rebuildToolRegistryFromFiles === 'function') {
            rebuildToolRegistryFromFiles();
        }
        if (typeof registerToolsVirtualFiles === 'function') {
            registerToolsVirtualFiles();
        }

        const cleanViewerDefaults = typeof viewersDefaults === 'function' ? viewersDefaults() : {};
        if (typeof setWorkspaceViewersConfig === 'function') {
            setWorkspaceViewersConfig(cleanViewerDefaults);
        }
        if (typeof saveWorkspaceViewersState === 'function') {
            saveWorkspaceViewersState(wsKey, cleanViewerDefaults, false);
        }
        if (typeof rebuildViewerRegistryFromFiles === 'function') {
            rebuildViewerRegistryFromFiles();
        }
        if (typeof registerViewersVirtualFiles === 'function') {
            registerViewersVirtualFiles();
        }
    }
}

// --- AST_EXPORTS_START ---
window.syncAgentFilesWithWorkspace = syncAgentFilesWithWorkspace;
// --- AST_EXPORTS_END ---

// --- syncWorkspace.js ---
// bumped by every raw write/delete/mkdir/rename; lets a scan detect that it raced a change

        function syncWorkspace(silent = true) {
            if (!rootHandle || state.isSaving) return Promise.resolve();
            // Chain instead of dropping: an explicit refresh must actually run, not be
            // swallowed by a background pass that is already in flight, or a write that
            // just landed on disk can stay invisible to tools for seconds.
            // A job that is queued but has not started yet will still scan after this call, so share it.
            if (syncQueuedJob) {
                if (!silent) syncQueuedJob.silent = false;
                return syncQueuedJob.promise;
            }
            const job = { silent };
            job.promise = syncWorkspaceChain
                .catch(() => {})
                .then(() => { syncQueuedJob = null; return runSyncWorkspace(job.silent); });
            syncQueuedJob = job;
            syncWorkspaceChain = job.promise;
            return job.promise;
        }

// --- AST_EXPORTS_START ---
window.syncWorkspace = syncWorkspace;
// --- AST_EXPORTS_END ---

// --- updateWorkspaceTitle.js ---
// ======================= Virtual workspaces =======================
// An in-memory filesystem that implements the same handle API as the File System Access API
// (getFileHandle / getDirectoryHandle / removeEntry / values / createWritable / move ...), so the
// rest of the app treats it exactly like a real folder. Nothing is written to the user's disk;
// a snapshot is kept in the browser's IndexedDB so the workspace survives a reload.
function updateWorkspaceTitle() {
    const row = document.getElementById('ws-popover-row'), nm = document.getElementById('ws-popover-name'), ic = document.getElementById('ws-popover-icon');
    if (!row || !nm) return;
    if (typeof window.refreshStorageStatus === 'function') window.refreshStorageStatus();
    const name = rootHandle ? (rootHandle.displayName || rootHandle.name) : '';
    const hasWs = !!(rootHandle && name);
    document.body.classList.toggle('has-workspace', hasWs);
    document.body.classList.toggle('no-workspace', !hasWs);
    nm.textContent = name;
    if (ic) ic.textContent = rootHandle && rootHandle.isVirtual ? 'cloud_queue' : (rootHandle && rootHandle.isWebDAV ? 'dns' : 'folder');
    const sideIc = document.getElementById('sidebar-files-icon');
    if (sideIc) sideIc.textContent = rootHandle && rootHandle.isVirtual ? 'cloud_queue' : (rootHandle && rootHandle.isWebDAV ? 'dns' : 'folder');
    row.title = rootHandle ? (rootHandle.isVirtual ? 'Virtual workspace: ' : (rootHandle.isWebDAV ? 'WebDAV workspace: ' : 'Workspace: ')) + name : '';
    row.style.display = name ? 'inline-flex' : 'none';
    const sep = document.getElementById('ws-popover-sep');
    if (sep) sep.style.display = name ? '' : 'none';

    const wsBtn = document.getElementById('btn-workspace-display');
    const wsBtnName = document.getElementById('workspace-btn-name');
    const wsBtnIcon = document.getElementById('workspace-btn-icon');
    if (wsBtn) {
        if (rootHandle && name) {
            wsBtn.style.display = 'inline-flex';
            if (wsBtnName) wsBtnName.textContent = name;
            const iconName = rootHandle.isVirtual ? 'cloud_queue' : (rootHandle.isWebDAV ? 'dns' : 'folder');
            if (wsBtnIcon) wsBtnIcon.textContent = iconName;
            wsBtn.title = (rootHandle.isVirtual ? 'Virtual workspace: ' : (rootHandle.isWebDAV ? 'WebDAV workspace: ' : 'Workspace: ')) + name + ' (Click to switch workspaces)';
            if (!wsBtn._boundClick) {
                wsBtn._boundClick = true;
                wsBtn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    const overlay = document.getElementById('workspaces-popover-overlay');
                    if (overlay && overlay.style.display === 'block') {
                        hideWorkspacePopover();
                    } else {
                        showWorkspacePopover();
                    }
                });
            }
        } else {
            wsBtn.style.display = 'none';
        }
    }

    const btnSession = document.getElementById('btn-session-toggle');
    if (btnSession) btnSession.style.display = (rootHandle && name) ? 'inline-flex' : 'none';

    const btnExit = document.getElementById('btn-exit-workspace');
    if (btnExit) btnExit.style.display = (rootHandle && name) ? 'inline-flex' : 'none';

    const wsSep = document.getElementById('header-ws-sep');
    if (wsSep) wsSep.style.display = (rootHandle && name) ? '' : 'none';

    const sessionSep = document.getElementById('header-session-sep');
    if (sessionSep) sessionSep.style.display = (rootHandle && name) ? '' : 'none';

    const brandBtn = document.getElementById('btn-header-brand');
    if (brandBtn) {
        brandBtn.title = (rootHandle && name) ? 'workbench (click to close workspace)' : 'workbench';
        brandBtn.classList.toggle('can-exit', !!(rootHandle && name));
    }
}

// --- AST_EXPORTS_START ---
window.updateWorkspaceTitle = updateWorkspaceTitle;
// --- AST_EXPORTS_END ---

let _webdavEventSource = null;
let _webdavSseDebounce = null;

function closeWebDAVEvents() {
    _webdavExternalEpoch++;
    if (_webdavEventSource) {
        try { _webdavEventSource.close(); } catch(e) {}
        _webdavEventSource = null;
    }
    if (_webdavSseDebounce) {
        clearTimeout(_webdavSseDebounce);
        _webdavSseDebounce = null;
    }
    window._webdavEventSource = null;
}

function setupWebDAVEvents(handle) {
    closeWebDAVEvents();
    if (!handle || !handle.isWebDAV) return;

    try {
        let subpath = handle.path || '/';
        if (subpath.startsWith('/webdav/')) {
            subpath = subpath.slice('/webdav'.length);
        } else if (subpath === '/webdav') {
            subpath = '/';
        }
        subpath = subpath.replace(/^\/+|\/+$/g, '');

        const base = handle.url.startsWith('http://') || handle.url.startsWith('https://')
            ? handle.url
            : (typeof window !== 'undefined' && window.location ? new URL(handle.url, window.location.href).href : handle.url);
        const sseUrl = new URL('/api/webdav/events', base);
        if (subpath) {
            sseUrl.searchParams.set('path', subpath);
        }

        const es = new EventSource(sseUrl.href);
        _webdavEventSource = es;
        window._webdavEventSource = es;
        let hadDisconnect = false;

        es.onopen = () => {
            // If reconnecting after a drop or server restart, catch up on changes immediately
            if (hadDisconnect) {
                hadDisconnect = false;
                _webdavExternalEpoch++;
                if (rootHandle === handle && !state.isSaving) {
                    syncWorkspace(true);
                }
            }
        };

        es.addEventListener('change', () => {
            _webdavExternalEpoch++;
            clearTimeout(_webdavSseDebounce);
            _webdavSseDebounce = setTimeout(() => {
                if (rootHandle === handle && !state.isSaving) {
                    syncWorkspace(true);
                }
            }, 200);
        });

        es.onerror = () => {
            // Do NOT call es.close() here: standard EventSource automatically reconnects.
            // Mark disconnected so onopen triggers a catch-up sync once reconnected.
            hadDisconnect = true;
        };
    } catch(e) {}
}

window.setupWebDAVEvents = setupWebDAVEvents;
window.closeWebDAVEvents = closeWebDAVEvents;

// --- wsStorageName.js ---
function _normalizeWebdavDirPath(p) {
    const s = p || '/';
    return (s.startsWith('/') ? s : '/' + s).replace(/\/+$/, '') + '/';
}

function entryMatchesHandle(entry, handle) {
    if (!entry || !handle) return false;
    if (handle.isVirtual) {
        const vid = handle.vid || handle._n?._ws?.vid;
        return !!(entry.virtual && vid && entry.vid === vid);
    }
    if (handle.isWebDAV) {
        if (entry.type !== 'webdav') return false;
        if (_normalizeWebdavDirPath(entry.webdavPath) !== _normalizeWebdavDirPath(handle.path)) return false;
        const hUrl = (handle.url || '').replace(/\/+$/, '');
        if (entry.sameOrigin) return hUrl === window.location.origin;
        return (entry.url || '').replace(/\/+$/, '') === hUrl;
    }
    return !!(!entry.virtual && entry.type !== 'webdav' && entry.name === handle.name);
}

function ensureCatalogEntry(handle) {
    if (!handle) return;
    const folders = getRecentFolders();
    const entry = folders.find(f => entryMatchesHandle(f, handle));
    if (entry) {
        if (entry.storageKey) {
            handle._storageKey = entry.storageKey;
        } else {
            const key = handle._storageKey || wsStorageName(handle);
            entry.storageKey = key;
            handle._storageKey = key;
            saveRecentFolders(folders);
        }
    } else if (!handle._storageKey) {
        handle._storageKey = wsStorageName(handle);
    }
}

function wsStorageName(h) {
    if (h && h._storageKey) return h._storageKey;
    if (h && h.isVirtual) return 'virtual_' + h.vid;
    if (h && h.isWebDAV) {
        if (h.wsKey) return h.wsKey;
        const cleanName = (h.name || 'webdav').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 24);
        const raw = `${(h.url || '').toLowerCase()}|${h.path || '/'}|${h.auth?.user || ''}|${h.name || ''}`;
        let h1 = 0xdeadbeef ^ 0, h2 = 0x41c64e6d ^ 0;
        for (let i = 0; i < raw.length; i++) {
            const ch = raw.charCodeAt(i);
            h1 = Math.imul(h1 ^ ch, 2654435761);
            h2 = Math.imul(h2 ^ ch, 1597334677);
        }
        h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
        h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
        const hash = (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
        return `webdav_${cleanName}_${hash}`;
    }
    return h ? h.name : '';
}

// --- AST_EXPORTS_START ---
window.entryMatchesHandle = entryMatchesHandle;
window.ensureCatalogEntry = ensureCatalogEntry;
window.wsStorageName = wsStorageName;
// --- AST_EXPORTS_END ---

// --- workspaceSwitcher.js ---
let _wsPopoverEntries = [];
let _wsPopoverSelectedIdx = 0;
let _wsPopoverBound = false;

function isCurrentWorkspaceEntry(entry) {
    if (!rootHandle || !entry) return false;
    return entryMatchesHandle(entry, rootHandle);
}

function describeWorkspaceEntry(entry) {
    if (entry.virtual) {
        return {
            icon: 'cloud_queue',
            badge: 'Virtual',
            subtitle: 'In-browser workspace'
        };
    }
    if (entry.type === 'webdav') {
        let hostPart = entry.url || '';
        try {
            hostPart = new URL(entry.url).host;
        } catch (e) {}
        const pathPart = entry.webdavPath && entry.webdavPath !== '/' ? entry.webdavPath : '';
        return {
            icon: 'dns',
            badge: 'WebDAV',
            subtitle: `${hostPart}${pathPart}`
        };
    }
    return {
        icon: 'folder',
        badge: 'Local',
        subtitle: 'Local folder'
    };
}

function renderWorkspacePopoverList() {
    const listEl = document.getElementById('workspaces-list');
    const searchEl = document.getElementById('workspace-switcher-search');
    if (!listEl) return;

    const query = (searchEl ? searchEl.value : '').trim().toLowerCase();
    const allFolders = getRecentFolders().filter(f => f.virtual || f.type === 'webdav' || HAS_FS_API);

    const filtered = allFolders.filter(entry => {
        if (!query) return true;
        const meta = describeWorkspaceEntry(entry);
        const haystack = `${entry.name || ''} ${meta.badge} ${meta.subtitle}`.toLowerCase();
        return haystack.includes(query);
    });

    filtered.sort((a, b) => {
        const aCur = isCurrentWorkspaceEntry(a) ? 1 : 0;
        const bCur = isCurrentWorkspaceEntry(b) ? 1 : 0;
        if (aCur !== bCur) return bCur - aCur;
        return (b.lastAccessed || 0) - (a.lastAccessed || 0);
    });

    _wsPopoverEntries = filtered;
    if (_wsPopoverSelectedIdx >= filtered.length) {
        _wsPopoverSelectedIdx = Math.max(0, filtered.length - 1);
    }

    listEl.innerHTML = '';
    if (filtered.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'workspace-list-empty';
        empty.textContent = query ? 'No workspaces match your filter' : 'No saved workspaces';
        listEl.appendChild(empty);
        return;
    }

    filtered.forEach((entry, idx) => {
        const meta = describeWorkspaceEntry(entry);
        const isCurrent = isCurrentWorkspaceEntry(entry);
        const isHighlighted = idx === _wsPopoverSelectedIdx;

        const row = document.createElement('div');
        row.className = `workspace-item-row${isCurrent ? ' active' : ''}${isHighlighted ? ' highlighted' : ''}`;
        row.setAttribute('role', 'option');
        row.setAttribute('aria-selected', isCurrent ? 'true' : 'false');
        row.title = entry.type === 'webdav' ? `${entry.name} (${meta.subtitle})` : entry.name;

        const iconSpan = document.createElement('span');
        iconSpan.className = `icon workspace-item-icon${entry.virtual || entry.type === 'webdav' ? ' filled' : ''}`;
        iconSpan.textContent = meta.icon;
        row.appendChild(iconSpan);

        const info = document.createElement('div');
        info.className = 'workspace-item-info';

        const titleRow = document.createElement('div');
        titleRow.className = 'workspace-item-title-row';

        const nameSpan = document.createElement('span');
        nameSpan.className = 'workspace-item-name';
        nameSpan.textContent = entry.name;
        titleRow.appendChild(nameSpan);

        if (isCurrent) {
            const dot = document.createElement('span');
            dot.className = 'workspace-status-dot';
            dot.title = 'Active workspace';
            titleRow.appendChild(dot);
        }

        const metaRow = document.createElement('div');
        metaRow.className = 'workspace-item-meta';

        const badge = document.createElement('span');
        badge.className = 'workspace-type-badge';
        badge.textContent = meta.badge;
        metaRow.appendChild(badge);

        if (entry.type === 'webdav' && meta.subtitle) {
            const sub = document.createElement('span');
            sub.className = 'workspace-item-subtitle';
            sub.textContent = meta.subtitle;
            metaRow.appendChild(sub);
        }

        info.appendChild(titleRow);
        info.appendChild(metaRow);
        row.appendChild(info);

        if (isCurrent) {
            const curTag = document.createElement('span');
            curTag.className = 'workspace-current-badge';
            curTag.textContent = 'Active';
            row.appendChild(curTag);
        }

        row.addEventListener('mouseenter', () => {
            if (_wsPopoverSelectedIdx !== idx) {
                _wsPopoverSelectedIdx = idx;
                Array.from(listEl.children).forEach((el, i) => {
                    el.classList.toggle('highlighted', i === idx);
                });
            }
        });

        row.addEventListener('click', (e) => {
            e.stopPropagation();
            switchToWorkspaceEntry(entry);
        });

        listEl.appendChild(row);
    });

    const activeRow = listEl.children[_wsPopoverSelectedIdx];
    if (activeRow && typeof activeRow.scrollIntoView === 'function') {
        activeRow.scrollIntoView({ block: 'nearest' });
    }
}

async function switchToWorkspaceEntry(entry) {
    if (!entry) return;
    hideWorkspacePopover();

    if (isCurrentWorkspaceEntry(entry)) return;

    if (state.dirtyFiles && state.dirtyFiles.size > 0) {
        const count = state.dirtyFiles.size;
        const ok = await confirmDialog(
            `You have unsaved changes in ${count} file${count === 1 ? '' : 's'}. Switch workspaces and discard unsaved changes?`,
            { confirmLabel: 'Switch & Discard', danger: true }
        );
        if (!ok) return;
    }

    if (entry.virtual) {
        try {
            const snap = await loadVirtualSnapshot(entry.vid);
            if (!snap) {
                showToast('Virtual workspace data not found', 'error');
                return;
            }
            if (rootHandle) await closeWorkspaceNoConfirm();
            await openVirtualWorkspaceById(entry.vid, snap);
        } catch (err) {
            showToast('Could not open virtual workspace: ' + err.message, 'error');
        }
        return;
    }

    if (entry.type === 'webdav') {
        try {
            const targetUrl = entry.sameOrigin ? window.location.origin : entry.url;
            const handle = new WebDAVDirHandle(targetUrl, entry.webdavPath || '/', entry.auth, entry.name);
            if (entry.storageKey) handle._storageKey = entry.storageKey;
            await handle._checkExists('');
            if (rootHandle) await closeWorkspaceNoConfirm();
            await setWorkspace(handle);
            markRecentFolderAccessed(entry.name, entry);
        } catch (err) {
            showToast('Failed to connect to WebDAV workspace: ' + err.message, 'error');
        }
        return;
    }

    // Local folder workspace: acquire/verify permission before closing current workspace
    let handle = null;
    try {
        const saved = await loadRecentHandleFromDB(entry.name);
        if (saved) {
            let perm = await saved.queryPermission({ mode: 'readwrite' });
            if (perm !== 'granted') {
                perm = await saved.requestPermission({ mode: 'readwrite' });
            }
            if (perm === 'granted') {
                handle = saved;
            }
        }
    } catch (e) {}

    if (!handle) {
        try {
            handle = await pickFolderWithMemory();
        } catch (err) {
            if (err && err.name !== 'AbortError') {
                showToast('Could not open folder: ' + err.message, 'error');
            }
            return;
        }
    }

    if (!handle) return;
    if (rootHandle) await closeWorkspaceNoConfirm();
    await setWorkspace(handle);
    if (handle.name === entry.name) {
        markRecentFolderAccessed(entry.name);
    } else {
        await addToRecentFolders(handle);
    }
}

function _ensureWorkspacePopoverBound() {
    if (_wsPopoverBound) return;
    _wsPopoverBound = true;

    const searchEl = document.getElementById('workspace-switcher-search');
    const closeWsBtn = document.getElementById('btn-popover-close-workspace');
    const openFolderBtn = document.getElementById('btn-ws-pop-open-folder');
    const newVirtualBtn = document.getElementById('btn-ws-pop-new-virtual');
    const connectWebdavBtn = document.getElementById('btn-ws-pop-connect-webdav');

    if (searchEl) {
        searchEl.addEventListener('input', () => {
            _wsPopoverSelectedIdx = 0;
            renderWorkspacePopoverList();
        });
        searchEl.addEventListener('keydown', (e) => {
            if (e.key === 'ArrowDown') {
                e.preventDefault();
                if (_wsPopoverEntries.length > 0) {
                    _wsPopoverSelectedIdx = (_wsPopoverSelectedIdx + 1) % _wsPopoverEntries.length;
                    renderWorkspacePopoverList();
                }
            } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                if (_wsPopoverEntries.length > 0) {
                    _wsPopoverSelectedIdx = (_wsPopoverSelectedIdx - 1 + _wsPopoverEntries.length) % _wsPopoverEntries.length;
                    renderWorkspacePopoverList();
                }
            } else if (e.key === 'Enter') {
                e.preventDefault();
                const chosen = _wsPopoverEntries[_wsPopoverSelectedIdx];
                if (chosen) switchToWorkspaceEntry(chosen);
            } else if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                hideWorkspacePopover();
            }
        });
    }

    if (closeWsBtn) {
        closeWsBtn.addEventListener('click', async (e) => {
            e.stopPropagation();
            hideWorkspacePopover();
            if (state.dirtyFiles && state.dirtyFiles.size > 0) {
                const count = state.dirtyFiles.size;
                const ok = await confirmDialog(
                    `You have unsaved changes in ${count} file${count === 1 ? '' : 's'}. Close workspace and discard unsaved changes?`,
                    { confirmLabel: 'Close & Discard', danger: true }
                );
                if (!ok) return;
            }
            if (rootHandle) await closeWorkspaceNoConfirm();
        });
    }

    if (openFolderBtn) {
        openFolderBtn.addEventListener('click', async (e) => {
            e.stopPropagation();
            hideWorkspacePopover();
            if (typeof window.openLocalFolderPicker === 'function') {
                await window.openLocalFolderPicker();
            }
        });
    }

    if (newVirtualBtn) {
        newVirtualBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            hideWorkspacePopover();
            if (typeof window.openVirtualWorkspaceDialog === 'function') {
                window.openVirtualWorkspaceDialog();
            }
        });
    }

    if (connectWebdavBtn) {
        connectWebdavBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            hideWorkspacePopover();
            if (typeof window.openWebDAVConfig === 'function') {
                window.openWebDAVConfig(null);
            }
        });
    }
}

function showWorkspacePopover() {
    _ensureWorkspacePopoverBound();
    if (typeof hideSessionPopover === 'function') hideSessionPopover();

    const overlay = document.getElementById('workspaces-popover-overlay');
    const popover = document.getElementById('workspaces-popover');
    const wsBtn = document.getElementById('btn-workspace-display');
    const searchEl = document.getElementById('workspace-switcher-search');
    const openFolderBtn = document.getElementById('btn-ws-pop-open-folder');

    if (!overlay || !popover) return;
    if (openFolderBtn) openFolderBtn.style.display = HAS_FS_API ? '' : 'none';

    if (searchEl) searchEl.value = '';
    _wsPopoverSelectedIdx = 0;
    renderWorkspacePopoverList();

    overlay.style.display = 'block';
    if (wsBtn) wsBtn.classList.add('active');

    if (wsBtn) {
        const rect = wsBtn.getBoundingClientRect();
        const popoverWidth = popover.offsetWidth || 380;
        let left = rect.left;
        left = Math.max(10, Math.min(left, window.innerWidth - popoverWidth - 10));
        popover.style.top = (rect.bottom + 8) + 'px';
        popover.style.left = left + 'px';
        popover.style.transform = 'none';
    }

    if (searchEl) {
        requestAnimationFrame(() => searchEl.focus());
    }
}

function hideWorkspacePopover() {
    const overlay = document.getElementById('workspaces-popover-overlay');
    const wsBtn = document.getElementById('btn-workspace-display');
    if (overlay) overlay.style.display = 'none';
    if (wsBtn) wsBtn.classList.remove('active');
}

// --- AST_EXPORTS_START ---
window.showWorkspacePopover = showWorkspacePopover;
window.hideWorkspacePopover = hideWorkspacePopover;
window.renderWorkspacePopoverList = renderWorkspacePopoverList;
window.switchToWorkspaceEntry = switchToWorkspaceEntry;
// --- AST_EXPORTS_END ---