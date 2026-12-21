const PDFJS_VERSION = '6.5.438';
const PDFJS_BASE = `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VERSION}`;
const MAX_PDF_BYTES = 64 * 1024 * 1024;
const MAX_CACHED_DOCS = 6;
const MAX_CACHED_IDLE_BYTES = 128 * 1024 * 1024;
const MAX_CONCURRENT_TOOL_DOCS = 3;
const MAX_CONCURRENT_LOADS = 2;
const MAX_TEXT_CACHE_DOCS = 64;
const MAX_TEXT_CACHE_CHARS = 10 * 1024 * 1024;
const MAX_OUTLINE_ITEMS = 80;
const MAX_RENDER_SIDE = 1568;
const JPEG_QUALITY = 0.85;

let _pdfjsPromise = null;
let _workerBlobUrl = null;
let _lastRootHandle = null;
let _cacheEpoch = 0;

// cacheKey -> { key, doc, size, lastUsed, refs, pendingDestroy }
const _docCache = new Map();
// cacheKey -> { promise, waiters, entry, settled, epoch, abortCtrl }
const _inFlightLoads = new Map();
// cacheKey -> { key, numPages, pagesByNum: Map<number, { page, text, charCount, lowText }>, charCount, complete, lastUsed }
const _textCache = new Map();
let _textCacheTotalChars = 0;

// Bounded concurrency for transient tool PDF operations (viewer tabs bypass this).
// cacheKey -> active transient tool op count
const _activeToolKeys = new Map();
// Array<{ key, resolve, reject, signal, onAbort }>
const _toolDocQueue = [];

// Bounded concurrency for cold PDF loads (readBytes + pdfjsLib.getDocument).
let _activeLoads = 0;
// Array<{ resolve, reject, signal, onAbort }>
const _loadQueue = [];

function makeAbortError() {
    return Object.assign(new Error('Cancelled'), { name: 'AbortError' });
}

function acquireLoadSlot(signal) {
    if (signal?.aborted) return Promise.reject(makeAbortError());
    if (_activeLoads < MAX_CONCURRENT_LOADS) {
        _activeLoads++;
        return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
        const waiter = { resolve, reject, signal, onAbort: null };
        if (signal) {
            waiter.onAbort = () => {
                const idx = _loadQueue.indexOf(waiter);
                if (idx >= 0) {
                    _loadQueue.splice(idx, 1);
                    reject(makeAbortError());
                }
            };
            signal.addEventListener('abort', waiter.onAbort, { once: true });
        }
        _loadQueue.push(waiter);
    });
}

function releaseLoadSlot() {
    _activeLoads = Math.max(0, _activeLoads - 1);
    while (_activeLoads < MAX_CONCURRENT_LOADS && _loadQueue.length > 0) {
        const next = _loadQueue.shift();
        if (next.signal && next.onAbort) {
            next.signal.removeEventListener('abort', next.onAbort);
        }
        if (next.signal?.aborted) {
            next.reject(makeAbortError());
            continue;
        }
        _activeLoads++;
        next.resolve();
    }
}

function canAdmitToolDocKey(key) {
    if (_activeToolKeys.has(key)) return true;
    const cached = _docCache.get(key);
    if (cached && cached.doc) return true;
    return _activeToolKeys.size < MAX_CONCURRENT_TOOL_DOCS;
}

function acquireToolDocSlot(key, signal) {
    if (signal?.aborted) return Promise.reject(makeAbortError());
    if (canAdmitToolDocKey(key)) {
        _activeToolKeys.set(key, (_activeToolKeys.get(key) || 0) + 1);
        return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
        const waiter = { key, resolve, reject, signal, onAbort: null };
        if (signal) {
            waiter.onAbort = () => {
                const idx = _toolDocQueue.indexOf(waiter);
                if (idx >= 0) {
                    _toolDocQueue.splice(idx, 1);
                    reject(makeAbortError());
                }
            };
            signal.addEventListener('abort', waiter.onAbort, { once: true });
        }
        _toolDocQueue.push(waiter);
    });
}

function _drainToolDocQueue() {
    let i = 0;
    while (i < _toolDocQueue.length) {
        const waiter = _toolDocQueue[i];
        if (waiter.signal?.aborted) {
            _toolDocQueue.splice(i, 1);
            if (waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort);
            waiter.reject(makeAbortError());
            continue;
        }
        if (canAdmitToolDocKey(waiter.key)) {
            _toolDocQueue.splice(i, 1);
            if (waiter.signal && waiter.onAbort) {
                waiter.signal.removeEventListener('abort', waiter.onAbort);
            }
            _activeToolKeys.set(waiter.key, (_activeToolKeys.get(waiter.key) || 0) + 1);
            waiter.resolve();
            continue;
        }
        i++;
    }
}

function releaseToolDocSlot(key) {
    const cur = _activeToolKeys.get(key) || 0;
    if (cur <= 1) {
        _activeToolKeys.delete(key);
    } else {
        _activeToolKeys.set(key, cur - 1);
    }
    _drainToolDocQueue();
}

async function loadPdfJs() {
    if (_pdfjsPromise) return _pdfjsPromise;
    _pdfjsPromise = (async () => {
        const moduleUrl = `${PDFJS_BASE}/build/pdf.min.mjs`;
        const workerUrl = `${PDFJS_BASE}/build/pdf.worker.min.mjs`;
        const pdfjsLib = await import(moduleUrl);
        if (!_workerBlobUrl) {
            let workerSource;
            try {
                const resp = await fetch(workerUrl);
                if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
                workerSource = await resp.text();
            } catch (_) {
                // Fallback re-exports WorkerMessageHandler in case pdf.js falls back to fake worker.
                workerSource = `export * from "${workerUrl}";`;
            }
            const blob = new Blob([workerSource], { type: 'text/javascript' });
            _workerBlobUrl = URL.createObjectURL(blob);
        }
        pdfjsLib.GlobalWorkerOptions.workerSrc = _workerBlobUrl;
        return pdfjsLib;
    })().catch((err) => {
        _pdfjsPromise = null;
        throw err;
    });
    return _pdfjsPromise;
}

function normalizeFp(raw) {
    if (typeof raw !== 'string') return '';
    return raw.trim().replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/^(\.\/)+/, '').replace(/^\/+/, '');
}

