// office_host.js: optional Office document (docx/xlsx/pptx/odt/...) viewing.
//
// Office files are converted to PDF by LibreOffice WASM (@matbee/libreoffice-converter)
// and then flow through the normal PDF pipeline (pdf_viewer, view_pdf API, grep) via a
// pdfHost source provider. The converter needs SharedArrayBuffer (cross-origin
// isolation), which the main app deliberately does NOT have, so conversion normally
// runs in a separate, user-opened engine tab (/jsutils/office_engine/) reached over
// a BroadcastChannel. If this page *is* cross-origin isolated, an in-page transport
// is used instead.
//
// Converted PDFs are cached in memory (LRU) and in Cache Storage, so previously
// converted documents still open/search when the engine tab is closed.

const OFFICE_EXT_RE = window.OFFICE_FILE_EXT_RE || /\.(docx?|xlsx?|pptx?|odt|ods|odp)$/i;
const CHANNEL = 'workbench-office-engine-v1';
const CACHE_NAME = 'workbench-office-pdf-v1';
const CACHE_URL_PREFIX = '/__office_pdf_cache/';
const MEM_CACHE_MAX_DOCS = 6;
const MEM_CACHE_MAX_BYTES = 128 * 1024 * 1024;
const CONVERT_TIMEOUT_MS = 180000;
const ENGINE_STALE_MS = 12000;
const ENGINE_URL = '/jsutils/office_engine/';
const ENGINE_WINDOW_NAME = 'workbench-office-engine';
const INSTALL_HINT = 'python3 scripts/fetch_assets.py fetch libreoffice';

const clientId = (crypto?.randomUUID ? crypto.randomUUID() : `c${Date.now()}${Math.random().toString(36).slice(2)}`);
const engine = { state: 'offline', version: null, percent: 0, message: '', lastSeen: 0, engineId: null, isolated: false, queue: 0 };
const pending = new Map(); // reqId -> {resolve, reject, timer, fp}
const memCache = new Map(); // key -> Uint8Array (insertion order = LRU)
const inflight = new Map(); // key -> Promise<Uint8Array>
let memBytes = 0;
let reqSeq = 0;
let manifest = null;
let manifestPromise = null;
let channel = null;
let inPage = null; // { converter, initPromise, chain } when crossOriginIsolated
let staleTimer = null;

function cfgEnabled() {
    try { return window.AppConfig?.get('office-viewer-enabled', 'false') === 'true'; } catch (_) { return false; }
}

function isOfficePath(fp) {
    return typeof fp === 'string' && OFFICE_EXT_RE.test(fp);
}

function manifestVersion() {
    return manifest?.packs?.libreoffice?.current || null;
}

function engineState() {
    if (inPage) {
        return inPage.converter ? 'ready' : (inPage.error ? 'error' : (inPage.initPromise ? 'loading' : 'offline'));
    }
    if (engine.state !== 'offline' && Date.now() - engine.lastSeen > ENGINE_STALE_MS) return 'offline';
    return engine.state;
}

function getStatus() {
    const st = engineState();
    return {
        enabled: cfgEnabled(),
        installed: !!manifestVersion(),
        manifestLoaded: !!manifest,
        version: engine.version || manifestVersion(),
        engine: st,
        percent: st === 'ready' ? 100 : (engine.percent || 0),
        message: st === 'offline' ? '' : (engine.message || ''),
        transport: inPage ? 'in-page' : 'tab',
        queue: engine.queue || 0,
    };
}

function emitStatus() {
    try {
        window.dispatchEvent(new CustomEvent('office-engine-status', { detail: getStatus() }));
    } catch (_) { /* ignore */ }
}

function onStatus(cb) {
    const h = (ev) => { try { cb(ev.detail); } catch (e) { console.warn('[officeHost] status listener failed', e); } };
    window.addEventListener('office-engine-status', h);
    return () => window.removeEventListener('office-engine-status', h);
}

