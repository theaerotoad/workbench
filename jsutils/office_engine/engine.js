// Workbench Office Engine (runs in a cross-origin-isolated top-level tab).
// Converts Office documents to PDF via @matbee/libreoffice-converter and
// serves requests from the main workbench app over a BroadcastChannel.
// Protocol: see README.md in this folder. This page must NOT load app code.

const CHANNEL = 'workbench-office-engine-v1';
const LOCK_NAME = 'workbench-office-engine';
const HEARTBEAT_MS = 5000;

const engineId = (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2));
const $ = (id) => document.getElementById(id);
const els = {
    status: $('status'), bar: $('bar'), progressText: $('progress-text'), queue: $('queue'),
    done: $('done'), version: $('version'), isolated: $('isolated'), log: $('log'), retry: $('retry'),
};

let state = 'loading';
let percent = 0;
let message = 'Starting…';
let version = null;
let converter = null;
let initPromise = null;
let chain = Promise.resolve();
let queued = 0;
let converted = 0;
let channel = null;
let heartbeat = null;

function log(text, kind = '') {
    const line = document.createElement('div');
    if (kind) line.className = kind;
    line.textContent = `[${new Date().toLocaleTimeString()}] ${text}`;
    els.log.appendChild(line);
    while (els.log.childNodes.length > 500) els.log.removeChild(els.log.firstChild);
    els.log.scrollTop = els.log.scrollHeight;
    if (kind === 'error') console.error('[office-engine]', text); else console.log('[office-engine]', text);
}

function fmtBytes(n) {
    if (!Number.isFinite(n)) return '?';
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function statusMsg() {
    return { type: 'status', engineId, state, percent, message, version, isolated: !!window.crossOriginIsolated, queue: queued };
}

function broadcastStatus() {
    try { channel?.postMessage(statusMsg()); } catch (_) { /* channel closed */ }
}

function setState(next, pct, msg) {
    state = next;
    if (typeof pct === 'number' && Number.isFinite(pct)) percent = Math.max(0, Math.min(100, pct));
    if (typeof msg === 'string') message = msg;
    els.status.className = `pill ${state}`;
    els.status.textContent = state === 'ready' ? 'ready' : state === 'error' ? 'error' : state === 'offline' ? 'offline' : `loading ${Math.round(percent)}%`;
    els.bar.style.width = `${state === 'ready' ? 100 : percent}%`;
    els.progressText.textContent = message || '—';
    els.queue.textContent = String(queued);
    els.done.textContent = String(converted);
    els.retry.hidden = state !== 'error' || !!converter;
    document.title = `${state === 'ready' ? '● ' : ''}Workbench Office Engine`;
    broadcastStatus();
}

async function loadManifest() {
    const res = await fetch('/api/assets', { cache: 'no-cache' });
    if (!res.ok) throw new Error(`GET /api/assets failed: HTTP ${res.status}`);
    const manifest = await res.json();
    const pack = manifest?.packs?.libreoffice;
    const cur = pack?.current;
    const info = cur ? pack?.versions?.[cur] : null;
    if (!info || !info.entry) {
        const err = new Error('LibreOffice assets are not installed. Run: python3 scripts/fetch_assets.py fetch libreoffice (then restart server.py)');
        err.notInstalled = true;
        throw err;
    }
    const baseUrl = manifest.baseUrl || '/assets/';
    const base = baseUrl + info.dir;
    let wasmBase = base + (info.entry.wasmBase || 'wasm/');
    if (!wasmBase.endsWith('/')) wasmBase += '/';
    return {
        version: cur,
        moduleUrl: base + info.entry.browserModule,
        workerUrl: base + info.entry.worker,
        wasmBase,
    };
}

function ensureEngine() {
    if (converter) return Promise.resolve(converter);
    if (initPromise) return initPromise;
    initPromise = (async () => {
        try {
            setState('loading', 1, 'Reading asset manifest…');
            const m = await loadManifest();
            version = m.version;
            els.version.textContent = `LibreOffice converter v${version}`;
            setState('loading', 2, 'Loading converter module…');
            log(`Importing ${m.moduleUrl}`);
            const mod = await import(m.moduleUrl);
            const { WorkerBrowserConverter, createWasmPaths } = mod;
            if (!WorkerBrowserConverter || !createWasmPaths) {
                throw new Error('Module did not export WorkerBrowserConverter and createWasmPaths.');
            }
            const instance = new WorkerBrowserConverter({
                ...createWasmPaths(m.wasmBase),
                browserWorkerJs: m.workerUrl,
                onProgress: (info) => {
                    const pct = Number(info?.percent ?? percent) || 0;
                    setState('loading', pct, info?.message || 'Loading LibreOffice WASM…');
                },
            });
            const t0 = performance.now();
            log(`Initializing LibreOffice WASM worker (${m.workerUrl})…`);
            await instance.initialize();
            converter = instance;
            const secs = ((performance.now() - t0) / 1000).toFixed(1);
            log(`LibreOffice WASM initialized in ${secs}s.`, 'success');
            setState('ready', 100, 'Ready');
            return converter;
        } catch (err) {
            converter = null;
            initPromise = null;
            const msg = err?.message || String(err);
            log(`Initialization failed: ${msg}`, 'error');
            setState('error', 0, msg);
            throw err;
        }
    })();
    return initPromise;
}

function enqueueConvert(msg) {
    queued++;
    els.queue.textContent = String(queued);
    broadcastStatus();
    chain = chain.then(async () => {
        const reply = { type: 'result', engineId, clientId: msg.clientId, reqId: msg.reqId };
        const name = String(msg.filename || 'document');
        const t0 = performance.now();
        try {
            if (!(msg.bytes instanceof ArrayBuffer)) throw new Error('convert request is missing bytes (ArrayBuffer)');
            const engine = await ensureEngine();
            log(`Converting "${name}" (${fmtBytes(msg.bytes.byteLength)}) to PDF…`);
            const result = await engine.convert(new Uint8Array(msg.bytes), { outputFormat: msg.outputFormat || 'pdf' }, name);
            const out = result?.data;
            if (!out || !out.byteLength) throw new Error('converter returned no data');
            const u8 = out instanceof Uint8Array ? out : new Uint8Array(out);
            const data = (u8.byteOffset === 0 && u8.byteLength === u8.buffer.byteLength && !(typeof SharedArrayBuffer !== 'undefined' && u8.buffer instanceof SharedArrayBuffer))
                ? u8.buffer
                : u8.slice().buffer; // copy out of a view / SharedArrayBuffer
            const ms = Math.round(performance.now() - t0);
            converted++;
            log(`Converted "${name}" → ${fmtBytes(data.byteLength)} PDF in ${ms} ms.`, 'success');
            Object.assign(reply, { ok: true, data, mimeType: result.mimeType || 'application/pdf', ms });
        } catch (err) {
            const error = err?.message || String(err);
            log(`Failed to convert "${name}": ${error}`, 'error');
            Object.assign(reply, { ok: false, error, ms: Math.round(performance.now() - t0) });
        } finally {
            queued = Math.max(0, queued - 1);
        }
        try { channel.postMessage(reply); } catch (e) { log(`Could not post result: ${e?.message || e}`, 'error'); }
        setState(state, percent, state === 'ready' ? 'Ready' : message);
    });
}

function onMessage(ev) {
    const msg = ev.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'hello') {
        broadcastStatus();
    } else if (msg.type === 'convert') {
        enqueueConvert(msg);
    }
}