function checkPdfPathAccess(fp) {
    if (!fp) return 'ERROR: filepath is required.';
    if (fp.split('/').some(seg => seg === '.' || seg === '..')) {
        return 'ERROR: Path cannot contain "." or ".." segments.';
    }
    if (window.isSecurityProtectedPath?.(fp)) {
        return `ERROR: ${fp} is a protected path and cannot be read by a tool call.`;
    }
    if (window.isSensitiveUserFile?.(fp)) {
        return `ERROR: ${fp} is a private user settings file and cannot be read by a tool call.`;
    }
    if (window.shouldHideFromTools?.(fp)) {
        return `ERROR: ${fp} has .agent extension and is hidden from tool access. You can enable access in Settings > Explorer > Show .agent files to tools.`;
    }
    if (window.isAgentPath?.(fp) && !window.isAttachmentPath?.(fp) && !window.isSkillPath?.(fp) && !window.isSubagentLogPath?.(fp)) {
        return `ERROR: ${fp} is inside .agent and cannot be read by a tool call.`;
    }
    const meta = window.registry?.meta?.[fp];
    if (meta && meta.kind === 'directory') {
        return `ERROR: ${fp} is a directory, not a PDF file.`;
    }
    return null;
}

// Viewer-facing path check: looser than checkPdfPathAccess so user-opened tabs
// can open any visible workspace file plus .agent/attachments/*.pdf, but still
// blocks empty paths, traversal, sensitive user files, and directories.
function checkViewerPdfPath(fp) {
    if (!fp) return 'ERROR: filepath is required.';
    if (fp.split('/').some(seg => seg === '.' || seg === '..')) {
        return 'ERROR: Path cannot contain "." or ".." segments.';
    }
    if (window.isSensitiveUserFile?.(fp)) {
        return `ERROR: ${fp} is a private user settings file and cannot be opened.`;
    }
    const meta = window.registry?.meta?.[fp];
    if (meta && meta.kind === 'directory') {
        return `ERROR: ${fp} is a directory, not a PDF file.`;
    }
    return null;
}

function hashPasswordKey(pw) {
    if (!pw) return 'nopw';
    const s = String(pw);
    let h1 = 0x811c9dc5;
    let h2 = 0x811c9dc5 ^ 0x9e3779b9;
    for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        h1 ^= c;
        h1 = Math.imul(h1, 0x01000193);
        h2 ^= (c + i);
        h2 = Math.imul(h2, 0x01000193);
    }
    return `${(h1 >>> 0).toString(36)}_${(h2 >>> 0).toString(36)}`;
}

function dataUrlToBytes(dataUrl) {
    const commaIdx = dataUrl.indexOf(',');
    if (commaIdx === -1) return null;
    const header = dataUrl.slice(0, commaIdx);
    const body = dataUrl.slice(commaIdx + 1);
    if (/;base64/i.test(header)) {
        const bin = atob(body);
        const out = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
        return out;
    }
    return new TextEncoder().encode(decodeURIComponent(body));
}

function hasPdfHeader(u8) {
    if (!u8 || u8.length < 5) return false;
    const limit = Math.min(u8.length, 1024);
    for (let i = 0; i <= limit - 5; i++) {
        if (
            u8[i] === 0x25 &&
            u8[i + 1] === 0x50 &&
            u8[i + 2] === 0x44 &&
            u8[i + 3] === 0x46 &&
            u8[i + 4] === 0x2D
        ) {
            return true;
        }
    }
    return false;
}

function destroyEntryIfIdle(entry) {
    if (!entry) return;
    if (entry.refs <= 0 && entry.doc) {
        const d = entry.doc;
        entry.doc = null;
        try { Promise.resolve(d.destroy()).catch(() => {}); } catch (_) {}
    } else {
        entry.pendingDestroy = true;
    }
}

function clearPdfCache() {
    _cacheEpoch++;
    for (const entry of _docCache.values()) {
        destroyEntryIfIdle(entry);
    }
    _docCache.clear();
    _inFlightLoads.clear();
    _textCache.clear();
    _textCacheTotalChars = 0;
}

function evictTextCacheIfNeeded(keepKey = null) {
    while (_textCache.size > MAX_TEXT_CACHE_DOCS || _textCacheTotalChars > MAX_TEXT_CACHE_CHARS) {
        let oldest = null;
        for (const entry of _textCache.values()) {
            if (entry.key === keepKey) continue;
            if (!oldest || entry.lastUsed < oldest.lastUsed) {
                oldest = entry;
            }
        }
        if (!oldest) break;
        _textCache.delete(oldest.key);
        _textCacheTotalChars = Math.max(0, _textCacheTotalChars - oldest.charCount);
    }
}

function storePageTextInCache(key, numPages, pageRecord) {
    let entry = _textCache.get(key);
    if (!entry) {
        entry = {
            key,
            numPages,
            pagesByNum: new Map(),
            charCount: 0,
            complete: false,
            lastUsed: Date.now()
        };
        _textCache.set(key, entry);
    }
    entry.numPages = numPages;
    entry.lastUsed = Date.now();
    const prev = entry.pagesByNum.get(pageRecord.page);
    if (prev) {
        entry.charCount -= prev.charCount;
        _textCacheTotalChars = Math.max(0, _textCacheTotalChars - prev.charCount);
    }
    entry.pagesByNum.set(pageRecord.page, pageRecord);
    entry.charCount += pageRecord.charCount;
    _textCacheTotalChars += pageRecord.charCount;
    if (entry.pagesByNum.size >= numPages) {
        entry.complete = true;
    }
    evictTextCacheIfNeeded(key);
}

function ensureWorkspaceCacheCurrent() {
    const curRoot = window.rootHandle || null;
    if (curRoot !== _lastRootHandle) {
        _lastRootHandle = curRoot;
        clearPdfCache();
    }
}

function getIdleDocCacheBytes() {
    let total = 0;
    for (const entry of _docCache.values()) {
        if (entry.refs <= 0) total += (entry.size || 0);
    }
    return total;
}

// Evict least-recently-used entries that hold NO live references (viewer tabs
// or active tool calls). Entries with refs > 0 are always kept. If every entry
// is referenced, the cache is allowed to grow past MAX_CACHED_DOCS until callers
// release their refs. Idle docs are bounded by both count and total byte size.
function evictLruIfNeeded() {
    while (_docCache.size > MAX_CACHED_DOCS || getIdleDocCacheBytes() > MAX_CACHED_IDLE_BYTES) {
        let candidate = null;
        for (const entry of _docCache.values()) {
            if (entry.refs > 0) continue;
            if (!candidate || entry.lastUsed < candidate.lastUsed) {
                candidate = entry;
            }
        }
        if (!candidate) break;
        _docCache.delete(candidate.key);
        destroyEntryIfIdle(candidate);
    }
}