async function refreshManifest() {
    if (manifestPromise) return manifestPromise;
    manifestPromise = (async () => {
        try {
            const res = await fetch('/api/assets', { cache: 'no-cache' });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            manifest = await res.json();
        } catch (e) {
            // Not served by server.py (e.g. a static host): feature stays "not installed".
            manifest = { schema: 1, packs: {}, baseUrl: '/assets/', error: e?.message || String(e) };
        } finally {
            manifestPromise = null;
        }
        emitStatus();
        return manifest;
    })();
    return manifestPromise;
}

// ---------------------------------------------------------------------------
// Engine tab transport (BroadcastChannel)
// ---------------------------------------------------------------------------

function ensureChannel() {
    if (channel || typeof BroadcastChannel === 'undefined') return channel;
    channel = new BroadcastChannel(CHANNEL);
    channel.onmessage = (ev) => {
        const msg = ev.data;
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'status') {
            engine.state = msg.state || 'offline';
            engine.percent = Number(msg.percent) || 0;
            engine.message = msg.message || '';
            engine.version = msg.version || engine.version;
            engine.engineId = msg.engineId || null;
            engine.isolated = !!msg.isolated;
            engine.queue = Number(msg.queue) || 0;
            engine.lastSeen = msg.state === 'offline' ? 0 : Date.now();
            if (msg.state === 'offline') {
                // Fail outstanding requests quickly rather than waiting for the timeout.
                for (const [reqId, p] of pending) {
                    clearTimeout(p.timer);
                    pending.delete(reqId);
                    p.reject(new Error(`ERROR: Office conversion of ${p.fp} failed: the Office engine tab was closed.`));
                }
            }
            emitStatus();
        } else if (msg.type === 'result' && msg.clientId === clientId) {
            const p = pending.get(msg.reqId);
            if (!p) return;
            clearTimeout(p.timer);
            pending.delete(msg.reqId);
            if (msg.ok && msg.data) {
                p.resolve(new Uint8Array(msg.data));
            } else {
                p.reject(new Error(`ERROR: Office conversion of ${p.fp} failed: ${msg.error || 'unknown error'}`));
            }
        }
    };
    channel.postMessage({ type: 'hello', clientId });
    return channel;
}

function convertViaTab(fp, bytes) {
    if (engineState() !== 'ready') {
        const st = engineState();
        const detail = st === 'loading' ? ` (it is still loading: ${engine.message || ''} ${Math.round(engine.percent || 0)}%)` :
            st === 'error' ? ` (engine error: ${engine.message || 'unknown'})` : '';
        return Promise.reject(new Error(`ERROR: The Office engine is not running${detail}. Open Settings > Workspace > Office Documents and click "Start engine" (a helper tab that must stay open), then retry.`));
    }
    const ch = ensureChannel();
    if (!ch) return Promise.reject(new Error('ERROR: BroadcastChannel is not supported in this browser; Office viewing is unavailable.'));
    const reqId = `${clientId}:${++reqSeq}`;
    const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            pending.delete(reqId);
            reject(new Error(`ERROR: Office conversion of ${fp} failed: timed out after ${Math.round(CONVERT_TIMEOUT_MS / 1000)} s.`));
        }, CONVERT_TIMEOUT_MS);
        pending.set(reqId, { resolve, reject, timer, fp });
        ch.postMessage({ type: 'convert', clientId, reqId, filename: fp.split('/').pop(), bytes: buf, outputFormat: 'pdf' });
    });
}

// ---------------------------------------------------------------------------
// In-page transport (only when this document is cross-origin isolated)
// ---------------------------------------------------------------------------