async function start() {
    els.isolated.textContent = window.crossOriginIsolated ? 'cross-origin isolated ✓' : 'NOT cross-origin isolated';
    if (!window.crossOriginIsolated) {
        const msg = 'This page is not cross-origin isolated (SharedArrayBuffer unavailable). Serve workbench with the updated server.py, which sends COOP/COEP for /jsutils/office_engine/ and /assets/.';
        log(msg, 'error');
        els.status.className = 'pill error';
        els.status.textContent = 'error';
        els.progressText.textContent = msg;
        // Still tell clients why nothing works.
        channel = new BroadcastChannel(CHANNEL);
        state = 'error'; message = msg;
        broadcastStatus();
        channel.onmessage = (ev) => {
            const m = ev.data;
            if (m?.type === 'hello') broadcastStatus();
            if (m?.type === 'convert') channel.postMessage({ type: 'result', engineId, clientId: m.clientId, reqId: m.reqId, ok: false, error: msg });
        };
        return;
    }

    const run = async () => {
        channel = new BroadcastChannel(CHANNEL);
        channel.onmessage = onMessage;
        heartbeat = setInterval(broadcastStatus, HEARTBEAT_MS);
        window.addEventListener('pagehide', () => {
            try { channel.postMessage({ type: 'status', engineId, state: 'offline', percent: 0, message: 'Engine tab closed', version, isolated: true }); } catch (_) {}
        });
        els.retry.addEventListener('click', () => { ensureEngine().catch(() => {}); });
        log('Engine tab started; loading LibreOffice…');
        ensureEngine().catch(() => {});
        await new Promise(() => {}); // hold the lock for the tab's lifetime
    };

    if (navigator.locks?.request) {
        await navigator.locks.request(LOCK_NAME, { ifAvailable: true }, async (lock) => {
            if (!lock) {
                const msg = 'Another Office engine tab is already running. You can close this tab.';
                log(msg, 'warn');
                els.status.className = 'pill offline';
                els.status.textContent = 'duplicate';
                els.progressText.textContent = msg;
                return;
            }
            await run();
        });
    } else {
        log('Web Locks API unavailable; single-instance guard disabled.', 'warn');
        await run();
    }
}

start().catch((e) => log(`Fatal: ${e?.message || e}`, 'error'));