// Decrement a cache entry's ref count; when it hits zero and the entry is
// already marked for destruction, destroy it and re-run LRU eviction so the
// total cached docs drop back to MAX_CACHED_DOCS.
function releasePdfDocEntry(entry) {
    if (!entry) return;
    entry.refs = Math.max(0, entry.refs - 1);
    if (entry.refs === 0) {
        if (entry.pendingDestroy) {
            destroyEntryIfIdle(entry);
        }
        evictLruIfNeeded();
    }
}

function formatPdfError(fp, err, signal) {
    if (!err) return `ERROR: Failed to read ${fp}.`;
    const name = err.name || '';
    if (name === 'PasswordException') {
        if (err.code === 2) {
            return `ERROR: Incorrect password for ${fp}.`;
        }
        return `ERROR: ${fp} is password-protected. Pass the password parameter to open it.`;
    }
    if (name === 'InvalidPDFException') {
        return `ERROR: ${fp} is not a valid or supported PDF file.`;
    }
    if (name === 'AbortError' && signal?.aborted) {
        return 'ERROR: PDF operation was cancelled.';
    }
    const stage = err._pdfStage ? `[${err._pdfStage}] ` : '';
    const msg = err.message || String(err);
    if (msg.startsWith('ERROR:')) return msg;
    const prefix = name && name !== 'Error' ? `${name}: ` : '';
    return `ERROR: ${stage}${prefix}${msg}`;
}

function tagStageError(stage, err) {
    if (err && typeof err === 'object' && !err._pdfStage) {
        try { err._pdfStage = stage; } catch (_) {}
    }
    return err;
}

// ---------------------------------------------------------------------------
// Source providers: let other modules (e.g. office_host.js) supply PDF bytes for
// non-PDF paths. A provider is {id, match(fp)->bool, resolve(fp, password, resolveRaw)}
// and resolve() returns {key, size, readBytes} or {error}. All PDF consumers
// (viewer, view_pdf API, grep) go through resolvePdfSource, so they work unchanged.
// ---------------------------------------------------------------------------
const _sourceProviders = [];

function registerPdfSourceProvider(provider) {
    if (!provider || typeof provider.id !== 'string' || typeof provider.match !== 'function' || typeof provider.resolve !== 'function') {
        throw new Error('registerSourceProvider: expected {id, match(fp), resolve(fp, password, resolveRaw)}');
    }
    const idx = _sourceProviders.findIndex(p => p.id === provider.id);
    if (idx >= 0) _sourceProviders.splice(idx, 1, provider);
    else _sourceProviders.push(provider);
    clearPdfCache();
    return () => {
        const i = _sourceProviders.indexOf(provider);
        if (i >= 0) { _sourceProviders.splice(i, 1); clearPdfCache(); }
    };
}

async function resolvePdfSource(fp, password) {
    for (const p of _sourceProviders) {
        let matched = false;
        try { matched = !!p.match(fp); } catch (_) { matched = false; }
        if (!matched) continue;
        try {
            const res = await p.resolve(fp, password, resolveRawFileSource);
            return res || { error: `ERROR: ${fp} could not be resolved by the '${p.id}' source provider.` };
        } catch (e) {
            const msg = e?.message || String(e);
            return { error: msg.startsWith('ERROR:') ? msg : `ERROR: ${msg}` };
        }
    }
    return resolveRawFileSource(fp, password);
}

async function resolveRawFileSource(fp, password) {
    const meta = window.registry?.meta?.[fp] || null;
    const cachedVal = window.registry?.files?.[fp];
    const wsKey = (window.rootHandle && typeof window.wsStorageName === 'function')
        ? window.wsStorageName(window.rootHandle)
        : 'mem';
    const pwKey = hashPasswordKey(password);

    // 1. In-memory Blob / TypedArray / ArrayBuffer / data: URL (attachments, virtual in-memory files)
    if (typeof Blob !== 'undefined' && cachedVal instanceof Blob) {
        if (cachedVal.size > MAX_PDF_BYTES) {
            return { error: `ERROR: ${fp} exceeds the 64 MB PDF size limit (${Math.round(cachedVal.size / (1024 * 1024))} MB).` };
        }
        const key = `${wsKey}|${fp}|blob:${cachedVal.size}:${cachedVal.lastModified || meta?.mtime || 0}|${pwKey}`;
        return {
            key,
            size: cachedVal.size,
            ownedBytes: true,
            readBytes: async () => new Uint8Array(await cachedVal.arrayBuffer())
        };
    }
    if (cachedVal instanceof ArrayBuffer || ArrayBuffer.isView(cachedVal)) {
        const u8 = cachedVal instanceof ArrayBuffer
            ? new Uint8Array(cachedVal)
            : new Uint8Array(cachedVal.buffer, cachedVal.byteOffset, cachedVal.byteLength);
        if (u8.byteLength > MAX_PDF_BYTES) {
            return { error: `ERROR: ${fp} exceeds the 64 MB PDF size limit.` };
        }
        const key = `${wsKey}|${fp}|buf:${u8.byteLength}:${meta?.mtime || 0}|${pwKey}`;
        return {
            key,
            size: u8.byteLength,
            readBytes: async () => u8
        };
    }
    if (typeof cachedVal === 'string' && cachedVal.startsWith('data:')) {
        const approxSize = Math.floor(cachedVal.length * 0.75);
        if (approxSize > MAX_PDF_BYTES) {
            return { error: `ERROR: ${fp} exceeds the 64 MB PDF size limit.` };
        }
        const key = `${wsKey}|${fp}|data:${cachedVal.length}:${cachedVal.slice(0, 48)}:${cachedVal.slice(-16)}|${pwKey}`;
        return {
            key,
            size: approxSize,
            ownedBytes: true,
            readBytes: async () => dataUrlToBytes(cachedVal)
        };
    }

    // 2. Workspace handle (WebDAV, Local FS, VFS)
    if (!window.rootHandle) {
        if (typeof cachedVal === 'string') {
            return { error: `ERROR: ${fp} does not appear to be a binary PDF file.` };
        }
        return { error: `ERROR: ${fp} not found` };
    }

    // On WebDAV, handle.getFile() executes a full HTTP GET. Derive the cache key from
    // registry.meta first so repeated page reads reuse the cached PDFDocumentProxy.
    if (window.rootHandle.isWebDAV) {
        if (!meta || meta.kind !== 'file') {
            const exists = typeof window.fileExistsOnDisk === 'function' ? await window.fileExistsOnDisk(fp) : false;
            if (!exists) return { error: `ERROR: ${fp} not found` };
        }
        const metaSize = typeof meta?.size === 'number' ? meta.size : null;
        if (metaSize !== null && metaSize > MAX_PDF_BYTES) {
            return { error: `ERROR: ${fp} exceeds the 64 MB PDF size limit (${Math.round(metaSize / (1024 * 1024))} MB).` };
        }
        const key = `${wsKey}|${fp}|wd:${metaSize ?? 'u'}:${meta?.mtime ?? 'u'}|${pwKey}`;
        return {
            key,
            size: metaSize,
            ownedBytes: true,
            readBytes: async () => {
                const handle = meta?.handle || await window.getHandleByPath(fp);
                if (!handle || typeof handle.getFile !== 'function') throw new Error(`ERROR: ${fp} not found`);
                const file = await handle.getFile();
                if (file.size > MAX_PDF_BYTES) {
                    throw new Error(`ERROR: ${fp} exceeds the 64 MB PDF size limit (${Math.round(file.size / (1024 * 1024))} MB).`);
                }
                return new Uint8Array(await file.arrayBuffer());
            }
        };
    }

    // Local FS / VFS: handle.getFile() is local/cheap; check size + lastModified before reading bytes.
    let handle = meta?.handle || null;
    if (!handle) {
        try { handle = await window.getHandleByPath(fp); } catch (_) { handle = null; }
    }
    if (!handle || typeof handle.getFile !== 'function') {
        return { error: `ERROR: ${fp} not found` };
    }
    let file;
    try {
        file = await handle.getFile();
    } catch (_) {
        return { error: `ERROR: ${fp} not found` };
    }
    if (file.size > MAX_PDF_BYTES) {
        return { error: `ERROR: ${fp} exceeds the 64 MB PDF size limit (${Math.round(file.size / (1024 * 1024))} MB).` };
    }
    const key = `${wsKey}|${fp}|fs:${file.size}:${file.lastModified || 0}|${pwKey}`;
    return {
        key,
        size: file.size,
        ownedBytes: true,
        readBytes: async () => new Uint8Array(await file.arrayBuffer())
    };
}

