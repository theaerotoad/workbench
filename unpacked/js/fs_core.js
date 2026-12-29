import { state, registry } from './state_manager.js';

export function vfsChanged(n) {
    const r = vfsRoot(n);
    if (!r._ws) return;
    r._dirty = true;
    clearTimeout(r._t);
    r._t = setTimeout(() => vfsFlush(r), 500);
}

export function vfsCheckName(name) {
    if (!name || name === '.' || name === '..' || /[\/\\]/.test(name)) throw new TypeError('Invalid entry name: ' + name);
}

export function vfsErr(name, msg) { return new DOMException(msg, name); }

export function vfsFlushIfDirty() {
    if (window.rootHandle && window.rootHandle.isVirtual && window.rootHandle._n._dirty) return vfsFlush(window.rootHandle);
}

export function vfsSnapToken(s) {
    return s ? (s.token || (s.updated ? 'u' + s.updated : 'legacy')) : null;
}

async function _vfsCasPut(key, expectedBase, record) {
    const db = await window.getDB();
    return await new Promise((resolve) => {
        const tx = db.transaction(window.STORE_HANDLES, 'readwrite');
        const store = tx.objectStore(window.STORE_HANDLES);
        let outcome = null;
        const req = store.get(key);
        req.onsuccess = () => {
            const cur = req.result;
            const curToken = vfsSnapToken(cur);
            if (curToken === expectedBase) {
                store.put(record, key);
                outcome = 'ok';
            } else {
                outcome = { stale: true, deleted: !cur, actualToken: curToken };
            }
        };
        req.onerror = () => {
            outcome = { error: req.error || new Error('IDB get failed') };
        };
        tx.oncomplete = () => resolve(outcome || { error: new Error('IDB CAS incomplete') });
        tx.onerror = () => resolve({ error: tx.error || new Error('IDB transaction error') });
        tx.onabort = () => resolve({ error: tx.error || new Error('IDB transaction aborted') });
    });
}

export async function vfsFlush(h) {
    if (window.isWorkspaceReadOnly?.()) return;
    const r = h instanceof window.VFSNode ? h : h._n;
    if (!r._ws) return;
    clearTimeout(r._t);
    const prev = r._flushPromise || Promise.resolve();
    const run = prev.catch(() => {}).then(async () => {
        if (window.isWorkspaceReadOnly?.() || !r._ws) return;
        const ws = r._ws;
        const collectEntries = () => {
            const entries = [];
            const walk = (node, p) => {
                for (const [k, c] of node.children) {
                    const path = p ? p + '/' + k : k;
                    if (c.kind === 'file') entries.push({ path, kind: 'file', blob: c.blob });
                    else { entries.push({ path, kind: 'directory' }); walk(c, path); }
                }
            };
            walk(r, '');
            return entries;
        };

        try {
            let forkedThisRun = false;
            for (let attempt = 0; attempt < 2; attempt++) {
                if (window.isWorkspaceReadOnly?.() || r._ws !== ws) return;
                r._dirty = false;
                const entries = collectEntries();
                const isFork = !!ws.forkVid;
                const targetVid = isFork ? ws.forkVid : ws.vid;
                const expectedBase = isFork ? ws.forkBase : ws.base;
                const targetName = isFork ? (ws.forkName || r.name) : r.name;
                const key = 'vws_' + targetVid;
                const newToken = typeof window.makeSyncId === 'function'
                    ? window.makeSyncId()
                    : (Date.now().toString(36) + Math.random().toString(36).slice(2));
                const record = {
                    vid: targetVid,
                    name: targetName,
                    entries,
                    updated: Date.now(),
                    token: newToken
                };

                const res = (!isFork && ws.stale)
                    ? { stale: true, deleted: false, forcedStale: true }
                    : await _vfsCasPut(key, expectedBase, record);

                window.wbSyncDebug?.('vfsFlush', {
                    vid: targetVid,
                    isFork,
                    base: expectedBase,
                    newToken,
                    result: res
                });

                if (res === 'ok') {
                    if (isFork) ws.forkBase = newToken;
                    else ws.base = newToken;
                    window.remoteMarkDirty?.('vws', key);
                    if (forkedThisRun && r._ws === ws) {
                        window.scheduleStaleWorkspaceReopen?.();
                    }
                    return;
                }

                if (res && res.stale && !isFork && attempt === 0) {
                    if (r._ws !== ws) return;
                    r._dirty = true;
                    if (typeof window.forkLiveVirtualTree === 'function') {
                        window.forkLiveVirtualTree(r, res.deleted ? 'deleted' : 'changed');
                        forkedThisRun = true;
                        continue;
                    }
                }

                if (res && res.error) {
                    r._dirty = true;
                }
                return;
            }
        } catch (e) {
            r._dirty = true;
        }
    });
    r._flushPromise = run;
    await run;
    if (r._flushPromise === run) r._flushPromise = null;
}

export function vfsPutDir(root, path) {
    let d = root;
    for (const p of path.split('/').filter(Boolean)) {
        let c = d.children.get(p);
        if (!c || c.kind !== 'directory') { c = new window.VFSNode('directory', p, d); d.children.set(p, c); }
        d = c;
    }
    return d;
}

export function vfsPutFile(root, path, blob) {
    const parts = path.split('/').filter(Boolean), fname = parts.pop();
    const d = vfsPutDir(root, parts.join('/'));
    let f = d.children.get(fname);
    if (!f || f.kind !== 'file') { f = new window.VFSNode('file', fname, d); d.children.set(fname, f); }
    f.blob = blob; f.mtime = Date.now();
}

export async function vfsReadBlob(path) {
    if (window.rootHandle) { try { return await getFileByPath(path); } catch (e) {} }
    if (registry.files[path] !== undefined) return new Blob([registry.files[path]]);
    return null;
}

export function vfsRoot(n) { while (n.parent) n = n.parent; return n; }

export function vfsWrap(n) { return n._h || (n._h = n.kind === 'file' ? new window.VFSFileHandle(n) : new window.VFSDirHandle(n)); }

