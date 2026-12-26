const _inFlightReads = new Map();
// Per-file last failed-refresh time; runSyncWorkspace backs off after a failure
// so the 3s auto-sync poll does not re-attempt (and re-toast) the same read.
// Exported on window below; declared here because the sync module only sees
// window globals, not module-scope consts.
const _readRefreshFailures = new Map();
// Per-file write counter. Dedupe of in-flight reads must key on the file's own
// counter, not the global wsMutationEpoch: an unrelated file's write bumps the
// global epoch and would otherwise force a second concurrent getFile() on the
// same handle (Chrome aborts one of them). Bumped by _bumpFileEpoch() in
// rawWrite/rawDelete/rawMkdir and rawRename (fs_core.js).
const _fileEpochs = new Map();
function _fileEpoch(path) { return _fileEpochs.get(path) || 0; }
function _bumpFileEpoch(path) {
    if (typeof path === 'string' && path) {
        _fileEpochs.set(path, _fileEpoch(path) + 1);
        // Deleting a directory invalidates reads beneath it too.
        for (const k of Array.from(_fileEpochs.keys())) {
            if (k.startsWith(path + '/')) _fileEpochs.set(k, _fileEpoch(k) + 1);
        }
    }
}

// Contract: by default a missing/unreadable file returns "" (legacy callers rely on
// this). Callers that must distinguish a genuine empty file from a failed read pass
// { throwOnError: true }. A failed read must never be cached as content: callers
// that received "" via the default contract must not write it into registry.files,
// Monaco models, or state.fileBase as if it were disk content.
async function readFileContent(filepath, opts = {}) {
    const throwOnError = !!(opts && opts.throwOnError === true);
    const missing = () => {
        if (throwOnError) throw new Error(`File not found: ${filepath}`);
        return "";
    };
    if (filepath === MODELS_FILE) {
        return modelsFileContent();
    }
    if (filepath === CONFIG_FILE) {
        return JSON.stringify(AppConfig.all(), null, 2) + '\n';
    }
    if (isPromptFileMode(filepath)) {
        return modePromptFileContent(filepath);
    }
    if (isToolFilePath(filepath)) {
        return registry.files[filepath] !== undefined ? registry.files[filepath] : missing();
    }
    if (typeof isViewerFilePath === 'function' && isViewerFilePath(filepath) && !(opts && opts.fromDisk === true) && registry.files[filepath] !== undefined) {
        return registry.files[filepath];
    }
    if (isAttachmentPath(filepath)) {
        return registry.files[filepath] !== undefined ? registry.files[filepath] : missing();
    }
    const fromDisk = !!(opts && opts.fromDisk === true);
    if (!fromDisk && isFileDirty(filepath) && typeof monacoModels !== 'undefined' && monacoModels.has(filepath)) {
        return monacoModels.get(filepath).getValue();
    }
    const root = rootHandle;
    if (!root) return registry.files[filepath] !== undefined ? registry.files[filepath] : missing();

    const force = fromDisk || !!(opts && opts.force === true);
    // Capture the mutation epoch so a write racing this read cannot be clobbered
    // by stale pre-write content when the read resolves (rawWrite/rawDelete bump it).
    const epochAtStart = (typeof wsMutationEpoch !== 'undefined') ? wsMutationEpoch : 0;
    if (!force && registry.files[filepath] !== undefined) {
        return registry.files[filepath];
    }

    const existing = _inFlightReads.get(filepath);
    // Join an in-flight read even for force/fromDisk reads: Chrome aborts
    // concurrent getFile() calls on the same FSA handle ("The operation was
    // aborted"), so a force read racing switchTab's read kills one of them.
    // An in-flight read always fetches fresh from disk, so joining it
    // satisfies force/fromDisk. Dedupe is keyed on the file's own write
    // counter (not the global mutation epoch, which any file's write bumps),
    // so unrelated writes cannot force a duplicate concurrent getFile().
    // Only join if no write to THIS file landed since the read started.
    if (existing && existing.root === root && existing.fileEpoch === _fileEpoch(filepath)) {
        return throwOnError ? existing.raw : existing.p;
    }

    const p = (async () => {
        // Retry on AbortError: native FSA aborts a getFile() when another
        // caller hits the same handle concurrently (scan/prescan/sniff paths
        // do not dedupe). Back off so a second abort does not land in the
        // same window as the first.
        try {
            for (let attempt = 0; ; attempt++) {
                try {
                    const handle = await getHandleByPath(filepath, false, root);
                    if (!handle) {
                        throw new Error(`File not found: ${filepath}`);
                    }
                    const file = await handle.getFile();
                    let text;
                    const sniffed = await readFileTextSniffed(file);
                    if (sniffed.binary) {
                        text = await file.text();   // unchanged legacy behaviour; callers check isBinary first
                    } else {
                        text = sniffed.text;
                    }
                    // Only cache on a successful read, and only if no write raced us:
                    // a pre-write read resolving late must not overwrite fresher content.
                    const epochNow = (typeof wsMutationEpoch !== 'undefined') ? wsMutationEpoch : 0;
                    if (rootHandle === root && !fromDisk && epochNow === epochAtStart) {
                        const meta = registry.meta[filepath];
                        if (meta) {
                            meta.isBinary = !!sniffed.binary;
                            if (!sniffed.binary) {
                                meta.encoding = sniffed.encoding;
                            }
                            meta.size = file.size;
                            if (file.lastModified) {
                                const fileMtimeSec = file.lastModified / 1000;
                                // On WebDAV, keep high-res mtime from fetchFastTree when HTTP Last-Modified
                                // matches the same second, preventing the next scan from evicting registry.files.
                                if (!root.isWebDAV || meta.mtime === undefined || Math.abs(meta.mtime - fileMtimeSec) >= 1.5) {
                                    meta.mtime = fileMtimeSec;
                                }
                                meta._syncedMtime = meta.mtime;
                                meta._syncedSize = file.size;
                            }
                            if (window.sniffCache) {
                                const metaSig = (typeof meta.size === 'number' && meta.mtime !== undefined)
                                    ? `m:${meta.size}:${meta.mtime}`
                                    : null;
                                window.sniffCache.set(filepath, {
                                    sig: `${file.size}:${file.lastModified}`,
                                    metaSig,
                                    binary: sniffed.binary,
                                    encoding: sniffed.encoding
                                });
                            }
                        }
                        registry.files[filepath] = text;
                    }
                    return text;
                } catch(e) {
                    if (e && e.name === 'AbortError' && attempt < 3) {
                        await new Promise((r) => setTimeout(r, 60 * (attempt + 1)));
                        continue;
                    }
                    if (throwOnError) throw e;
                    return "";
                }
            }
        } finally {
            const cur = _inFlightReads.get(filepath);
            if (cur && (cur.p === p || cur.raw === p)) _inFlightReads.delete(filepath);
        }
    })();

    // Register ALL reads (including fromDisk/force) so concurrent callers join
    // this one instead of issuing a second concurrent getFile() on the handle.
    // Shared promise stays non-rejecting for callers that expect "" on error;
    // the raw promise is kept so throwOnError callers (including joiners) reject.
    const sharedP = p.catch(() => "");
    _inFlightReads.set(filepath, { root, p: sharedP, raw: p, epoch: epochAtStart, fileEpoch: _fileEpoch(filepath) });
    return p;
}