function createInFlightLoad(fp, src, password) {
    const rec = {
        promise: null,
        waiters: 0,
        entry: null,
        settled: false,
        epoch: _cacheEpoch,
        abortCtrl: new AbortController()
    };

    rec.promise = (async () => {
        const loadSignal = rec.abortCtrl.signal;
        let loadSlotHeld = false;
        try {
            await acquireLoadSlot(loadSignal);
            loadSlotHeld = true;
            if (loadSignal.aborted || rec.waiters <= 0) throw makeAbortError();

            let pdfjsLib;
            try {
                pdfjsLib = await loadPdfJs();
            } catch (err) {
                throw tagStageError('loadPdfJs', err);
            }
            if (loadSignal.aborted || rec.waiters <= 0) throw makeAbortError();

            let rawBytes;
            try {
                rawBytes = await src.readBytes();
            } catch (err) {
                throw tagStageError('readBytes', err);
            }
            if (loadSignal.aborted || rec.waiters <= 0) throw makeAbortError();
            if (!rawBytes || !hasPdfHeader(rawBytes)) {
                throw new Error(`ERROR: ${fp} is not a valid PDF file (missing %PDF- header).`);
            }

            const byteLength = rawBytes.byteLength;
            // pdf.js transfers/detaches the underlying ArrayBuffer to its worker.
            // Only copy when the source buffer may be shared (e.g. registry.files or office_host).
            const isTransferableOwned = src.ownedBytes === true
                && rawBytes.byteOffset === 0
                && rawBytes.byteLength === rawBytes.buffer.byteLength;
            const dataForWorker = isTransferableOwned ? rawBytes : rawBytes.slice();
            rawBytes = null;

            const docOpts = {
                data: dataForWorker,
                cMapUrl: `${PDFJS_BASE}/cmaps/`,
                cMapPacked: true,
                standardFontDataUrl: `${PDFJS_BASE}/standard_fonts/`,
                wasmUrl: `${PDFJS_BASE}/wasm/`
            };
            if (typeof password === 'string' && password.length > 0) {
                docOpts.password = password;
            }

            let doc;
            try {
                const loadingTask = pdfjsLib.getDocument(docOpts);
                const onLoadAbort = () => {
                    try { loadingTask.destroy(); } catch (_) {}
                };
                if (loadSignal.aborted) {
                    onLoadAbort();
                    throw makeAbortError();
                }
                loadSignal.addEventListener('abort', onLoadAbort, { once: true });
                try {
                    doc = await loadingTask.promise;
                } finally {
                    loadSignal.removeEventListener('abort', onLoadAbort);
                }
            } catch (err) {
                if (loadSignal.aborted) throw makeAbortError();
                throw tagStageError('getDocument', err);
            }

            // Synchronously hand off every active waiter into entry.refs BEFORE inserting into
            // _docCache and running LRU eviction, so the newly loaded entry can never be
            // self-evicted or closed during the microtask handoff.
            rec.settled = true;
            if (_inFlightLoads.get(src.key) === rec) {
                _inFlightLoads.delete(src.key);
            }
            if (rec.waiters <= 0) {
                try { Promise.resolve(doc.destroy()).catch(() => {}); } catch (_) {}
                throw makeAbortError();
            }

            const entry = {
                key: src.key,
                doc,
                size: byteLength,
                lastUsed: Date.now(),
                refs: rec.waiters,
                pendingDestroy: false
            };
            rec.entry = entry;

            if (rec.epoch === _cacheEpoch) {
                _docCache.set(src.key, entry);
                evictLruIfNeeded();
                _drainToolDocQueue();
            } else {
                // clearPdfCache() ran while loading: don't pollute the fresh cache,
                // and destroy this doc as soon as its existing waiters release.
                entry.pendingDestroy = true;
            }
            return entry;
        } catch (err) {
            rec.settled = true;
            if (_inFlightLoads.get(src.key) === rec) {
                _inFlightLoads.delete(src.key);
            }
            throw err;
        } finally {
            if (loadSlotHeld) releaseLoadSlot();
        }
    })();

    // Prevent unhandledRejection warnings if all waiters abort and detach early.
    rec.promise.catch(() => {});
    return rec;
}