function inPageEnsure() {
    if (inPage.converter) return Promise.resolve(inPage.converter);
    if (inPage.initPromise) return inPage.initPromise;
    inPage.error = null;
    inPage.initPromise = (async () => {
        try {
            const m = manifest || await refreshManifest();
            const pack = m?.packs?.libreoffice;
            const info = pack?.current ? pack.versions?.[pack.current] : null;
            if (!info) throw new Error(`Office engine assets are not installed. Run: ${INSTALL_HINT}`);
            const base = (m.baseUrl || '/assets/') + info.dir;
            let wasmBase = base + (info.entry.wasmBase || 'wasm/');
            if (!wasmBase.endsWith('/')) wasmBase += '/';
            engine.state = 'loading'; engine.message = 'Loading converter module…'; emitStatus();
            const mod = await import(/* webpackIgnore: true */ base + info.entry.browserModule);
            const conv = new mod.WorkerBrowserConverter({
                ...mod.createWasmPaths(wasmBase),
                browserWorkerJs: base + info.entry.worker,
                onProgress: (p) => { engine.percent = Number(p?.percent) || 0; engine.message = p?.message || ''; emitStatus(); },
            });
            await conv.initialize();
            inPage.converter = conv;
            engine.version = pack.current;
            engine.state = 'ready'; engine.message = 'Ready'; emitStatus();
            return conv;
        } catch (e) {
            inPage.error = e?.message || String(e);
            engine.state = 'error'; engine.message = inPage.error;
            inPage.initPromise = null;
            emitStatus();
            throw e;
        }
    })();
    return inPage.initPromise;
}

function convertInPage(fp, bytes) {
    const run = inPage.chain.then(async () => {
        const conv = await inPageEnsure();
        let timer;
        const timeout = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`timed out after ${CONVERT_TIMEOUT_MS / 1000} s`)), CONVERT_TIMEOUT_MS); });
        try {
            const res = await Promise.race([conv.convert(bytes, { outputFormat: 'pdf' }, fp.split('/').pop()), timeout]);
            return res.data instanceof Uint8Array ? res.data.slice() : new Uint8Array(res.data);
        } finally { clearTimeout(timer); }
    });
    inPage.chain = run.catch(() => {});
    return run.catch((e) => {
        const msg = e?.message || String(e);
        throw new Error(msg.startsWith('ERROR:') ? msg : `ERROR: Office conversion of ${fp} failed: ${msg}`);
    });
}

async function convertToPdf(fp, bytes) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    return inPage ? convertInPage(fp, u8) : convertViaTab(fp, u8);
}

// ---------------------------------------------------------------------------
// Caches
// ---------------------------------------------------------------------------

function memGet(key) {
    const v = memCache.get(key);
    if (!v) return null;
    memCache.delete(key);
    memCache.set(key, v); // refresh LRU position
    return v;
}

function memPut(key, u8) {
    if (memCache.has(key)) { memBytes -= memCache.get(key).byteLength; memCache.delete(key); }
    memCache.set(key, u8);
    memBytes += u8.byteLength;
    while ((memCache.size > MEM_CACHE_MAX_DOCS || memBytes > MEM_CACHE_MAX_BYTES) && memCache.size > 1) {
        const [k, v] = memCache.entries().next().value;
        memCache.delete(k);
        memBytes -= v.byteLength;
    }
}

function cacheRequest(key) {
    return new Request(location.origin + CACHE_URL_PREFIX + encodeURIComponent(key));
}

async function persistentGet(key) {
    if (!('caches' in window)) return null;
    try {
        const cache = await caches.open(CACHE_NAME);
        const res = await cache.match(cacheRequest(key));
        if (!res) return null;
        const u8 = new Uint8Array(await res.arrayBuffer());
        memPut(key, u8);
        return u8;
    } catch (_) {
        return null;
    }
}

async function persistentPut(key, u8) {
    if (!('caches' in window)) return;
    try {
        const cache = await caches.open(CACHE_NAME);
        await cache.put(cacheRequest(key), new Response(new Blob([u8], { type: 'application/pdf' }), {
            headers: { 'Content-Type': 'application/pdf', 'X-Office-Cached-At': new Date().toISOString() }
        }));
    } catch (e) {
        console.warn('[officeHost] could not persist converted PDF (quota?)', e);
    }
}