export function resolveRenamePaths(oldPath, newPath, opts = {}) {
    const rawOld = String(oldPath || '').trim().replace(/\\/g, '/');
    const normOld = rawOld.replace(/\/{2,}/g, '/').replace(/^(\.\/)+/, '').replace(/^\/+/, '');
    if (!normOld || normOld.endsWith('/')) {
        return { error: `ERROR: Invalid source file path.` };
    }
    const oldSegs = normOld.split('/');
    if (oldSegs.some(seg => !seg || seg === '.' || seg === '..')) {
        return { error: `ERROR: Source path cannot contain "." or ".." segments.` };
    }

    const rawNew = String(newPath || '').trim().replace(/\\/g, '/');
    if (!rawNew) {
        return { error: `ERROR: Invalid target path.` };
    }
    if (rawNew.endsWith('/')) {
        return { error: `ERROR: Target path must end with a file name.` };
    }

    const treatAsPath = !!(opts && opts.exactPath) || rawNew.includes('/');
    let resolvedNew;
    if (treatAsPath) {
        resolvedNew = rawNew.replace(/\/{2,}/g, '/').replace(/^(\.\/)+/, '').replace(/^\/+/, '');
    } else {
        const oldDir = oldSegs.slice(0, -1).join('/');
        resolvedNew = oldDir ? `${oldDir}/${rawNew}` : rawNew;
    }

    if (!resolvedNew || resolvedNew.endsWith('/')) {
        return { error: `ERROR: Invalid target file path.` };
    }
    const newSegs = resolvedNew.split('/');
    if (newSegs.some(seg => !seg || seg === '.' || seg === '..')) {
        return { error: `ERROR: Target path cannot contain "." or ".." segments.` };
    }
    if (/[<>:"|?*\x00-\x1f]/.test(resolvedNew)) {
        return { error: `ERROR: Target path contains invalid characters.` };
    }

    return { oldPath: normOld, newPath: resolvedNew };
}

function _migrateRenamedPathUI(oldPath, newPath) {
    if (!oldPath || !newPath || oldPath === newPath) return;
    const replaceTab = (fromId, toId) => {
        const idx = state.openTabs.indexOf(fromId);
        if (idx !== -1) state.openTabs[idx] = toId;
        if (state.activeTab === fromId) state.activeTab = toId;
    };
    if (Array.isArray(state.openTabs)) {
        replaceTab(oldPath, newPath);
        replaceTab(`filediff:${oldPath}`, `filediff:${newPath}`);
        replaceTab(`render:${oldPath}`, `render:${newPath}`);
    }
    if (state.currentEditorPath === oldPath) state.currentEditorPath = newPath;
    if (state.currentDiffFilepath === oldPath) state.currentDiffFilepath = newPath;
    if (state.checkpointModalFile === oldPath) state.checkpointModalFile = newPath;

    if (window.monacoModels && window.monacoModels.has(oldPath)) {
        const model = window.monacoModels.get(oldPath);
        window.monacoModels.delete(oldPath);
        window.monacoModels.set(newPath, model);
        if (window.MONACO?.editor?.setModelLanguage && typeof window.langOf === 'function') {
            try { window.MONACO.editor.setModelLanguage(model, window.langOf(newPath)); } catch (_) {}
        }
    }
    if (state.fileBase && state.fileBase.has(oldPath)) {
        state.fileBase.set(newPath, state.fileBase.get(oldPath));
        state.fileBase.delete(oldPath);
    }
    if (state.dirtyFiles && state.dirtyFiles.has(oldPath)) {
        state.dirtyFiles.delete(oldPath);
        state.dirtyFiles.add(newPath);
    }
    if (window.sniffCache && window.sniffCache.has(oldPath)) {
        window.sniffCache.set(newPath, window.sniffCache.get(oldPath));
        window.sniffCache.delete(oldPath);
    }
    if (typeof window.renderTabs === 'function') {
        window.renderTabs();
    }
    const docPathEl = typeof document !== 'undefined' ? document.getElementById('doc-bar-path') : null;
    if (state.activeTab === newPath && docPathEl && docPathEl.textContent === oldPath) {
        docPathEl.textContent = newPath;
    }
    if (typeof window.persistTabState === 'function') {
        window.persistTabState();
    }
}

export async function rawRename(oldPath, newPath, opts = {}) {
    if (window.isWorkspaceReadOnly?.()) throw new Error('Workspace is read-only');
    if (typeof window._bumpFileEpoch === 'function') { window._bumpFileEpoch(oldPath); window._bumpFileEpoch(newPath); }
    window.wsMutationEpoch++;

    const resolved = resolveRenamePaths(oldPath, newPath, opts);
    if (resolved.error) return resolved;

    // Bump the normalized paths too: the pre-resolution bumps above key on the
    // raw arguments, while getFileByPath dedupes on the normalized path.
    if (typeof window._bumpFileEpoch === 'function') { window._bumpFileEpoch(resolved.oldPath); window._bumpFileEpoch(resolved.newPath); }

    const normOldPath = resolved.oldPath;
    const resolvedNewPath = resolved.newPath;

    try {
        const oldMeta = registry.meta[normOldPath];
        if (!oldMeta) return { error: `ERROR: ${normOldPath} not found` };
        if (oldMeta.kind === 'directory') {
            return { error: `ERROR: Renaming directories is not supported (${normOldPath}).` };
        }

        if (normOldPath === resolvedNewPath) {
            return { ok: true, resolvedNewPath, unchanged: true };
        }

        const existingTarget = registry.meta[resolvedNewPath];
        if (existingTarget) {
            const what = existingTarget.kind === 'directory' ? 'directory' : 'file';
            return { error: `ERROR: Cannot rename to ${resolvedNewPath}: a ${what} already exists at that path.` };
        }

        const newParts = resolvedNewPath.split('/');
        const newName = newParts[newParts.length - 1];
        const targetDirPath = newParts.slice(0, -1).join('/');
        const isBinary = !!oldMeta.isBinary || (window.BINARY_EXT_DEFINITE && window.BINARY_EXT_DEFINITE.test(normOldPath));

        let oldContent;
        if (isBinary) {
            if (window.rootHandle) {
                try {
                    const f = await getFileByPath(normOldPath, { noJoin: true });
                    oldContent = new Uint8Array(await f.arrayBuffer());
                } catch (_) {}
            }
            if (oldContent === undefined && registry.files[normOldPath] !== undefined) {
                oldContent = registry.files[normOldPath];
            }
        } else {
            oldContent = await window.readFileContent(normOldPath);
        }
        if (oldContent === undefined) return { error: `ERROR: Content for ${normOldPath} not found.` };

        let nativeMoveSuccess = false;
        let fileHandle = oldMeta.handle;

        if (window.rootHandle) {
            const oldHandle = await getHandleByPath(normOldPath);
            if (oldHandle && typeof oldHandle.move === 'function') {
                try {
                    const parentDirHandle = targetDirPath === ''
                        ? window.rootHandle
                        : await getDirectoryHandleByPath(targetDirPath, true);

                    if (parentDirHandle) {
                        await oldHandle.move(parentDirHandle, newName);
                        fileHandle = oldHandle;
                        nativeMoveSuccess = true;
                    }
                } catch (e) {
                    console.warn(`Native move() rejected by browser, falling back: ${e.message}`);
                }
            }
        }

        if (nativeMoveSuccess) {
            delete registry.meta[normOldPath];
            delete registry.files[normOldPath];
            const nextMeta = {
                kind: 'file',
                size: oldMeta.size || 0,
                isBinary,
                handle: fileHandle
            };
            if (oldMeta.encoding) nextMeta.encoding = oldMeta.encoding;
            if (oldMeta.mtime !== undefined) nextMeta.mtime = oldMeta.mtime;
            registry.meta[resolvedNewPath] = nextMeta;
            if (!isBinary) {
                registry.files[resolvedNewPath] = oldContent;
            }
        } else {
            if (oldMeta.encoding) registry.meta[resolvedNewPath] = { kind: 'file', encoding: oldMeta.encoding };
            await window.rawWrite(resolvedNewPath, oldContent);
            await window.rawDelete(normOldPath);
            if (isBinary && registry.meta[resolvedNewPath]) {
                registry.meta[resolvedNewPath].isBinary = true;
            }
        }

        if (targetDirPath) {
            let built = '';
            for (const seg of targetDirPath.split('/')) {
                built = built ? `${built}/${seg}` : seg;
                if (!registry.meta[built]) registry.meta[built] = { kind: 'directory' };
            }
        }

        _migrateRenamedPathUI(normOldPath, resolvedNewPath);

        window.wsMutationEpoch++;
        return { ok: true, resolvedNewPath };
    } catch(e) {
        return { error: `ERROR: ${e.message}` };
    }
}

export async function writeAgentFileToDisk(filePath, content) {
 if (window.isWorkspaceReadOnly?.()) return;
 if (!window.rootHandle) return;
 if (window.rootHandle.isWebDAV && window.AppConfig.get('webdav-sync-agent') !== 'true') return;
 try {
  await fs.ensureParentDirs(filePath, { track: false });
  await window.rawWrite(filePath, content);

  // Immediately update registry cache to satisfy concurrent workspace scans
  if (window.registry) {
   window.registry.files[filePath] = content;
   if (!window.registry.meta[filePath]) {
    window.registry.meta[filePath] = { kind: 'file', size: content.length, isBinary: false, virtual: true };
   }
  }
 } catch(e) {
  console.warn('Failed to sync agent file to disk:', filePath, e);
 }
}

// Awaited, reporting variant for migration writes: returns true only on a real disk write.
export async function writeAgentFileToDiskAsync(filePath, content) {
 if (window.isWorkspaceReadOnly?.()) return false;
 if (!window.rootHandle) return false;
 if (window.rootHandle.isWebDAV && window.AppConfig.get('webdav-sync-agent') !== 'true') return false;
 try {
  await fs.ensureParentDirs(filePath, { track: false });
  await window.rawWrite(filePath, content);
  if (window.registry) {
   window.registry.files[filePath] = content;
   if (!window.registry.meta[filePath]) {
    window.registry.meta[filePath] = { kind: 'file', size: content.length, isBinary: false, virtual: true };
   }
  }
  return true;
 } catch(e) {
  console.warn('Failed to sync agent file to disk:', filePath, e);
  return false;
 }
}
window.writeAgentFileToDiskAsync = writeAgentFileToDiskAsync;

export async function writeDisk(filePath, content, opts) {
    const isFromLLMTool = !!(opts && opts.fromLLMTool);
    const sessionId = (opts && opts.sessionId) || state.activeSessionId;
    const isLive = sessionId === state.activeSessionId;

    if (isFromLLMTool && isSecurityProtectedPath(filePath)) {
        window.print(`<span class="red">[blocked] ${window.escapeHTML(filePath)} is a protected path and can't be written by a tool call.</span>`, "", sessionId);
        return { output: `ERROR: ${filePath} is a protected path and cannot be written by a tool call.` };
    }

    const LLM_BLOCKED_FILES = [window.MODELS_FILE, window.CONFIG_FILE];
    if (isFromLLMTool && (LLM_BLOCKED_FILES.includes(filePath) || window.isPromptFileMode(filePath))) {
        window.print(`<span class="red">[blocked] ${window.escapeHTML(filePath)} is user-owned and can't be written by a tool call.</span>`, "", sessionId);
        return { output: `ERROR: ${filePath} is read-only to tools. This is an app/settings file the model cannot change.` };
    }

    if (window.isAttachmentPath(filePath)) {
        if (isFromLLMTool) {
            window.print(`<span class="red">[blocked] ${window.escapeHTML(filePath)} is a read-only session attachment and can't be written by a tool call.</span>`, "", sessionId);
            return { output: `ERROR: ${filePath} is a read-only session attachment. Attachments cannot be created, edited, or deleted by tools.` };
        }
        window.print(`<span class="red">[blocked] Session attachments are read-only and cannot be modified.</span>`, "", sessionId);
        return;
    }

    if (window.isToolFilePath(filePath) && isFromLLMTool) {
        const toolName = filePath.slice((window.TOOLS_DIR + '/').length, -3);
        const existingTool = window.toolRegistry[toolName];
        if (existingTool && existingTool.locked) {
            window.print(`<span class="red">[blocked] "${window.escapeHTML(toolName)}" is locked and can't be modified by a tool call. Unlock it in Settings -> Tools first.</span>`, "", sessionId);
            return { output: `ERROR: Tool "${toolName}" is locked. Ask the user to unlock it in Settings -> Tools before you can modify it.` };
        }
    }

    if (window.isAgentPath(filePath) && !window.isVirtualAgentFile(filePath) && !filePath.startsWith('.agent/background.')) {
        window.print(`<span class="red">[blocked] Creation of files/folders inside .agent is not allowed.</span>`, "", sessionId);
        return;
    }

    if (isFromLLMTool && window.isAgentPath(filePath) && !window.isToolFilePath(filePath)) {
        const perm = await window.checkPermission('.agent', `Edit ${filePath}`, sessionId);
        if (!perm.allowed) {
            window.print(`<span class="red">[permission denied] ${window.escapeHTML(filePath)}</span>`, "", sessionId);
            return;
        }
    }

    if (window.isToolFilePath(filePath)) {
        registry.files[filePath] = content;
        registry.meta[filePath] = { kind: 'file', size: content.length, isBinary: false, virtual: true };
        const toolName = filePath.slice((window.TOOLS_DIR + '/').length, -3);
        window.persistToolFile(toolName, content);
        window.unmarkToolDeleted(toolName);
        window.rebuildToolRegistryFromFiles();
        window.renderToolsList();
        window.renderExplorerTree();
        const parsedTool = window.toolRegistry[toolName];
        if (parsedTool && parsedTool.error) {
            window.print(`<span class="yellow">[tools] Saved ${window.escapeHTML(filePath)}, but: ${window.escapeHTML(parsedTool.error)}</span>`);
        }
        return { handled: true };
    }

    if (filePath === window.MODELS_FILE) {
        let parsed;
        try {
            parsed = JSON.parse(content);
            const norm = window.normalizeOrMigrateModelsData ? window.normalizeOrMigrateModelsData(parsed, 'write') : null;
            if (!norm) throw new Error('must be a v1 array or v2 envelope {version, providers, defaults}');
            const requiredProviderFields = ['provider', 'url', 'models'];
            const requiredModelFields = ['name'];
            const providerIds = new Set();
            const modelUuids = new Set();
            norm.providers.forEach((p, pi) => {
                const missing = requiredProviderFields.filter(f => !p[f]);
                if (missing.length > 0) throw new Error(`Provider at index ${pi} is missing required field(s): ${missing.join(', ')}`);
                if (!Array.isArray(p.models) || p.models.length === 0) throw new Error(`Provider "${p.provider}" must have a non-empty "models" array`);
                const pid = p.id || p.provider;
                if (providerIds.has(pid)) throw new Error(`Duplicate provider id/name: ${pid}`);
                providerIds.add(pid);
                const modelIds = new Set();
                p.models.forEach((m, mi) => {
                    const missingM = requiredModelFields.filter(f => !m[f]);
                    if (missingM.length > 0) throw new Error(`Model at index ${mi} in provider "${p.provider}" is missing required field(s): ${missingM.join(', ')}`);
                    const mid = m.id || m.name;
                    if (modelIds.has(mid)) throw new Error(`Duplicate model "${mid}" within provider "${p.provider}"`);
                    modelIds.add(mid);
                    if (m.uuid) { if (modelUuids.has(m.uuid.toLowerCase())) throw new Error(`Duplicate model uuid: ${m.uuid}`); modelUuids.add(m.uuid.toLowerCase()); }
                });
            });
            window.applyModelRegistry(norm.providers, norm.defaults);
        } catch(e) {
            window.print(`<span class="red">[models] Invalid JSON, not saved: ${window.escapeHTML(e.message)}</span>`);
            return { output: `ERROR: ${window.MODELS_FILE} must be a v2 envelope {version: 2, providers: [{id, provider, url, models: [{name, uuid, type, params}]}], defaults}, or a legacy v1 array. ${e.message}` };
        }
        window.saveModels();
        window.registerModelsVirtualFile();
        window.renderModelDropdown();
        window.renderExplorerTree();
        return { handled: true };
    }

    if (filePath === window.CONFIG_FILE) {
        let parsed;
        try {
            const topLevelKeyRegex = /[{,]\s*"([^"]+)"\s*:/g;
            const keyMatches = [...content.matchAll(topLevelKeyRegex)];
            const keys = keyMatches.map(m => m[1]);
            const seen = new Set();
            const duplicates = keys.filter(k => seen.size === seen.add(k).size);
            if (duplicates.length > 0) {
                throw new Error(`Duplicate key(s): ${[...new Set(duplicates)].join(', ')}`);
            }
            parsed = JSON.parse(content);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('root must be a JSON object');
        } catch(e) {
            window.print(`<span class="red">[config] Invalid JSON, not saved: ${window.escapeHTML(e.message)}</span>`);
            return { output: `ERROR: ${window.CONFIG_FILE} must be a JSON object. ${e.message}` };
        }
        window.AppConfig.replaceAll(parsed);
        window.registerConfigVirtualFile();
        window.applyConfigToUI();
        window.updateGenGlow();
        return { handled: true };
    }

    if (window.isPromptFileMode(filePath)) {
        const mode = window.PROMPT_FILE_MODES[filePath];
        const res = window.applyPromptFile(mode, content);
        window.registerPromptsVirtualFile();
        window.renderExplorerTree();
        if (res.error) {
            window.print(`<span class="yellow">[prompts] ${window.escapeHTML(res.error)}</span>`);
        }
        return { handled: true };
    }

    const writeRes = isFromLLMTool
        ? await fs.write(filePath, content, { sessionId, mode: 'tool' })
        : await fs.write(filePath, content, { sessionId, mode: 'editor' });
    if (writeRes && writeRes.error) {
        return { output: writeRes.error };
    }

    if (state.fileBase) state.fileBase.set(filePath, content);
    window.clearFileDirty(filePath);

    if (!isLive) return;

    const m = window.monacoModels.get(filePath);
    if (m && m.getValue() !== content) {
        if (typeof window.setModelFromDisk === 'function') {
            window.setModelFromDisk(filePath, m, content);
        } else {
            window.withDirtyTrackingSuppressed(() => m.setValue(content));
        }
    }

    if (state.activeTab === `filediff:${filePath}`) {
        window.renderFileDiffView(filePath);
    }

    if (state.activeTab === filePath && state.editorViewMode === 'preview') {
        window.updateHtmlPreview();
    }

    if (state.openTabs.includes(`render:${filePath}`)) {
        window.updateMarkdownPreview(filePath, content);
    }
}