function awaitInFlightLoad(rec, key, signal) {
    if (signal?.aborted) return Promise.reject(makeAbortError());
    rec.waiters++;
    return new Promise((resolve, reject) => {
        let done = false;
        const onAbort = () => {
            if (done) return;
            done = true;
            if (!rec.settled) {
                rec.waiters = Math.max(0, rec.waiters - 1);
                if (rec.waiters === 0) {
                    if (_inFlightLoads.get(key) === rec) _inFlightLoads.delete(key);
                    rec.abortCtrl.abort();
                }
            } else if (rec.entry) {
                // rec.promise already settled and converted our waiter into +1 on rec.entry.refs.
                releasePdfDocEntry(rec.entry);
            }
            reject(makeAbortError());
        };
        if (signal) {
            signal.addEventListener('abort', onAbort, { once: true });
        }
        rec.promise.then(
            (entry) => {
                if (done) return;
                done = true;
                if (signal) signal.removeEventListener('abort', onAbort);
                if (signal?.aborted) {
                    releasePdfDocEntry(entry);
                    reject(makeAbortError());
                    return;
                }
                entry.lastUsed = Date.now();
                resolve(entry);
            },
            (err) => {
                if (done) return;
                done = true;
                if (signal) signal.removeEventListener('abort', onAbort);
                reject(err);
            }
        );
    });
}

async function acquirePdfDoc(fp, password, signal, preResolvedSrc = null) {
    ensureWorkspaceCacheCurrent();
    if (signal?.aborted) throw makeAbortError();

    const src = preResolvedSrc || await resolvePdfSource(fp, password);
    if (src.error) throw new Error(src.error);
    if (signal?.aborted) throw makeAbortError();

    const existing = _docCache.get(src.key);
    if (existing && existing.doc) {
        existing.lastUsed = Date.now();
        existing.refs++;
        return existing;
    }

    let rec = _inFlightLoads.get(src.key);
    if (!rec) {
        rec = createInFlightLoad(fp, src, password);
        _inFlightLoads.set(src.key, rec);
    }

    const entry = await awaitInFlightLoad(rec, src.key, signal);
    if (!entry || !entry.doc) {
        if (entry) releasePdfDocEntry(entry);
        throw new Error(`ERROR: PDF cache entry was closed while loading ${fp}; retry the call.`);
    }
    return entry;
}

async function withPdfDoc(rawFp, password, signal, fn) {
    const fp = normalizeFp(rawFp);
    const accessErr = checkPdfPathAccess(fp);
    if (accessErr) return { error: accessErr };

    ensureWorkspaceCacheCurrent();
    if (signal?.aborted) return { error: 'ERROR: PDF operation was cancelled.' };

    const src = await resolvePdfSource(fp, password);
    if (src.error) return { error: src.error };

    let slotAcquired = false;
    let entry = null;
    try {
        await acquireToolDocSlot(src.key, signal);
        slotAcquired = true;
        entry = await acquirePdfDoc(fp, password, signal, src);
        return await fn(entry, fp);
    } catch (err) {
        if (!(err?.name === 'AbortError' && signal?.aborted)) {
            console.error('[pdf_host] error for', fp, err);
        }
        return { error: formatPdfError(fp, err, signal) };
    } finally {
        if (entry) releasePdfDocEntry(entry);
        if (slotAcquired) releaseToolDocSlot(src.key);
    }
}

async function resolveDestPage(doc, dest) {
    try {
        let resolved = dest;
        if (typeof resolved === 'string') {
            resolved = await doc.getDestination(resolved);
        }
        if (!Array.isArray(resolved) || resolved.length === 0) return null;
        const ref = resolved[0];
        if (typeof ref === 'number' && Number.isInteger(ref)) {
            return ref + 1;
        }
        if (ref && typeof ref === 'object') {
            const idx = await doc.getPageIndex(ref);
            return Number.isInteger(idx) ? idx + 1 : null;
        }
    } catch (_) {}
    return null;
}

async function extractOutline(doc) {
    let rawOutline = null;
    try {
        rawOutline = await doc.getOutline();
    } catch (_) {
        return { items: [], truncated: false };
    }
    if (!Array.isArray(rawOutline) || !rawOutline.length) {
        return { items: [], truncated: false };
    }

    const items = [];
    let truncated = false;

    async function walk(nodes, level) {
        for (const node of nodes) {
            if (!node) continue;
            if (items.length >= MAX_OUTLINE_ITEMS) {
                truncated = true;
                return;
            }
            const title = String(node.title || '').replace(/\s+/g, ' ').trim();
            const page = node.dest ? await resolveDestPage(doc, node.dest) : null;
            if (title) {
                items.push({ title, page, level });
            }
            if (Array.isArray(node.items) && node.items.length && items.length < MAX_OUTLINE_ITEMS) {
                await walk(node.items, level + 1);
            }
        }
    }

    await walk(rawOutline, 0);
    return { items, truncated };
}