async function readFileContentForTool(filepath) {
    if (isSecurityProtectedPath(filepath)) {
        return { error: `ERROR: ${filepath} is a protected path and cannot be read by a tool call.` };
    }
    if (isSensitiveUserFile(filepath)) {
        return { error: `ERROR: ${filepath} is a private user settings file and cannot be read by a tool call.` };
    }
    if (shouldHideFromTools(filepath)) {
        return { error: `ERROR: ${filepath} has .agent extension and is hidden from tool access. You can enable access in Settings > Explorer > Show .agent files to tools.` };
    }
    if (isAgentPath(filepath) && !isToolFilePath(filepath) && !isVirtualAgentFile(filepath) && !isSubagentLogPath(filepath)) {
        return { error: `ERROR: ${filepath} is inside .agent and cannot be read by a tool call.` };
    }
    if (!isVirtualAgentFile(filepath)) {
        const meta = registry.meta[filepath];
        if (meta && meta.kind === 'directory') {
            return { error: `ERROR: ${filepath} is a directory and cannot be read as a file.` };
        }
        const inMemoryOnly = !rootHandle && registry.files[filepath] !== undefined;
        const inMemoryPlan = filepath === PLAN_FILE && registry.files[PLAN_FILE] !== undefined;
        if (!meta && !inMemoryOnly && !inMemoryPlan && !(await fileExistsOnDisk(filepath))) {
            return { error: `ERROR: ${filepath} not found` };
        }
    }
    // Use throwOnError so a transient read failure surfaces as an error instead
    // of { content: "" }, which callers would mistake for a genuinely empty file.
    try {
        return { content: await readFileContent(filepath, { throwOnError: true }) };
    } catch (e) {
        return { error: `ERROR: Failed to read ${filepath}: ${e && e.message ? e.message : e}` };
    }
}