export async function readFileTextSniffed(file) {
    const head = new Uint8Array(await file.slice(0, window.SNIFF_BYTES).arrayBuffer());
    const s = sniffBytes(head, file.size > head.length);
    if (s.binary) return { binary: true, text: null, encoding: null };
    const label = window.encodingLabel(s.encoding);
    const text = label === 'utf-8'
        ? await file.text()
        : new TextDecoder(label).decode(await file.arrayBuffer());
    return { binary: false, text, encoding: s.encoding };
}

const IMAGE_BLOB_CACHE_MAX = 128;

function _getImageBlobCache() {
    if (!(window._imageBlobCache instanceof Map)) {
        window._imageBlobCache = new Map();
    }
    return window._imageBlobCache;
}

function _getImageBlobInflight() {
    if (!(window._imageBlobInflight instanceof Map)) {
        window._imageBlobInflight = new Map();
    }
    return window._imageBlobInflight;
}

function _imageBlobCacheKeyAndHint(filepath) {
    const wsKey = window.wsStorageName && window.rootHandle ? window.wsStorageName(window.rootHandle) : 'none';
    const meta = registry.meta[filepath];
    const fileRef = registry.files[filepath];
    const epoch = window.wsMutationEpoch || 0;
    const hint = meta
        ? `${epoch}:${meta.size ?? ''}:${meta.mtime ?? ''}`
        : `${epoch}:${fileRef ? (fileRef.size || fileRef.length || 0) : 0}`;
    return { key: `${wsKey}\0${filepath}`, hint };
}

export function getCachedImageBlobUrl(filepath) {
    if (!filepath) return null;
    const fileRef = registry.files[filepath];
    if (typeof fileRef === 'string' && fileRef.startsWith('data:')) {
        return fileRef;
    }
    const cache = _getImageBlobCache();
    const { key, hint } = _imageBlobCacheKeyAndHint(filepath);
    const entry = cache.get(key);
    if (entry && entry.hint === hint && entry.url) {
        return entry.url;
    }
    return null;
}