function reconstructPageText(textContent) {
    const items = (textContent && Array.isArray(textContent.items)) ? textContent.items : [];
    const chunks = [];
    let prevY = null;
    let prevEndX = null;
    let prevFontH = 12;
    let lastChar = '';

    for (const item of items) {
        if (!item || typeof item.str !== 'string') continue;
        const str = item.str;
        const t = Array.isArray(item.transform) ? item.transform : null;
        const x = t ? Number(t[4]) : 0;
        const y = t ? Number(t[5]) : 0;
        const fontH = t
            ? (Math.hypot(Number(t[2]) || 0, Number(t[3]) || 0) || Math.hypot(Number(t[0]) || 0, Number(t[1]) || 0) || 12)
            : 12;

        if (str.length > 0 && prevY !== null && t) {
            const dy = Math.abs(y - prevY);
            const lineThreshold = Math.max(3, Math.min(prevFontH, fontH) * 0.45);
            if (dy > lineThreshold) {
                const paraThreshold = Math.max(prevFontH, fontH) * 1.85;
                if (dy > paraThreshold && lastChar !== '\n') {
                    chunks.push('\n\n');
                } else if (lastChar !== '\n') {
                    chunks.push('\n');
                }
                lastChar = '\n';
                prevEndX = null;
            } else if (prevEndX !== null) {
                const gap = x - prevEndX;
                const spaceThreshold = Math.max(1.5, fontH * 0.22);
                const needsSpace = gap > spaceThreshold &&
                    lastChar && !/\s/.test(lastChar) &&
                    !/^\s/.test(str);
                if (needsSpace) {
                    chunks.push(gap > fontH * 1.6 ? '  ' : ' ');
                    lastChar = ' ';
                }
            }
        }

        if (str.length > 0) {
            chunks.push(str);
            lastChar = str[str.length - 1];
            if (t) {
                prevY = y;
                prevFontH = fontH;
                prevEndX = x + (typeof item.width === 'number' ? item.width : 0);
            }
        }

        if (item.hasEOL) {
            if (lastChar !== '\n') {
                chunks.push('\n');
                lastChar = '\n';
            }
            prevY = null;
            prevEndX = null;
        }
    }

    return chunks
        .join('')
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

// Printed page labels (e.g. "i", "ii", "1") from the PDF's /PageLabels tree.
// Returns an array indexed by (pageIndex - 1), or null when the document has no
// labels or every label equals its 1-based index. Cached on the doc entry.
async function getPageLabelsCached(entry) {
    if (entry.pageLabels !== undefined) return entry.pageLabels;
    let labels = null;
    try {
        const raw = await entry.doc.getPageLabels();
        if (Array.isArray(raw) && raw.length) {
            const norm = raw.map(l => (typeof l === 'string' ? l.trim() : ''));
            if (norm.some((l, i) => l && l !== String(i + 1))) labels = norm;
        }
    } catch (_) {}
    entry.pageLabels = labels;
    return labels;
}

function labelForPage(labels, n) {
    const l = labels ? labels[n - 1] : '';
    return l && l !== String(n) ? l : null;
}

async function pdfInfo(fp, opts = {}, signal = null) {
    const password = typeof opts?.password === 'string' ? opts.password : undefined;
    return withPdfDoc(fp, password, signal, async (entry) => {
        const doc = entry.doc;
        let metaInfo = {};
        try {
            const m = await doc.getMetadata();
            if (m && m.info && typeof m.info === 'object') metaInfo = m.info;
        } catch (_) {}

        const outlineRes = await extractOutline(doc);
        const pageLabels = await getPageLabelsCached(entry);
        const cleanStr = (v) => (typeof v === 'string' && v.trim()) ? v.trim() : null;

        return {
            numPages: doc.numPages,
            fileSize: entry.size,
            title: cleanStr(metaInfo.Title),
            author: cleanStr(metaInfo.Author),
            subject: cleanStr(metaInfo.Subject),
            creator: cleanStr(metaInfo.Creator),
            producer: cleanStr(metaInfo.Producer),
            encrypted: Boolean(password),
            outline: outlineRes.items,
            outlineTruncated: outlineRes.truncated,
            pageLabels
        };
    });
}

function resolveTargetPageList(rawPages, numPages) {
    if (rawPages === 'all' || rawPages === undefined || rawPages === null) {
        const all = [];
        for (let p = 1; p <= numPages; p++) all.push(p);
        return { pages: all };
    }
    if (!Array.isArray(rawPages)) {
        return { error: 'ERROR: pages must be an array of 1-based page numbers or "all".' };
    }
    const targetPages = [];
    const seen = new Set();
    for (const p of rawPages) {
        const n = Number(p);
        if (Number.isInteger(n) && n >= 1 && n <= numPages && !seen.has(n)) {
            seen.add(n);
            targetPages.push(n);
        }
    }
    return { pages: targetPages };
}

function buildBudgetedTextResult(numPages, targetPages, pagesByNum, maxChars) {
    const pages = [];
    let totalChars = 0;
    let truncatedByChars = false;

    for (const pageNum of targetPages) {
        const rec = pagesByNum.get(pageNum);
        if (!rec) continue;
        let text = rec.text;
        if (maxChars !== null && totalChars + text.length > maxChars) {
            const remaining = Math.max(0, maxChars - totalChars);
            if (pages.length > 0 && remaining < 200) {
                truncatedByChars = true;
                break;
            }
            text = text.slice(0, remaining);
            truncatedByChars = true;
        }
        totalChars += text.length;
        pages.push({
            page: pageNum,
            text,
            charCount: text.length,
            lowText: rec.lowText
        });
        if (truncatedByChars) break;
    }

    return { numPages, pages, totalChars, truncatedByChars };
}

async function pdfText(rawFp, opts = {}, signal = null) {
    const fp = normalizeFp(rawFp);
    const accessErr = checkPdfPathAccess(fp);
    if (accessErr) return { error: accessErr };

    const password = typeof opts?.password === 'string' ? opts.password : undefined;
    const rawPages = opts?.pages;
    if (rawPages !== 'all' && rawPages !== undefined && rawPages !== null && !Array.isArray(rawPages)) {
        return { error: 'ERROR: pages must be an array of 1-based page numbers or "all".' };
    }
    const maxChars = (typeof opts?.maxChars === 'number' && Number.isFinite(opts.maxChars) && opts.maxChars > 0)
        ? Math.floor(opts.maxChars)
        : null;

    ensureWorkspaceCacheCurrent();
    if (signal?.aborted) return { error: 'ERROR: PDF operation was cancelled.' };

    const src = await resolvePdfSource(fp, password);
    if (src.error) return { error: src.error };

    const tryServeCachedText = () => {
        const cachedText = _textCache.get(src.key);
        if (!cachedText) return null;
        const wantAll = rawPages === 'all' || rawPages === undefined || rawPages === null;
        const resolved = resolveTargetPageList(rawPages, cachedText.numPages);
        if (resolved.error) return null;
        const hasAllNeeded = wantAll
            ? cachedText.complete
            : resolved.pages.every(p => cachedText.pagesByNum.has(p));
        if (!hasAllNeeded) return null;
        cachedText.lastUsed = Date.now();
        return buildBudgetedTextResult(cachedText.numPages, resolved.pages, cachedText.pagesByNum, maxChars);
    };

    // Fast path: serve from extracted-text LRU cache without reopening PDFDocumentProxy or hitting WebDAV.
    const fastHit = tryServeCachedText();
    if (fastHit) return fastHit;

    let slotAcquired = false;
    let entry = null;
    try {
        await acquireToolDocSlot(src.key, signal);
        slotAcquired = true;

        // Re-check text cache in case another concurrent call populated it while we waited.
        const postWaitHit = tryServeCachedText();
        if (postWaitHit) return postWaitHit;

        entry = await acquirePdfDoc(fp, password, signal, src);
        const doc = entry.doc;
        const numPages = doc.numPages;

        const resolved = resolveTargetPageList(rawPages, numPages);
        if (resolved.error) return { error: resolved.error };
        const targetPages = resolved.pages;

        const pages = [];
        let totalChars = 0;
        let truncatedByChars = false;
        const cacheEntry = _textCache.get(src.key);

        for (const pageNum of targetPages) {
            if (signal?.aborted) throw makeAbortError();

            let rec = cacheEntry?.pagesByNum?.get(pageNum) || null;
            if (!rec) {
                let page = null;
                try {
                    page = await doc.getPage(pageNum);
                    const tc = await page.getTextContent();
                    const fullText = reconstructPageText(tc);
                    const nonWsLen = fullText.replace(/\s+/g, '').length;
                    rec = {
                        page: pageNum,
                        text: fullText,
                        charCount: fullText.length,
                        lowText: nonWsLen < 20
                    };
                    // Always cache full untruncated page text so later grep / view_pdf calls stay accurate.
                    storePageTextInCache(src.key, numPages, rec);
                } finally {
                    if (page) {
                        try { page.cleanup(); } catch (_) {}
                    }
                }
            }

            let text = rec.text;
            if (maxChars !== null && totalChars + text.length > maxChars) {
                const remaining = Math.max(0, maxChars - totalChars);
                if (pages.length > 0 && remaining < 200) {
                    truncatedByChars = true;
                    break;
                }
                text = text.slice(0, remaining);
                truncatedByChars = true;
            }

            totalChars += text.length;
            pages.push({
                page: pageNum,
                text,
                charCount: text.length,
                lowText: rec.lowText
            });

            if (truncatedByChars) break;
        }

        return {
            numPages,
            pages,
            totalChars,
            truncatedByChars
        };
    } catch (err) {
        if (!(err?.name === 'AbortError' && signal?.aborted)) {
            console.error('[pdf_host] error for', fp, err);
        }
        return { error: formatPdfError(fp, err, signal) };
    } finally {
        if (entry) releasePdfDocEntry(entry);
        if (slotAcquired) releaseToolDocSlot(src.key);
    }
}

function clampVal(v, lo, hi) {
    return Math.min(hi, Math.max(lo, v));
}

async function renderPageFromEntry(entry, n, { maxMegapixels = null, crop = null, maxSide = MAX_RENDER_SIDE }, signal = null) {
    const doc = entry.doc;
    if (n > doc.numPages) {
        return { error: `ERROR: Page ${n} out of range (document has ${doc.numPages} page${doc.numPages === 1 ? '' : 's'}).` };
    }
    if (signal?.aborted) throw makeAbortError();
    const pageLabel = labelForPage(await getPageLabelsCached(entry), n);

    let page = null;
    let canvas = null;
    try {
        page = await doc.getPage(n);
        const baseVp = page.getViewport({ scale: 1 });
        const baseW = Math.max(1, baseVp.width);
        const baseH = Math.max(1, baseVp.height);

        const hasCrop = !!(crop && ['x', 'y', 'width', 'height'].some(k => typeof crop[k] === 'number' && Number.isFinite(crop[k])));
        let cx = 0, cy = 0, cw = 1, ch = 1;
        if (hasCrop) {
            cx = clampVal(Number.isFinite(crop.x) ? crop.x : 0, 0, 0.999);
            cy = clampVal(Number.isFinite(crop.y) ? crop.y : 0, 0, 0.999);
            cw = clampVal(Number.isFinite(crop.width) ? crop.width : (1 - cx), 0.001, 1 - cx);
            ch = clampVal(Number.isFinite(crop.height) ? crop.height : (1 - cy), 0.001, 1 - cy);
        }

        const regionW = Math.max(1, baseW * cw);
        const regionH = Math.max(1, baseH * ch);

        // Compute dynamic scale to hit maxSide (default MAX_RENDER_SIDE) on longest edge, bounded by maxMegapixels.
        let scale = maxSide / Math.max(regionW, regionH);
        scale = clampVal(scale, 0.02, 4.0);

        if (maxMegapixels) {
            const maxPx = maxMegapixels * 1e6;
            const estArea = (regionW * scale) * (regionH * scale);
            if (estArea > maxPx) {
                scale *= Math.sqrt(maxPx / estArea);
            }
        }

        const fullVp = page.getViewport({ scale });
        const fullW = Math.max(1, Math.round(fullVp.width));
        const fullH = Math.max(1, Math.round(fullVp.height));

        const sx = hasCrop ? Math.min(fullW - 1, Math.max(0, Math.round(cx * fullW))) : 0;
        const sy = hasCrop ? Math.min(fullH - 1, Math.max(0, Math.round(cy * fullH))) : 0;
        const outW = hasCrop ? Math.max(1, Math.min(fullW - sx, Math.round(cw * fullW))) : fullW;
        const outH = hasCrop ? Math.max(1, Math.min(fullH - sy, Math.round(ch * fullH))) : fullH;

        canvas = document.createElement('canvas');
        canvas.width = outW;
        canvas.height = outH;
        const ctx = canvas.getContext('2d', { alpha: false });
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, outW, outH);

        const renderTask = page.render({
            canvas,
            canvasContext: ctx,
            viewport: fullVp,
            transform: hasCrop ? [1, 0, 0, 1, -sx, -sy] : null,
            background: 'rgb(255,255,255)'
        });

        if (signal) {
            const onAbort = () => {
                try { renderTask.cancel(); } catch (_) {}
            };
            if (signal.aborted) {
                onAbort();
            } else {
                signal.addEventListener('abort', onAbort, { once: true });
            }
            try {
                await renderTask.promise;
            } finally {
                signal.removeEventListener('abort', onAbort);
            }
        } else {
            await renderTask.promise;
        }

        if (signal?.aborted) throw makeAbortError();

        const dataUrl = canvas.toDataURL('image/jpeg', JPEG_QUALITY);
        return {
            page: n,
            pageLabel,
            numPages: doc.numPages,
            dataUrl,
            width: outW,
            height: outH,
            sourceWidth: fullW,
            sourceHeight: fullH,
            crop: hasCrop ? { x: sx, y: sy, width: outW, height: outH } : null
        };
    } finally {
        if (page) {
            try { page.cleanup(); } catch (_) {}
        }
        if (canvas) {
            canvas.width = 0;
            canvas.height = 0;
        }
    }
}