// Disk-only write. Does not touch opsLog or modifiedFiles.
async function rawWrite(path, content) {
    if (window.isWorkspaceReadOnly?.()) throw new Error('Workspace is read-only');
    _bumpFileEpoch(path);
    wsMutationEpoch++;
    const isBlob = typeof Blob !== 'undefined' && content instanceof Blob;
    const isBinaryPayload = isBlob || content instanceof ArrayBuffer || ArrayBuffer.isView(content);
    const binaryByteLength = isBlob
        ? content.size
        : (content instanceof ArrayBuffer ? content.byteLength : (ArrayBuffer.isView(content) ? content.byteLength : 0));

    if (!rootHandle) {
        if (isBinaryPayload) {
            registry.files[path] = isBlob ? content : new Blob([content]);
            registry.meta[path] = { kind: 'file', isBinary: true, size: binaryByteLength };
        } else {
            registry.files[path] = content;
            registry.meta[path] = { kind: 'file', isBinary: false };
        }
        wsMutationEpoch++;
        return;
    }

    let enc = null;
    let payload;
    if (isBinaryPayload) {
        payload = isBlob
            ? content
            : (content instanceof ArrayBuffer
                ? new Uint8Array(content)
                : new Uint8Array(content.buffer, content.byteOffset, content.byteLength));
    } else {
        // Keep the file's existing encoding (UTF-16, BOM, Windows-1252) instead of silently converting to UTF-8.
        enc = registry.meta[path]?.encoding;
        if (!enc) {
            try { enc = (await sniffWorkspaceFile(path)).encoding; } catch (e) { enc = null; }   // new file -> utf-8
        }
        payload = encodeForDisk(content, enc, path);   // may throw before the file is touched
    }

    const parts = path.split('/').filter(Boolean);
    const fileName = parts.pop();
    let parentHandle = rootHandle;
    for (const p of parts) {
        parentHandle = await parentHandle.getDirectoryHandle(p, { create: true });
    }
    const fh = await parentHandle.getFileHandle(fileName, { create: true });
    const w = await fh.createWritable();
    await w.write(payload);
    await w.close();

    // Merge into the existing entry so size/isBinary/handle are not thrown away by a write.
    const prevMeta = registry.meta[path];
    const nextMeta = (prevMeta && prevMeta.kind === 'file') ? prevMeta : { kind: 'file' };
    nextMeta.handle = fh;
    if (isBinaryPayload) {
        // Keep binary payloads out of registry.files so text-only code never treats them as strings.
        delete registry.files[path];
        nextMeta.isBinary = true;
        nextMeta.size = binaryByteLength;
        delete nextMeta.encoding;
    } else {
        registry.files[path] = content;
        nextMeta.isBinary = false;
        if (enc && enc !== 'utf-8') nextMeta.encoding = enc; else delete nextMeta.encoding;
    }
    registry.meta[path] = nextMeta;
    if (window.sniffCache) window.sniffCache.delete(path);
    wsMutationEpoch++;
}

// Disk-only delete. Does not touch opsLog or modifiedFiles.
async function rawDelete(path) {
    if (window.isWorkspaceReadOnly?.()) throw new Error('Workspace is read-only');
    _bumpFileEpoch(path);
    wsMutationEpoch++;
    const prefix = path + '/';
    if (!rootHandle) {
        for (const k of Object.keys(registry.meta)) {
            if (k === path || k.startsWith(prefix)) { delete registry.meta[k]; delete registry.files[k]; }
        }
        delete registry.meta[path];
        delete registry.files[path];
        wsMutationEpoch++;
        return;
    }
    const parts = path.split('/').filter(Boolean);
    const targetName = parts.pop();
    let parentHandle = rootHandle;
    for (const p of parts) {
        parentHandle = await parentHandle.getDirectoryHandle(p);
    }
    await parentHandle.removeEntry(targetName, { recursive: true });
    // Folders: drop everything beneath the path too, not just the folder entry.
    for (const k of Object.keys(registry.meta)) {
        if (k === path || k.startsWith(prefix)) { delete registry.meta[k]; delete registry.files[k]; }
    }
    delete registry.meta[path];
    delete registry.files[path];
    wsMutationEpoch++;
}

async function rawMkdir(path) {
    if (window.isWorkspaceReadOnly?.()) throw new Error('Workspace is read-only');
    _bumpFileEpoch(path);
    wsMutationEpoch++;
    await getDirectoryHandleByPath(path, true);
    registry.meta[path] = { kind: 'directory' };
    wsMutationEpoch++;
}

// Kept as a public wrapper for the few remaining direct callers (tool delete
// path, context menu) so they don't all have to change in this diff.
async function deleteFileOrDirectory(path) {
    if (isVirtualAgentFile(path) || path === CUSTOM_TOOLS_DIR || path === TOOLS_DIR || (typeof VIEWERS_DIR !== 'undefined' && path === VIEWERS_DIR) || path === PROMPTS_DIR) {
        showToast(`${path} is a virtual settings file/folder and can't be deleted`, 'error');
        return;
    }
    if (isSecurityProtectedPath(path)) {
        showToast(`${path} is a protected path and can't be deleted`, 'error');
        return;
    }
    await fs.del(path, { mode: 'ui' });
}

// --- AST_EXPORTS_START ---
window._readRefreshFailures = _readRefreshFailures;
window._fileEpoch = _fileEpoch;
window._bumpFileEpoch = _bumpFileEpoch;
window.readFileContent = readFileContent;
window.readFileContentForTool = readFileContentForTool;
window.rawWrite = rawWrite;
window.rawDelete = rawDelete;
window.rawMkdir = rawMkdir;
window.deleteFileOrDirectory = deleteFileOrDirectory;
// --- AST_EXPORTS_END ---