async function convertAndStore(fp, rawBytes, key) {
    let p = inflight.get(key);
    if (!p) {
        p = (async () => {
            const pdf = await convertToPdf(fp, rawBytes);
            if (!pdf || pdf.byteLength < 5) throw new Error(`ERROR: Office conversion of ${fp} returned an empty result.`);
            memPut(key, pdf);
            persistentPut(key, pdf);
            return pdf;
        })().finally(() => inflight.delete(key));
        inflight.set(key, p);
    }
    return p;
}

async function clearCache() {
    memCache.clear();
    memBytes = 0;
    if ('caches' in window) {
        try { await caches.delete(CACHE_NAME); } catch (_) { /* ignore */ }
    }
    try { window.pdfHost?.clearCache?.(); } catch (_) { /* ignore */ }
}

// ---------------------------------------------------------------------------
// Engine control
// ---------------------------------------------------------------------------

function startEngine() {
    if (inPage) {
        inPageEnsure().catch(() => {});
        return true;
    }
    ensureChannel();
    let w = null;
    try { w = window.open(ENGINE_URL, ENGINE_WINDOW_NAME); } catch (_) { w = null; }
    // With COOP same-origin on the engine page the returned handle may be null even
    // on success, so only toast when the engine does not show up shortly.
    setTimeout(() => {
        if (engineState() === 'offline') {
            const url = location.origin + ENGINE_URL;
            window.showToast?.(`If no engine tab opened (popup blocked?), open ${url} manually and keep it open.`, 'info', 10000);
        }
    }, 2500);
    emitStatus();
    return !!w;
}

function waitForReady(timeoutMs = 120000) {
    return new Promise((resolve, reject) => {
        if (engineState() === 'ready') { resolve(getStatus()); return; }
        let off = null;
        const timer = setTimeout(() => { off?.(); reject(new Error('ERROR: Timed out waiting for the Office engine to become ready.')); }, timeoutMs);
        off = onStatus((s) => {
            if (s.engine === 'ready') { clearTimeout(timer); off(); resolve(s); }
        });
    });
}

// ---------------------------------------------------------------------------
// pdfHost provider
// ---------------------------------------------------------------------------

async function resolveOfficeSource(fp, password, resolveRaw) {
    const raw = await resolveRaw(fp, undefined);
    if (raw.error) return raw;
    if (!manifest) await refreshManifest();
    const ver = engine.version || manifestVersion() || 'unknown';
    const key = `office|${ver}|${raw.key}`;
    return {
        key,
        size: raw.size,
        readBytes: async () => memGet(key) || await persistentGet(key) || await convertAndStore(fp, await raw.readBytes(), key),
    };
}

function registerProvider() {
    if (!window.pdfHost || typeof window.pdfHost.registerSourceProvider !== 'function') return false;
    window.pdfHost.registerSourceProvider({
        id: 'office',
        match: (fp) => cfgEnabled() && isOfficePath(fp),
        resolve: resolveOfficeSource,
    });
    return true;
}

function init() {
    if (window.crossOriginIsolated) {
        inPage = { converter: null, initPromise: null, chain: Promise.resolve(), error: null };
    } else {
        ensureChannel();
    }
    if (!registerProvider()) {
        // pdf_host.js is loaded before us, but be defensive about ordering.
        let tries = 0;
        const iv = setInterval(() => { if (registerProvider() || ++tries > 50) clearInterval(iv); }, 100);
    }
    refreshManifest();
    // Periodically re-evaluate staleness so listeners see the engine go offline.
    let lastState = engineState();
    staleTimer = setInterval(() => {
        const s = engineState();
        if (s !== lastState) { lastState = s; emitStatus(); }
    }, 3000);
}

const officeHost = {
    isEnabled: cfgEnabled,
    isOfficePath,
    getStatus,
    refreshManifest,
    startEngine,
    waitForReady,
    convertToPdf,
    clearCache,
    onStatus,
    ENGINE_URL,
    INSTALL_HINT,
};

window.officeHost = officeHost;
init();

export { officeHost };