export function invalidateImageBlobCache(urlOrPath) {
    if (!urlOrPath || !(window._imageBlobCache instanceof Map)) return;
    const suffix = '\0' + urlOrPath;
    for (const [k, v] of window._imageBlobCache.entries()) {
        if ((v && v.url === urlOrPath) || k.endsWith(suffix)) {
            window._imageBlobCache.delete(k);
        }
    }
}

export async function readImageBlobUrl(filepath) {
    if (!filepath) return null;

    const cached = getCachedImageBlobUrl(filepath);
    if (cached) return cached;

    const { key, hint } = _imageBlobCacheKeyAndHint(filepath);
    const inflightKey = `${key}\0${hint}`;
    const inflight = _getImageBlobInflight();
    if (inflight.has(inflightKey)) {
        return inflight.get(inflightKey);
    }

    const loadPromise = (async () => {
        try {
            let blob = null;
            if (window.rootHandle) {
                try {
                    const file = await getFileByPath(filepath);
                    const mime = file.type || (window.guessImageMimeType ? window.guessImageMimeType(filepath) : '') || 'image/png';
                    blob = file.slice(0, file.size, mime);
                } catch (e) {}
            }
            if (!blob && registry.files[filepath] !== undefined) {
                const val = registry.files[filepath];
                if (val instanceof Blob) {
                    blob = val;
                } else if (typeof val === 'string' && val.startsWith('data:')) {
                    return val;
                } else {
                    const mime = (window.guessImageMimeType ? window.guessImageMimeType(filepath) : '') || 'image/png';
                    blob = new Blob([val], { type: mime });
                }
            }
            if (blob) {
                const url = URL.createObjectURL(blob);
                const cache = _getImageBlobCache();
                if (cache.size >= IMAGE_BLOB_CACHE_MAX) {
                    const oldestKey = cache.keys().next().value;
                    if (oldestKey !== undefined) cache.delete(oldestKey);
                }
                cache.set(key, { hint, url });
                return url;
            }
        } catch (e) {
            console.warn('readImageBlobUrl error for', filepath, e);
        } finally {
            inflight.delete(inflightKey);
        }
        return null;
    })();

    inflight.set(inflightKey, loadPromise);
    return loadPromise;
}

export async function readImageDataUrl(filepath) {
    if (!window.isImageFilePath(filepath)) return null;

    if (typeof registry.files[filepath] === 'string' && registry.files[filepath].startsWith('data:')) {
        return registry.files[filepath];
    }

    if (!registry.meta[filepath]?.handle && !window.rootHandle) {
        if (registry.files[filepath] instanceof Blob) {
            const blob = registry.files[filepath];
            return await new Promise((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = () => resolve(reader.result);
                reader.onerror = () => reject(reader.error || new Error('Failed to read file'));
                reader.readAsDataURL(blob);
            });
        }
        return null;
    }

    try {
        const file = await getFileByPath(filepath);
        const mime = file.type || (window.guessImageMimeType ? window.guessImageMimeType(filepath) : '') || 'image/png';
        const blob = file.slice(0, file.size, mime);
        return await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result);
            reader.onerror = () => reject(reader.error || new Error('Failed to read file'));
            reader.readAsDataURL(blob);
        });
    } catch (e) {
        return null;
    }
}

export function sniffBytes(u8, partial) {
    const n = u8.length;
    if (n === 0) return { binary: false, encoding: 'utf-8' };
    const starts = (sig) => n >= sig.length && sig.every((b, i) => u8[i] === b);

    const controlRatio = (text) => {
        let bad = 0;
        for (let i = 0; i < text.length; i++) {
            const c = text.charCodeAt(i);
            if ((c < 0x20 && c !== 9 && c !== 10 && c !== 12 && c !== 13 && c !== 27) || c === 0xFFFD) bad++;
        }
        return text.length ? bad / text.length : 0;
    };

    if (starts([0xEF, 0xBB, 0xBF])) return { binary: false, encoding: 'utf-8-bom' };
    if (starts([0xFF, 0xFE, 0x00, 0x00]) || starts([0x00, 0x00, 0xFE, 0xFF])) return { binary: true, encoding: null };
    const utf16 = starts([0xFF, 0xFE]) ? 'utf-16le' : (starts([0xFE, 0xFF]) ? 'utf-16be' : null);
    if (utf16) {
        const text = new TextDecoder(utf16).decode(u8.subarray(0, n - (n % 2)));
        return controlRatio(text) > 0.05 ? { binary: true, encoding: null } : { binary: false, encoding: utf16 };
    }

    for (const sig of window.BINARY_MAGIC) if (starts(sig)) return { binary: true, encoding: null };

    let suspicious = 0;
    for (let i = 0; i < n; i++) {
        const b = u8[i];
        if (b === 0) return { binary: true, encoding: null }; 
        if ((b < 0x20 && b !== 9 && b !== 10 && b !== 12 && b !== 13 && b !== 27) || b === 0x7F) suspicious++;
    }
    if (suspicious / n > 0.05) return { binary: true, encoding: null };

    try {
        new TextDecoder('utf-8', { fatal: true }).decode(u8, { stream: !!partial });
        return { binary: false, encoding: 'utf-8' };
    } catch (e) {
        return { binary: false, encoding: 'windows-1252' };
    }
}

export async function sniffWorkspaceFile(fp) {
    const root = window.rootHandle;
    const meta = registry.meta[fp];
    const hasFreshMetaSig = !!(
        root && root.isWebDAV && meta &&
        typeof meta.size === 'number' && meta.mtime !== undefined &&
        meta._freshRoot === root && meta._freshEpoch === window.wsMutationEpoch
    );
    const metaSig = hasFreshMetaSig ? `m:${meta.size}:${meta.mtime}` : null;
    if (metaSig) {
        const cached = window.sniffCache.get(fp);
        if (cached && cached.metaSig === metaSig) return cached;
    }

    // Fetch the File through the shared helper: it dedupes against
    // readFileContent() and every other getFile() caller on this path and
    // owns AbortError retry (3 attempts, handle re-resolved each time).
    // A missing handle still surfaces as the legacy 'no handle' error.
    let file;
    try {
        file = await getFileByPath(fp, { root });
    } catch (e) {
        if (e && (e.name === 'NotFoundError' || e.name === 'TypeMismatchError' || e.message === `File not found: ${fp}`)) {
            throw new Error('no handle');
        }
        throw e;
    }
    const sig = `${file.size}:${file.lastModified}`;
    const hit = window.sniffCache.get(fp);
    if (hit && hit.sig === sig) {
        if (metaSig && hit.metaSig !== metaSig) hit.metaSig = metaSig;
        return hit;
    }
    const head = new Uint8Array(await file.slice(0, window.SNIFF_BYTES).arrayBuffer());
    const s = sniffBytes(head, file.size > head.length);
    const res = { sig, metaSig, binary: s.binary, encoding: s.encoding };
    window.sniffCache.set(fp, res);

    // On WebDAV, the helper's getFile() already fetched the full response;
    // cache decoded text so an immediately following readFile() doesn't
    // perform a second HTTP GET.
    if (root && root.isWebDAV && !s.binary && window.rootHandle === root &&
        registry.files[fp] === undefined &&
        (typeof window.isFileDirty !== 'function' || !window.isFileDirty(fp)) &&
        file.size <= 16 * 1024 * 1024) {
        try {
            const label = window.encodingLabel(s.encoding);
            const text = label === 'utf-8'
                ? await file.text()
                : new TextDecoder(label).decode(await file.arrayBuffer());
            if (window.rootHandle === root && registry.files[fp] === undefined) {
                registry.files[fp] = text;
                if (meta) {
                    meta.isBinary = false;
                    meta.encoding = s.encoding;
                    meta.size = file.size;
                    if (file.lastModified) {
                        const fileMtimeSec = file.lastModified / 1000;
                        if (meta.mtime === undefined || Math.abs(meta.mtime - fileMtimeSec) >= 1.5) {
                            meta.mtime = fileMtimeSec;
                        }
                        meta._syncedMtime = meta.mtime;
                        meta._syncedSize = file.size;
                    }
                }
            }
        } catch (_) {}
    }
    return res;
}

export function isBinaryByExtension(name) {
    return window.BINARY_EXT_DEFINITE.test(name) || window.BINARY_EXT_AMBIGUOUS.test(name);
}

export function isBinaryContent(s) {
    if (!s) return false;
    if (typeof s !== 'string') return true;
    const sampleLen = Math.min(s.length, 4096);
    const sample = s.slice(0, sampleLen);
    const nullCount = (sample.match(/\u0000/g) || []).length;
    const nonPrintableCount = (sample.match(/[^\x09\x0A\x0D\x20-\x7E\u00A0-\uFFFF]/g) || []).length;
    const replacementCount = (sample.match(/\uFFFD/g) || []).length;
    return sampleLen > 0 && (
        nullCount > 0 ||
        (nonPrintableCount / sampleLen) > 0.05 ||
        (replacementCount / sampleLen) > 0.02
    );
}

