// office_host.js: optional Office document (docx/xlsx/pptx/odt/...) viewing.
//
// Office files are converted to PDF on the machine running server.py, with
// LibreOffice (`soffice --headless`), via POST /api/convert/office. The PDF then
// flows through the normal PDF pipeline (pdf_viewer, view_pdf API, grep) via a
// pdfHost source provider.
//
// Converted PDFs are cached in memory (LRU) and in Cache Storage, so previously
// converted documents still open and search without contacting the server.

const OFFICE_EXT_RE = window.OFFICE_FILE_EXT_RE || /\.(docx?|xlsx?|pptx?|odt|ods|odp)$/i;
const CACHE_NAME = 'workbench-office-pdf-v1';
const CACHE_URL_PREFIX = '/__office_pdf_cache/';
const MEM_CACHE_MAX_DOCS = 6;
const MEM_CACHE_MAX_BYTES = 128 * 1024 * 1024;
const STATUS_URL = '/api/convert/office/status';
const CONVERT_URL = '/api/convert/office';
// Prefix shared with grep.js and view_office.js to recognise "no converter" failures.
const UNAVAILABLE_PREFIX = 'ERROR: Office conversion unavailable';
const UNAVAILABLE_MSG = `${UNAVAILABLE_PREFIX}: LibreOffice is not available on the server. Install LibreOffice, or start server.py with --soffice-path.`;

const memCache = new Map(); // key -> Uint8Array (insertion order = LRU)
const inflight = new Map(); // key -> Promise<Uint8Array>
let memBytes = 0;
let server = null;          // last /api/convert/office/status payload, or { available:false, error }
let statusPromise = null;
let converting = { count: 0, name: '', startedAt: 0 };
let progressTimer = null;
let staleTimer = null;

function cfgEnabled() {
    try { return window.AppConfig?.get('office-viewer-enabled', 'false') === 'true'; } catch (_) { return false; }
}

function isOfficePath(fp) {
    return typeof fp === 'string' && OFFICE_EXT_RE.test(fp);
}

function isAvailable() {
    return !!server?.available;
}

function getStatus() {
    const available = isAvailable();
    let engine = 'offline';
    if (server) engine = available ? 'ready' : 'unavailable';
    let message = '';
    if (converting.count > 0) {
        const secs = Math.round((Date.now() - converting.startedAt) / 1000);
        message = `Converting ${converting.name}… ${secs}s`;
    } else if (server && !available) {
        message = server.error || 'LibreOffice not found on the server';
    }
    return {
        enabled: cfgEnabled(),
        installed: available,
        manifestLoaded: !!server,
        available,
        version: server?.version || null,
        path: server?.path || null,
        maxBytes: server?.maxBytes || null,
        timeoutSec: server?.timeoutSec || null,
        transport: available ? 'server' : 'none',
        engine,
        converting: converting.count,
        message,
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

async function refreshStatus() {
    if (statusPromise) return statusPromise;
    statusPromise = (async () => {
        try {
            const res = await fetch(STATUS_URL, { cache: 'no-cache' });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            server = await res.json();
        } catch (e) {
            // Not served by server.py (e.g. a static host): conversion is unavailable.
            server = { available: false, error: `server conversion status unavailable (${e?.message || e})` };
        } finally {
            statusPromise = null;
        }
        emitStatus();
        return server;
    })();
    return statusPromise;
}

// ---------------------------------------------------------------------------
// Server transport: POST /api/convert/office (LibreOffice on server.py)
// ---------------------------------------------------------------------------

function beginConverting(name) {
    if (converting.count === 0) {
        converting = { count: 0, name, startedAt: Date.now() };
        progressTimer = setInterval(emitStatus, 1000);
    }
    converting.count += 1;
    converting.name = name;
    emitStatus();
}

function endConverting() {
    converting.count = Math.max(0, converting.count - 1);
    if (converting.count === 0) {
        clearInterval(progressTimer);
        progressTimer = null;
    }
    emitStatus();
}

async function convertOnServer(fp, bytes) {
    const name = fp.split('/').pop();
    if (!isAvailable()) {
        // Re-check once in case LibreOffice was installed since the page loaded.
        await refreshStatus();
        if (!isAvailable()) throw new Error(UNAVAILABLE_MSG);
    }
    beginConverting(name);
    try {
        const res = await fetch(`${CONVERT_URL}?filename=${encodeURIComponent(name)}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/octet-stream' },
            body: bytes,
        });
        if (!res.ok) {
            let message = `HTTP ${res.status}`;
            let code = '';
            try {
                const body = await res.json();
                message = body?.error || message;
                code = body?.code || '';
            } catch (_) { /* not JSON */ }
            if (code === 'unavailable') {
                await refreshStatus();
                throw new Error(UNAVAILABLE_MSG);
            }
            throw new Error(`ERROR: Office conversion of ${fp} failed: ${message}`);
        }
        return new Uint8Array(await res.arrayBuffer());
    } catch (e) {
        const msg = e?.message || String(e);
        if (msg.startsWith('ERROR:')) throw e;
        throw new Error(`ERROR: Office conversion of ${fp} failed: ${msg}`);
    } finally {
        endConverting();
    }
}

async function convertToPdf(fp, bytes) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    return convertOnServer(fp, u8);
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
// pdfHost provider
// ---------------------------------------------------------------------------

async function resolveOfficeSource(fp, password, resolveRaw) {
    const raw = await resolveRaw(fp, undefined);
    if (raw.error) return raw;
    if (!server) await refreshStatus();
    // Keyed by converter version, so upgrading LibreOffice reconverts.
    const ver = server?.version || 'unknown';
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
    if (!registerProvider()) {
        // pdf_host.js is loaded before us, but be defensive about ordering.
        let tries = 0;
        const iv = setInterval(() => { if (registerProvider() || ++tries > 50) clearInterval(iv); }, 100);
    }
    refreshStatus();
    // Re-emit periodically so listeners see state changes (e.g. server restarted).
    staleTimer = setInterval(emitStatus, 30000);
}

const officeHost = {
    isEnabled: cfgEnabled,
    isOfficePath,
    getStatus,
    refreshStatus,
    convertToPdf,
    clearCache,
    onStatus,
    UNAVAILABLE_PREFIX,
};

window.officeHost = officeHost;
init();

export { officeHost };