async function pdfRenderPage(fp, pageNum, opts = {}, signal = null) {
    const n = Number(pageNum);
    if (!Number.isInteger(n) || n < 1) {
        return { error: `ERROR: Invalid page number: ${pageNum}` };
    }
    const password = typeof opts?.password === 'string' ? opts.password : undefined;
    const maxMegapixels = (typeof opts?.maxMegapixels === 'number' && Number.isFinite(opts.maxMegapixels) && opts.maxMegapixels > 0)
        ? opts.maxMegapixels
        : null;
    const crop = (opts && opts.crop && typeof opts.crop === 'object') ? opts.crop : null;
    const maxSide = (typeof opts?.maxSide === 'number' && opts.maxSide >= 32)
        ? Math.min(opts.maxSide, MAX_RENDER_SIDE)
        : MAX_RENDER_SIDE;

    return withPdfDoc(fp, password, signal, (entry) =>
        renderPageFromEntry(entry, n, { maxMegapixels, crop, maxSide }, signal)
    );
}

// Renders many pages as small thumbnails and composites them into one labelled
// contact sheet (via window.buildContactSheet). Returns the sheet plus per-tile
// { page, error? } info, or { error }.
async function pdfContactSheet(fp, pages, opts = {}, signal = null) {
    if (!Array.isArray(pages) || pages.length < 1 || pages.length > 64
        || !pages.every(p => Number.isInteger(p) && p >= 1)) {
        return { error: 'ERROR: pages must be an array of 1-64 positive page numbers.' };
    }
    if (typeof window.buildContactSheet !== 'function') {
        return { error: 'ERROR: contact sheet renderer not loaded.' };
    }
    const password = typeof opts?.password === 'string' ? opts.password : undefined;
    const thumbRaw = Number(opts?.thumb);
    const thumb = Number.isFinite(thumbRaw) ? clampVal(Math.round(thumbRaw), 64, 512) : 220;
    const format = typeof opts?.format === 'string' ? opts.format : 'jpeg';
    const qRaw = Number(opts?.quality);
    const quality = Number.isFinite(qRaw) ? qRaw : 0.8;
    const renderMaxSide = clampVal(Math.round(thumb * 1.5), 32, MAX_RENDER_SIDE);

    // Acquire the PDF once for the entire sheet so concurrent tool calls cannot
    // evict and force full reloads between tiles, then release before compositing.
    const rendered = await withPdfDoc(fp, password, signal, async (entry, normFp) => {
        const entries = [];
        const aspects = [];
        const pageLabels = [];
        let firstError = null;
        const labels = await getPageLabelsCached(entry);

        for (const p of pages) {
            if (signal?.aborted) throw makeAbortError();
            let res;
            try {
                res = await renderPageFromEntry(entry, p, { maxSide: renderMaxSide }, signal);
            } catch (err) {
                if (signal?.aborted || err?.name === 'AbortError') throw err;
                res = { error: formatPdfError(normFp, err, signal) };
            }
            if (signal?.aborted) throw makeAbortError();
            const printed = res?.pageLabel || labelForPage(labels, p) || null;
            pageLabels.push(printed);
            // Caption: PDF index, plus the printed label when it differs (e.g. "p. 3 (iii)").
            const label = printed ? `p. ${p} (${printed})` : `p. ${p}`;
            if (!res || res.error || !res.dataUrl) {
                const err = res?.error || 'ERROR: page could not be rendered.';
                if (!firstError) firstError = err;
                entries.push({ label, caption: label, error: err });
                continue;
            }
            entries.push({ dataUrl: res.dataUrl, label, caption: label });
            if (res.width > 0 && res.height > 0) aspects.push(res.height / res.width);
        }

        return { entries, aspects, pageLabels, firstError };
    });

    if (!rendered || rendered.error) {
        return { error: (rendered && rendered.error) || 'ERROR: no pages could be rendered.' };
    }
    const { entries, aspects, pageLabels, firstError } = rendered;
    if (!aspects.length) {
        return { error: firstError || 'ERROR: no pages could be rendered.' };
    }
    aspects.sort((a, b) => a - b);
    const mid = Math.floor(aspects.length / 2);
    const median = aspects.length % 2 ? aspects[mid] : (aspects[mid - 1] + aspects[mid]) / 2;
    const aspect = clampVal(median || 1.294, 0.5, 2);

    const sheet = await window.buildContactSheet(entries, { thumb, aspect, numbered: false, format, quality });
    return { ...sheet, tiles: sheet.tiles.map((t, i) => ({ ...t, page: pages[i], pageLabel: pageLabels[i] || null })) };
}