export async function resolveIsBinary(fp) {
    const meta = registry.meta[fp];
    if (!meta || meta.kind !== 'file') return false;
    if (meta.virtual || !window.rootHandle) return !!meta.isBinary;
    if (typeof window.isFileDirty === 'function' && window.isFileDirty(fp)) return false;
    if (window.BINARY_EXT_DEFINITE.test(fp)) {
        meta._isBinaryConfirmed = true;
        return true;
    }
    try {
        const r = await sniffWorkspaceFile(fp);
        meta.isBinary = r.binary;
        meta._isBinaryConfirmed = true;
        if (r.encoding) meta.encoding = r.encoding; else delete meta.encoding;
        return r.binary;
    } catch (e) {
        // Sniff failed: meta.isBinary still holds the extension hint only.
        // Mark it unconfirmed so switchTab re-sniffs next time instead of
        // trusting a stale hint (e.g. .mid sniffed as binary once, then the
        // scan re-stamped isBinary: false and the hint won).
        meta._isBinaryConfirmed = false;
        return !!meta.isBinary;
    }
}

export function encodeForDisk(content, enc, path) {
    if (!enc || enc === 'utf-8' || typeof content !== 'string') return content;
    if (enc === 'utf-8-bom') return new Blob([new Uint8Array([0xEF, 0xBB, 0xBF]), content]);
    if (enc === 'utf-16le' || enc === 'utf-16be') {
        const le = enc === 'utf-16le';
        const buf = new Uint8Array(2 + content.length * 2);
        buf[0] = le ? 0xFF : 0xFE; buf[1] = le ? 0xFE : 0xFF;
        for (let i = 0; i < content.length; i++) {
            const c = content.charCodeAt(i);
            buf[2 + i * 2] = le ? (c & 0xFF) : (c >> 8);
            buf[3 + i * 2] = le ? (c >> 8) : (c & 0xFF);
        }
        return buf;
    }
    if (enc === 'windows-1252') {
        if (!window._cp1252Rev) {
            const d = new TextDecoder('windows-1252');
            window._cp1252Rev = new Map();
            for (let b = 0; b < 256; b++) window._cp1252Rev.set(d.decode(new Uint8Array([b])), b);
        }
        const out = new Uint8Array(content.length);
        for (let i = 0; i < content.length; i++) {
            const b = window._cp1252Rev.get(content[i]);
            if (b === undefined) {
                const err = new Error(`Cannot write ${path}: the file is encoded as windows-1252 and the new content contains a character it cannot represent ("${content[i]}"). Replace it (for example with plain ASCII).`);
                err.encodingError = true;
                throw err;
            }
            out[i] = b;
        }
        return out;
    }
    return content;
}

export async function getDirectoryHandleByPath(dirpath, create = false, root = window.rootHandle) {
    if (!root) return null;
    if (!dirpath || dirpath === '/') return root;
    const parts = dirpath.split('/').filter(Boolean);
    let curr = root;
    for (const part of parts) {
        curr = await curr.getDirectoryHandle(part, { create });
    }
    return curr;
}

export async function getHandleByPath(filepath, create = false, root = window.rootHandle) {
    if (!root) return null;
    const parts = filepath.split('/').filter(Boolean);
    let curr = root;
    for (let i = 0; i < parts.length - 1; i++) {
        curr = await curr.getDirectoryHandle(parts[i], { create });
    }
    return await curr.getFileHandle(parts[parts.length - 1], { create });
}

// Key normalization for the getFileByPath dedupe map. Registry paths are
// already normalized; this only strips leading '/' and empty/'.' segments so
// that 'a//b', '/a/b' and 'a/b' share one in-flight entry. No '..' handling.
function _normalizeGetFileKey(filepath) {
    if (typeof filepath !== 'string') return filepath;
    return filepath.split('/').filter((seg) => seg !== '' && seg !== '.').join('/');
}

// Per-path in-flight map for handle.getFile() calls that must not be cached
// as text (binary blobs, stats, conflict checks). Same dedupe + retry shape
// as _inFlightReads in fs.js, keyed by normalized path, not by handle
// identity: Chrome aborts concurrent getFile() calls on the same file even
// via two distinct handle objects resolved by getHandleByPath().
// Scope: readFileContent() and sniffWorkspaceFile() now fetch their File
// through this helper, so all hot-path reads dedupe on the same map. The
// _inFlightReads text-level dedupe in fs.js remains on top of it.
const _getFileInflight = new Map(); // key -> { root, p, fileEpoch }

export async function getFileByPath(filepath, opts = {}) {
    // Captured synchronously, before any await, so two callers racing on the
    // same path cannot both miss the in-flight entry. `root` and `key` are
    // captured once and never re-read, so a workspace switch mid-operation
    // cannot join (or populate) state for the new root. The *handle* is
    // deliberately not captured: it is resolved on each retry attempt (see
    // the loop below), because meta.handle can be swapped mid-read.
    const root = opts.root !== undefined ? opts.root : window.rootHandle;
    const key = opts.key !== undefined ? opts.key : _normalizeGetFileKey(filepath);
    const epochKey = 'epochKey' in opts ? opts.epochKey : (opts.key !== undefined ? null : key);
    const fileEpoch = (epochKey == null || typeof window._fileEpoch !== 'function')
        ? null : window._fileEpoch(epochKey);
    const metaHandle = (opts.metaHandleOnly || opts.handle !== undefined)
        ? null : (registry.meta[filepath]?.handle || null);
    const preferredHandle = opts.handle !== undefined ? opts.handle : metaHandle;

    if (!opts.noJoin) {
        const existing = _getFileInflight.get(key);
        if (existing && existing.root === root && existing.fileEpoch === fileEpoch) {
            return existing.p;
        }
    }

    const p = (async () => {
        try {
            for (let attempt = 0; ; attempt++) {
                try {
                    // Re-resolve the handle on every retry: the entry-captured
                    // meta.handle may have been swapped by mergeWorkspaceMeta
                    // or invalidated by a rename, and re-hitting the same stale
                    // handle is exactly what re-aborts. Caller-supplied
                    // opts.handle (entry/.git/drop handles) is kept as-is.
                    let handle = (attempt === 0) ? preferredHandle
                        : (opts.handle !== undefined ? opts.handle : null);
                    if (!handle && !opts.metaHandleOnly) {
                        try {
                            handle = await getHandleByPath(filepath, false, root);
                        } catch (e) {
                            // A throwing resolution (NotFoundError) is "no handle"
                            // for allowNullHandle callers, not a read error.
                            if (opts.allowNullHandle) handle = null;
                            else throw e;
                        }
                    } else if (!handle && opts.metaHandleOnly) {
                        handle = registry.meta[filepath]?.handle || null;
                    }
                    if (!handle) {
                        if (opts.allowNullHandle) return null;
                        throw new Error(`File not found: ${filepath}`);
                    }
                    return await handle.getFile();
                } catch (e) {
                    if (e && e.name === 'AbortError' && attempt < 3) {
                        await new Promise((r) => setTimeout(r, 60 * (attempt + 1)));
                        continue;
                    }
                    throw e;
                }
            }
        } finally {
            if (!opts.noJoin) {
                const cur = _getFileInflight.get(key);
                if (cur && cur.p === p) _getFileInflight.delete(key);
            }
        }
    })();

    if (!opts.noJoin) _getFileInflight.set(key, { root, p, fileEpoch });
    return p;
}

export async function fileExistsOnDisk(filePath) {
    if (!window.rootHandle) return false;
    try {
        const handle = await getHandleByPath(filePath);
        if (!handle) return false;
        if (handle.isWebDAV && typeof handle._statKind === 'function') {
            return (await handle._statKind()) === 'file';
        }
        return true;
    } catch(e) {
        return false;
    }
}

export async function workspaceDirExists(dirPath) {
    if (!dirPath) return true;
    const meta = registry.meta[dirPath];
    if (meta && meta.kind === 'directory') return true;
    if (!window.rootHandle) return false;
    try {
        const h = await getDirectoryHandleByPath(dirPath, false);
        if (!h) return false;
        if (h.isWebDAV && typeof h._statKind === 'function') {
            return (await h._statKind()) === 'directory';
        }
        return true;
    } catch (e) {
        return false;
    }
}

export const BINARY_BACKUP_MAX_FILE_BYTES = 5 * 1024 * 1024;     // 5 MB per deleted binary file
export const BINARY_BACKUP_MAX_SESSION_BYTES = 25 * 1024 * 1024; // 25 MB total binary backups per session

const _BIN_B64_CHUNK = 32768;

function _binBytesToBase64(u8) {
    const parts = [];
    for (let i = 0; i < u8.length; i += _BIN_B64_CHUNK) {
        const chunk = u8.subarray(i, Math.min(i + _BIN_B64_CHUNK, u8.length));
        parts.push(String.fromCharCode.apply(null, chunk));
    }
    return btoa(parts.join(''));
}

function _binBase64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
}

export function isBinaryBackupPayload(val) {
    return !!(val && typeof val === 'object' && val.__wb_binary__ === true);
}

export function decodeBinaryBackupPayload(val) {
    if (!isBinaryBackupPayload(val) || val.omitted || typeof val.b64 !== 'string') return null;
    try {
        return _binBase64ToBytes(val.b64);
    } catch (_) {
        return null;
    }
}

export function estimateSessionBinaryBackupBytes(baseline) {
    if (!baseline || typeof baseline !== 'object') return 0;
    const seen = new Set();
    let total = 0;
    const countVal = (val) => {
        if (!isBinaryBackupPayload(val) || val.omitted || typeof val.b64 !== 'string') return;
        const size = typeof val.size === 'number' ? val.size : Math.floor(val.b64.length * 0.75);
        const sig = `${size}:${val.b64.length}:${val.b64.slice(0, 48)}:${val.b64.slice(-24)}`;
        if (seen.has(sig)) return;
        seen.add(sig);
        total += size;
    };
    if (baseline.originalFiles && typeof baseline.originalFiles === 'object') {
        for (const v of Object.values(baseline.originalFiles)) countVal(v);
    }
    if (baseline.opsLog && typeof baseline.opsLog === 'object') {
        for (const ops of Object.values(baseline.opsLog)) {
            if (!Array.isArray(ops)) continue;
            for (const op of ops) {
                if (!op || typeof op !== 'object') continue;
                countVal(op.content);
                countVal(op.previousContent);
            }
        }
    }
    return total;
}

function _makeBinaryBackupFromBytes(u8, remainingSessionBytes) {
    const size = u8.byteLength;
    if (size > BINARY_BACKUP_MAX_FILE_BYTES) {
        return { payload: { __wb_binary__: true, omitted: true, size, reason: 'file-limit' }, bytesUsed: 0 };
    }
    if (size > remainingSessionBytes) {
        return { payload: { __wb_binary__: true, omitted: true, size, reason: 'session-limit' }, bytesUsed: 0 };
    }
    return {
        payload: { __wb_binary__: true, b64: _binBytesToBase64(u8), size },
        bytesUsed: size
    };
}

export async function captureBinaryBackupForFile(fp, remainingSessionBytes = BINARY_BACKUP_MAX_SESSION_BYTES) {
    try {
        if (window.rootHandle) {
            const file = await getFileByPath(fp);
            const size = typeof file.size === 'number' ? file.size : null;
            if (size !== null && size > BINARY_BACKUP_MAX_FILE_BYTES) {
                return { payload: { __wb_binary__: true, omitted: true, size, reason: 'file-limit' }, bytesUsed: 0 };
            }
            if (size !== null && size > remainingSessionBytes) {
                return { payload: { __wb_binary__: true, omitted: true, size, reason: 'session-limit' }, bytesUsed: 0 };
            }
            const u8 = new Uint8Array(await file.arrayBuffer());
            return _makeBinaryBackupFromBytes(u8, remainingSessionBytes);
        }
        const cached = registry.files[fp];
        if (cached instanceof Blob) {
            if (cached.size > BINARY_BACKUP_MAX_FILE_BYTES) {
                return { payload: { __wb_binary__: true, omitted: true, size: cached.size, reason: 'file-limit' }, bytesUsed: 0 };
            }
            if (cached.size > remainingSessionBytes) {
                return { payload: { __wb_binary__: true, omitted: true, size: cached.size, reason: 'session-limit' }, bytesUsed: 0 };
            }
            const u8 = new Uint8Array(await cached.arrayBuffer());
            return _makeBinaryBackupFromBytes(u8, remainingSessionBytes);
        }
        if (ArrayBuffer.isView(cached)) {
            const u8 = new Uint8Array(cached.buffer, cached.byteOffset, cached.byteLength);
            return _makeBinaryBackupFromBytes(u8, remainingSessionBytes);
        }
        if (cached instanceof ArrayBuffer) {
            return _makeBinaryBackupFromBytes(new Uint8Array(cached), remainingSessionBytes);
        }
    } catch (_) {}
    return null;
}

// Inspects a directory directly on disk (without skipping IGNORED_DIRS) so revert can tell
// whether a directory is truly empty before removing it.
export async function checkDirectoryOnDisk(dirPath) {
    if (!window.rootHandle) {
        const prefix = dirPath + '/';
        const children = Object.keys(registry.meta)
            .filter(k => k.startsWith(prefix) && !k.slice(prefix.length).includes('/'));
        if (!registry.meta[dirPath] && children.length === 0) {
            return { status: 'missing', children: [] };
        }
        return { status: children.length > 0 ? 'non-empty' : 'empty', children };
    }
    try {
        const dirHandle = await getDirectoryHandleByPath(dirPath, false);
        if (!dirHandle || typeof dirHandle.entries !== 'function') {
            return { status: 'missing', children: [] };
        }
        if (dirHandle.isWebDAV && typeof dirHandle._statKind === 'function') {
            const kind = await dirHandle._statKind();
            if (kind !== 'directory') return { status: 'missing', children: [] };
        }
        const children = [];
        for await (const [name] of dirHandle.entries()) {
            children.push(dirPath ? `${dirPath}/${name}` : name);
        }
        return { status: children.length > 0 ? 'non-empty' : 'empty', children };
    } catch (e) {
        if (e && (e.name === 'NotFoundError' || e.name === 'TypeMismatchError')) {
            return { status: 'missing', children: [] };
        }
        return { status: 'error', error: e, children: [] };
    }
}

export async function walkDirectoryOnDisk(dirPath, onEntry, opts = {}) {
    if (!window.rootHandle) return;
    const skipIgnored = opts.skipIgnored !== false;
    const dirHandle = await getDirectoryHandleByPath(dirPath, false);
    if (!dirHandle || typeof dirHandle.entries !== 'function') return;
    if (dirHandle.isWebDAV && typeof dirHandle._statKind === 'function') {
        if ((await dirHandle._statKind()) !== 'directory') return;
    }
    const walk = async (h, cur) => {
        for await (const [name, entry] of h.entries()) {
            if (skipIgnored && window.IGNORED_DIRS?.has(name)) continue;
            const child = cur ? `${cur}/${name}` : name;
            const stop = await onEntry(child, entry, name);
            if (stop === false) return false;
            if (entry.kind === 'directory') {
                const cont = await walk(entry, child);
                if (cont === false) return false;
            }
        }
        return true;
    };
    await walk(dirHandle, dirPath);
}

export async function listFilesUnderDir(dirPath, opts = {}) {
    const files = [];
    await walkDirectoryOnDisk(dirPath, (child, entry) => {
        if (entry.kind === 'file') files.push(child);
    }, opts);
    return files.sort();
}

export function isHardProtectedPath(path) {
    if (!path) return false;
    const parts = path.split('/');
    const baseName = parts[parts.length - 1];

    for (const pattern of window.PROTECTED_PATTERNS) {
        if (pattern.endsWith('/')) {
            if (isUnderDirPattern(pattern, path)) return true;
            const dirPat = pattern.slice(0, -1);
            if (path === dirPat || path.endsWith('/' + dirPat)) return true;
        } else if (matchesPattern(pattern, path, baseName, false)) {
            return true;
        }
    }

    for (let i = 0; i < parts.length - 1; i++) {
        if (window.IMPLICIT_DIR_PATTERNS.has(parts[i])) return true;
    }
    return false;
}