// Opens a PDF for the in-tab viewer: acquires a ref-counted PDFDocumentProxy,
// loads metadata + outline in one shot, and returns a handle whose release()
// must be called exactly once when the viewer tab is closed / paused-for-workspace-exit.
async function openPdfForViewer(rawFp, opts = {}, signal = null) {
    const fp = normalizeFp(rawFp);
    const accessErr = checkViewerPdfPath(fp);
    if (accessErr) return { error: accessErr };

    const password = typeof opts?.password === 'string' && opts.password ? opts.password : undefined;
    ensureWorkspaceCacheCurrent();
    if (signal?.aborted) return { error: 'ERROR: PDF operation was cancelled.' };

    let entry = null;
    let released = false;
    try {
        entry = await acquirePdfDoc(fp, password, signal);
        const doc = entry.doc;

        let title = null;
        try {
            const m = await doc.getMetadata();
            if (m && m.info && typeof m.info === 'object') {
                const t = m.info.Title;
                title = (typeof t === 'string' && t.trim()) ? t.trim() : null;
            }
        } catch (_) {}

        const outlineRes = await extractOutline(doc);

        const release = () => {
            if (released) return;
            released = true;
            if (entry) releasePdfDocEntry(entry);
        };

        return {
            fp,
            doc,
            pdfjsLib: await loadPdfJs(),
            numPages: doc.numPages,
            fileSize: entry.size,
            title,
            outline: outlineRes.items,
            outlineTruncated: outlineRes.truncated,
            release
        };
    } catch (err) {
        if (entry) releasePdfDocEntry(entry);
        if (!(err?.name === 'AbortError' && signal?.aborted)) {
            console.error('[pdf_host] openPdfForViewer error for', fp, err);
        }
        const name = err?.name || '';
        if (name === 'PasswordException') {
            return {
                error: err.code === 2
                    ? `ERROR: Incorrect password for ${fp}.`
                    : `ERROR: ${fp} is password-protected.`,
                needsPassword: err.code !== 2,
                wrongPassword: err.code === 2
            };
        }
        return { error: formatPdfError(fp, err, signal) };
    }
}

const pdfHost = {
    pdfInfo,
    pdfText,
    pdfRenderPage,
    pdfContactSheet,
    openPdfForViewer,
    clearCache: clearPdfCache,
    registerSourceProvider: registerPdfSourceProvider
};

window.pdfHost = pdfHost;

export { pdfHost, pdfInfo, pdfText, pdfRenderPage, pdfContactSheet, openPdfForViewer, clearPdfCache, registerPdfSourceProvider };