export function isUnderDirPattern(pattern, fullPath) {
    if (!pattern.endsWith('/')) return false;
    const dirPat = pattern.slice(0, -1).replace(/^\//, '');
    const anchored = pattern.includes('/', 0) && pattern.indexOf('/') !== pattern.length - 1;
    const re = globToRegExp(dirPat);
    const parts = fullPath.split('/');
    for (let i = 0; i < parts.length - 1; i++) {
        if (re.test(parts[i])) return true;
        const prefix = parts.slice(0, i + 1).join('/');
        if (dirPat.includes('/') && globToRegExp(dirPat).test(prefix)) return true;
    }
    return false;
}

export function matchesPattern(pattern, fullPath, baseName, isDir) {
    let pat = pattern.trim();
    if (!pat || pat.startsWith('#')) return false;

    let dirOnly = false;
    if (pat.endsWith('/')) {
        dirOnly = true;
        pat = pat.slice(0, -1);
    }
    if (dirOnly && !isDir) {
        return false;
    }

    const anchored = pat.includes('/');
    const candidate = anchored ? fullPath : baseName;
    const re = globToRegExp(pat.replace(/^\//, ''));
    return re.test(candidate);
}

export function globToRegExp(pattern) {
    const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    const translated = escaped.replace(/\*/g, '.*').replace(/\?/g, '.');
    return new RegExp('^' + translated + '$', 'i');
}

export function dirnameOf(path) {
    const idx = path.lastIndexOf('/');
    return idx === -1 ? '' : path.slice(0, idx);
}

export const fs = (() => {
    function currentPromptCtx(sessionId) {
        const gen = window.getGenState(sessionId || state.activeSessionId);
        return gen.currentPromptContext || null;
    }

    function ensureLog(filePath, sessionId) {
        const ctx = window.sessionCtx(sessionId || state.activeSessionId);
        const b = ctx.baseline;
        if (!b.opsLog) b.opsLog = {};
        if (!b.opsLog[filePath]) b.opsLog[filePath] = [];
        return b.opsLog[filePath];
    }

    async function record(op, sessionId) {
        const sid = sessionId || state.activeSessionId;
        const ctx = window.sessionCtx(sid);
        if (ctx.deleted) return;
        const b = ctx.baseline;

        op.ts = op.ts || Date.now();
        if (op.prompt === undefined) op.prompt = currentPromptCtx(sid);

        if (op.kind === 'rename') {
            const priorLog = ensureLog(op.from, sid);
            priorLog.push({ kind: 'rename-out', ts: op.ts, prompt: op.prompt, to: op.to, mode: op.mode });
            const renameIn = { kind: 'rename-in', ts: op.ts, prompt: op.prompt, from: op.from, mode: op.mode };
            const newLog = ensureLog(op.to, sid);

            if (op.from !== op.to) {
                b.opsLog[op.to] = [...priorLog, renameIn, ...newLog];
                delete b.opsLog[op.from];
            } else {
                newLog.push(renameIn);
            }

            const move = (dict) => {
                if (dict[op.from] !== undefined) { dict[op.to] = dict[op.from]; delete dict[op.from]; }
            };
            move(b.originalFiles);

            ctx.modifiedFiles.delete(op.from);
            ctx.modifiedFiles.add(op.to);

            if (b._lastKnownContent && b._lastKnownContent[op.from] !== undefined) {
                b._lastKnownContent[op.to] = b._lastKnownContent[op.from];
                delete b._lastKnownContent[op.from];
            }
        } else {
            const p = op.path;
            ensureLog(p, sid).push(op);

            if (op.kind === 'delete') {
                if (b.originalFiles[p] === undefined && op.previousContent !== undefined) {
                    b.originalFiles[p] = op.previousContent;
                }
                if (b.originalFiles[p] !== undefined && b.originalFiles[p] !== null) {
                    ctx.modifiedFiles.add(p);
                } else {
                    ctx.modifiedFiles.delete(p);
                }
            } else if (op.kind === 'create') {
                if (b.originalFiles[p] === undefined) b.originalFiles[p] = null;
                ctx.modifiedFiles.add(p);
            } else if (op.kind === 'mkdir') {
            } else {
                if (b.originalFiles[p] === undefined) {
                    b.originalFiles[p] = op.previousContent !== undefined ? op.previousContent : null;
                }
                if (b.originalFiles[p] !== undefined && b.originalFiles[p] === op.content) {
                    ctx.modifiedFiles.delete(p);
                } else {
                    ctx.modifiedFiles.add(p);
                }
            }

            if (!b._lastKnownContent) b._lastKnownContent = {};
            if (op.kind === 'delete') delete b._lastKnownContent[p];
        }

        await window.recomputeLineStats(ctx, sid);
        await window.persistCheckpoint(sid);
        if (ctx.isLive) { window.renderChangesPanel(); window.renderExplorerTree(); window.updateStatusInfo(); window.refreshChangesGraph(); }
    }

    async function ensureParentDirs(path, opts = {}) {
        const sid = opts.sessionId || state.activeSessionId;
        const parts = path.split('/').filter(Boolean);
        if (parts.length <= 1) return [];

        const created = [];
        let built = '';

        for (let i = 0; i < parts.length - 1; i++) {
            built = built ? `${built}/${parts[i]}` : parts[i];

            if (registry.meta[built] !== undefined) continue;

            if (window.rootHandle) {
                await window.rawMkdir(built);
            }
            registry.meta[built] = { kind: 'directory' };
            created.push(built);
        }

        if (opts.track !== false) {
            for (const dir of created) {
                await record({ kind: 'mkdir', path: dir, mode: opts.mode || 'ui' }, sid);
            }
        }
        return created;
    }

    async function create(path, content, opts = {}) {
        const sid = opts.sessionId || state.activeSessionId;
        if (isSecurityProtectedPath(path)) return { error: `ERROR: ${path} is a protected path.` };
        await ensureParentDirs(path, opts);
        try { await window.rawWrite(path, content); }
        catch (e) { if (e && e.encodingError) return { error: `ERROR: ${e.message}` }; throw e; }
        if (opts.track !== false) {
            await record({ kind: 'create', path, content, mode: opts.mode || 'ui' }, sid);
        }
        return { ok: true };
    }

    async function write(path, content, opts = {}) {
        const sid = opts.sessionId || state.activeSessionId;
        if (isSecurityProtectedPath(path)) return { error: `ERROR: ${path} is a protected path.` };
        // Subagent logs are host-written via rawWrite only; fs.write must never create or
        // overwrite them (writeDisk's isAgentPath block is bypassed by track:false callers,
        // so this guard is what keeps the policy matrix closed here).
        if (typeof isSubagentLogPath === 'function' && isSubagentLogPath(path)) return { error: `ERROR: ${path} is a subagent log and is read-only.` };
        await ensureParentDirs(path, opts);
        const track = opts.track !== false;
        let existed = false;
        let previousContent;
        if (track) {
            const onDisk = await fileExistsOnDisk(path);
            existed = onDisk || registry.files[path] !== undefined;
            if (existed) {
                const fpMeta = registry.meta[path];
                const prevIsBin = !!(fpMeta?.isBinary || window.BINARY_EXT_DEFINITE?.test(path));
                if (prevIsBin) {
                    const ctx = window.sessionCtx(sid);
                    const used = estimateSessionBinaryBackupBytes(ctx?.baseline);
                    const remaining = Math.max(0, BINARY_BACKUP_MAX_SESSION_BYTES - used);
                    const cap = await captureBinaryBackupForFile(path, remaining);
                    if (cap) previousContent = cap.payload;
                } else {
                    previousContent = onDisk ? await window.readFileContent(path, { fromDisk: true }) : registry.files[path];
                }
            }
        }
        try { await window.rawWrite(path, content); }
        catch (e) { if (e && e.encodingError) return { error: `ERROR: ${e.message}` }; throw e; }
        if (track) {
            let recordedContent = content;
            const isRawBin = (typeof Blob !== 'undefined' && content instanceof Blob) ||
                content instanceof ArrayBuffer || ArrayBuffer.isView(content);
            if (isRawBin) {
                const ctx = window.sessionCtx(sid);
                const used = estimateSessionBinaryBackupBytes(ctx?.baseline);
                const remaining = Math.max(0, BINARY_BACKUP_MAX_SESSION_BYTES - used);
                const u8 = (typeof Blob !== 'undefined' && content instanceof Blob)
                    ? new Uint8Array(await content.arrayBuffer())
                    : (content instanceof ArrayBuffer
                        ? new Uint8Array(content)
                        : new Uint8Array(content.buffer, content.byteOffset, content.byteLength));
                recordedContent = _makeBinaryBackupFromBytes(u8, remaining).payload;
            }
            await record({ kind: existed ? 'write' : 'create', path, content: recordedContent, previousContent, mode: opts.mode || 'ui' }, sid);
        }
        return { ok: true };
    }

    async function edit(path, searchBlock, replaceBlock, opts = {}) {
        const original = await window.readFileContent(path);
        if (original === undefined || original === null) return { error: `ERROR: ${path} not found` };
        const { content, lineNumber } = window.applySearchReplace(original, searchBlock, replaceBlock || '');
        const res = await write(path, content, { ...opts, mode: opts.mode || 'tool' });
        return res.error ? res : { ok: true, lineNumber };
    }

    async function rename(from, to, opts = {}) {
        const sid = opts.sessionId || state.activeSessionId;
        const resolved = resolveRenamePaths(from, to, opts);
        if (resolved.error) return resolved;
        // Rename guard uses isAgentPath below, but make the subagent-log case explicit so
        // the refusal does not depend on the isAgentPath prefix test staying as-is.
        if (typeof isSubagentLogPath === 'function' && (isSubagentLogPath(resolved.oldPath) || isSubagentLogPath(resolved.newPath))) {
            return { error: `ERROR: Subagent log paths can't be renamed or moved.` };
        }

        const normFrom = resolved.oldPath;
        const normTo = resolved.newPath;

        if (isSecurityProtectedPath(normFrom) || isSecurityProtectedPath(normTo)) {
            return { error: `ERROR: protected paths can't be renamed or moved.` };
        }
        if (window.isToolOrAgentPath(normFrom) || window.isAgentPath(normFrom)) {
            return { error: `ERROR: ${normFrom} is a virtual settings file and can't be renamed.` };
        }
        if (window.isAgentPath(normTo)) {
            return { error: `ERROR: Cannot rename files into .agent` };
        }

        const oldMeta = registry.meta[normFrom];
        if (!oldMeta) return { error: `ERROR: ${normFrom} not found` };
        if (oldMeta.kind === 'directory') {
            return { error: `ERROR: Renaming directories is not supported (${normFrom}).` };
        }
        if (normFrom === normTo) {
            return { ok: true, resolvedNewPath: normTo, unchanged: true };
        }
        const existingTarget = registry.meta[normTo];
        if (existingTarget) {
            const what = existingTarget.kind === 'directory' ? 'directory' : 'file';
            return { error: `ERROR: Cannot rename to ${normTo}: a ${what} already exists at that path.` };
        }

        await ensureParentDirs(normTo, opts);
        const res = await rawRename(normFrom, normTo, { ...opts, exactPath: true });
        if (res.error) return res;
        if (opts.track === false) return { ok: true, resolvedNewPath: res.resolvedNewPath || normTo };
        const actualTo = res.resolvedNewPath || normTo;
        await record({ kind: 'rename', from: normFrom, to: actualTo, mode: opts.mode || 'ui' }, sid);
        return { ok: true, resolvedNewPath: actualTo };
    }

    async function del(path, opts = {}) {
        const sid = opts.sessionId || state.activeSessionId;
        if (typeof isSubagentLogPath === 'function' && isSubagentLogPath(path)) {
            return { error: `ERROR: ${path} is a subagent log and cannot be deleted.` };
        }
        if (window.isVirtualAgentFile(path) || path === window.CUSTOM_TOOLS_DIR || path === window.PROMPTS_DIR) {
            return { error: `ERROR: ${path} is a virtual settings file/folder and can't be deleted.` };
        }
        if (isSecurityProtectedPath(path)) return { error: `ERROR: ${path} is a protected path.` };

        const meta = registry.meta[path];
        const isDir = opts.isDir === true || !!(meta && meta.kind === 'directory');
        const affectedFiles = [];
        const affectedDirs = [];
        const diskFileSet = new Set();
        const prevByPath = new Map();

        if (!isDir && window.rootHandle && !(meta && meta.kind === 'file')) {
            const isFileOnDisk = await fileExistsOnDisk(path);
            if (!isFileOnDisk && await workspaceDirExists(path)) {
                return { error: `ERROR: ${path} is a directory and cannot be deleted as a file.` };
            }
        }

        if (opts.track !== false) {
            const ctx = window.sessionCtx(sid);
            const baseline = (ctx && !ctx.deleted && ctx.baseline) || null;
            const origFiles = (baseline && baseline.originalFiles) || {};
            const opsLog = (baseline && baseline.opsLog) || {};
            let remainingBinBytes = Math.max(0, BINARY_BACKUP_MAX_SESSION_BYTES - estimateSessionBinaryBackupBytes(baseline));

            if (isDir) {
                const fileSet = new Set();
                const dirSet = new Set([path]);
                const prefix = path + '/';
                for (const k of Object.keys(registry.meta)) {
                    if (!k.startsWith(prefix)) continue;
                    if (registry.meta[k]?.kind === 'file') fileSet.add(k);
                    else if (registry.meta[k]?.kind === 'directory') dirSet.add(k);
                }
                if (window.rootHandle) {
                    try {
                        await walkDirectoryOnDisk(path, (child, entry) => {
                            if (entry.kind === 'file') {
                                fileSet.add(child);
                                diskFileSet.add(child);
                            } else if (entry.kind === 'directory') {
                                dirSet.add(child);
                            }
                        }, { skipIgnored: true });
                    } catch (_) {}
                }
                affectedFiles.push(...Array.from(fileSet).sort());
                affectedDirs.push(...Array.from(dirSet).sort((a, b) => {
                    const depthDiff = b.split('/').length - a.split('/').length;
                    return depthDiff !== 0 ? depthDiff : b.localeCompare(a);
                }));
            } else {
                affectedFiles.push(path);
            }

            for (const fp of affectedFiles) {
                const fpMeta = registry.meta[fp];
                const onDisk = diskFileSet.has(fp) || await fileExistsOnDisk(fp);
                let isBin = !!(fpMeta?.isBinary || window.BINARY_EXT_DEFINITE?.test(fp));
                if (!isBin && onDisk && window.BINARY_EXT_AMBIGUOUS?.test(fp)) {
                    try { isBin = await resolveIsBinary(fp); } catch (_) {}
                }

                if (isBin) {
                    const existingOps = opsLog[fp] || [];
                    const alreadyHasBinBackup = isBinaryBackupPayload(origFiles[fp]) ||
                        existingOps.some(o => o && (isBinaryBackupPayload(o.content) || isBinaryBackupPayload(o.previousContent)));
                    if (!alreadyHasBinBackup && (onDisk || registry.files[fp] !== undefined)) {
                        const cap = await captureBinaryBackupForFile(fp, remainingBinBytes);
                        if (cap) {
                            prevByPath.set(fp, cap.payload);
                            remainingBinBytes = Math.max(0, remainingBinBytes - cap.bytesUsed);
                        }
                    }
                    continue;
                }

                if (origFiles[fp] !== undefined) continue;
                if (onDisk) {
                    // Sniff unknown/extensionless files before text-reading so binary bytes are backed up cleanly.
                    if (window.rootHandle && !fpMeta?.encoding && fpMeta?.isBinary === undefined) {
                        try {
                            const s = await sniffWorkspaceFile(fp);
                            if (s && s.binary) {
                                const cap = await captureBinaryBackupForFile(fp, remainingBinBytes);
                                if (cap) {
                                    prevByPath.set(fp, cap.payload);
                                    remainingBinBytes = Math.max(0, remainingBinBytes - cap.bytesUsed);
                                }
                                continue;
                            }
                        } catch (_) {}
                    }
                    prevByPath.set(fp, await window.readFileContent(fp, { fromDisk: true }));
                } else if (registry.files[fp] !== undefined) {
                    prevByPath.set(fp, registry.files[fp]);
                } else if (!isDir && window.rootHandle && await workspaceDirExists(path)) {
                    return { error: `ERROR: ${path} is a directory and cannot be deleted as a file.` };
                }
            }
        }

        await window.rawDelete(path);

        if (opts.track !== false) {
            if (isDir) {
                const ctx = window.sessionCtx(sid);
                const opsLog = (ctx && !ctx.deleted && ctx.baseline && ctx.baseline.opsLog) || {};
                for (const fp of affectedFiles) {
                    await record({ kind: 'delete', path: fp, previousContent: prevByPath.get(fp), mode: opts.mode || 'ui' }, sid);
                }
                for (const dp of affectedDirs) {
                    const prior = opsLog[dp];
                    const existedBefore = !Array.isArray(prior) || prior.length === 0;
                    await record({ kind: 'delete', path: dp, isDir: true, existedBefore, mode: opts.mode || 'ui' }, sid);
                }
            } else {
                await record({ kind: 'delete', path, previousContent: prevByPath.get(path), mode: opts.mode || 'ui' }, sid);
            }
        }
        return { ok: true, isDir, deletedFiles: affectedFiles };
    }

    async function mkdir(path, opts = {}) {
        const sid = opts.sessionId || state.activeSessionId;
        if (typeof isSubagentLogPath === 'function' && isSubagentLogPath(path)) {
            return { error: `ERROR: ${path} is a subagent log path and cannot be created.` };
        }
        await window.rawMkdir(path);
        if (opts.track !== false) {
            await record({ kind: 'mkdir', path, mode: opts.mode || 'ui' }, sid);
        }
        return { ok: true };
    }

    return { create, write, edit, rename, del, mkdir, record, ensureParentDirs };
})();

// Attach all to window for legacy scripts
Object.entries({
    fs,
    vfsChanged, vfsCheckName, vfsErr, vfsFlushIfDirty, vfsFlush, vfsSnapToken, vfsPutDir, vfsPutFile,
    vfsReadBlob, vfsRoot, vfsWrap, resolveRenamePaths, rawRename, writeAgentFileToDisk, writeDisk,
    readFileTextSniffed, readImageDataUrl, readImageBlobUrl, getCachedImageBlobUrl, invalidateImageBlobCache, sniffBytes, sniffWorkspaceFile,
    isBinaryByExtension, isBinaryContent, resolveIsBinary, encodeForDisk,
    getDirectoryHandleByPath, getHandleByPath, getFileByPath, fileExistsOnDisk, workspaceDirExists,
    BINARY_BACKUP_MAX_FILE_BYTES, BINARY_BACKUP_MAX_SESSION_BYTES,
    isBinaryBackupPayload, decodeBinaryBackupPayload, estimateSessionBinaryBackupBytes, captureBinaryBackupForFile,
    checkDirectoryOnDisk, walkDirectoryOnDisk, listFilesUnderDir,
    isHardProtectedPath, isUnderDirPattern, matchesPattern, globToRegExp, dirnameOf
}).forEach(([k, v]) => window[k] = v);