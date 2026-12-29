const TOOL_WORKER_SOURCE = `
"use strict";

let __reqId = 0;
const __pending = new Map();
function callApi(runId, method, args) {
    const id = ++__reqId;
    return new Promise((resolve, reject) => {
        __pending.set(id, { resolve, reject });
        self.postMessage({ type: 'api', id, runId, method, args });
    });
}
self.addEventListener('message', (e) => {
    const msg = e.data;
    if (msg.type === 'api-result') {
        const p = __pending.get(msg.id);
        if (!p) return;
        __pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error));
        else p.resolve(msg.value);
    } else if (msg.type === 'run') {
        runTool(msg.runId, msg.toolMeta, msg.args);
    }
});

// Keep in sync with js/modules/chat_render.js (cleanupText)
function cleanupText(text, opts = {}) {
    if (text === undefined) return '';
    let s = String(text);

    const sampleLen = Math.min(s.length, 4096);
    const sample = s.slice(0, sampleLen);
    const nullCount = (sample.match(/\\u0000/g) || []).length;
    const nonPrintableCount = (sample.match(/[^\\x09\\x0A\\x0D\\x20-\\x7E\\u00A0-\\uFFFF]/g) || []).length;
    const replacementCount = (sample.match(/\\uFFFD/g) || []).length;
    const looksBinary = sampleLen > 0 && (
        nullCount > 0 ||
        (nonPrintableCount / sampleLen) > 0.05 ||
        (replacementCount / sampleLen) > 0.02
    );
    if (looksBinary) {
        return '[binary content omitted: this file does not appear to be text]';
    }

    const MAX_LINE_CHARS = 2000;
    const MAX_TOTAL_CHARS = 100000;
    s = s.split('\\n').map(line => {
        if (line.length > MAX_LINE_CHARS) {
            return line.slice(0, MAX_LINE_CHARS) + \` […line truncated, \${line.length - MAX_LINE_CHARS} more chars]\`;
        }
        return line;
    }).join('\\n');
    if (s.length > MAX_TOTAL_CHARS) {
        s = s.slice(0, MAX_TOTAL_CHARS) + \`\\n\\n[…output truncated: \${s.length - MAX_TOTAL_CHARS} more characters omitted]\`;
    }

    if (!(opts && opts.preserveTrailingWhitespace)) s = s.replace(/[ \\t]+$/gm, '');
    return s.replace(/^\\n+|\\n+$/g, '');
}

async function runTool(runId, toolMeta, args) {
    // Per-run: the worker is shared by parallel tool calls, so this must not be module-level.
    let lastDisplayHtml = null;
    const api = {
        mode: toolMeta.mode,
        planFile: toolMeta.planFile,
        wsKey: toolMeta.wsKey || '',
        hasVision: !!toolMeta.hasVision,
        readFile: (fp) => callApi(runId, 'readFile', [fp]),
        readFileBytes: (fp) => callApi(runId, 'readFileBytes', [fp]),
        // Reads an image (path-safety checked) and returns it cropped/scaled: { dataUrl, width, height, sourceWidth, sourceHeight, crop } or { error }.
        readImage: (fp, crop, opts) => callApi(runId, 'readImage', [fp, crop || {}, opts || {}]),
        contactSheet: (paths, opts) => callApi(runId, 'contactSheet', [paths || [], opts || {}]),
        pdfInfo: (fp, opts) => callApi(runId, 'pdfInfo', [fp, opts || {}]),
        pdfText: (fp, opts) => callApi(runId, 'pdfText', [fp, opts || {}]),
        pdfRenderPage: (fp, pageNum, opts) => callApi(runId, 'pdfRenderPage', [fp, pageNum, opts || {}]),
        pdfContactSheet: (fp, pages, opts) => callApi(runId, 'pdfContactSheet', [fp, pages || [], opts || {}]),
        officeStatus: () => callApi(runId, 'officeStatus', []),
        writeFile: (fp, content) => callApi(runId, 'writeFile', [fp, content]),
        mkdir: (fp) => callApi(runId, 'mkdir', [fp]),
        renameFile: (oldPath, newPath) => callApi(runId, 'renameFile', [oldPath, newPath]),
        deleteFile: (fp, opts) => callApi(runId, 'deleteFile', [fp, opts || {}]),
        listFiles: () => callApi(runId, 'listFiles', []),
        fileExists: (fp) => callApi(runId, 'fileExists', [fp]),
        statFile: (fp) => callApi(runId, 'statFile', [fp]),
        getSessionChanges: (path, opts) => callApi(runId, 'getSessionChanges', [path, opts || {}]),
        isBinary: (fp) => callApi(runId, 'isBinary', [fp]),
        isSensitiveFile: (fp) => callApi(runId, 'isSensitiveFile', [fp]),
        cleanupText: (text, opts) => cleanupText(text, opts),
        getSetting: (key) => callApi(runId, 'getSetting', [key]),
        getToolSetting: (tool, key) => callApi(runId, 'getToolSetting', [tool, key]),
        validateDisplayHtml: (html, opts) => callApi(runId, 'validateDisplayHtml', [html, opts || {}]),
        showUI: (html, opts) => {
            if ((!toolMeta.headless || toolMeta.captureDisplayHtml) && !(opts && opts.live)) {
                lastDisplayHtml = String(html); // live frames are transient; last display call wins
            }
            return callApi(runId, 'showUI', [String(html), opts || {}]);
        },
        // Live-updates the tool box header while the tool is still running.
        // Pass null/empty to clear back to the host's default. Never sent to the model.
        setHeaderMsg: (msg) => callApi(runId, 'setHeaderMsg', [msg == null ? '' : String(msg)]),
        // POST via the main page (the sandboxed tool frame has an opaque origin and cannot reach
        // loopback/LAN). Returns { ok, status, text } or { error }.
        httpPost: (url, opts) => callApi(runId, 'httpPost', [String(url), opts || {}]),
        // Lists models as [{ id: <uuid>, provider, name, type, displayName, contextWindow, vision }]. No URL, key or connection details.
        listModels: () => callApi(runId, 'listModels', []),
        // Resolve the current default model for a role (UUID) or null; tools must not see URL/key.
        getDefaultModel: (role) => callApi(runId, 'getDefaultModel', [String(role || '')]),
        // Resolve a model's resolved (inherited) params by UUID, host-side; null when unknown.
        getModelParams: (id) => callApi(runId, 'getModelParams', [String(id || '')]),
        // Ion makes the request: it resolves the UUID to the model's URL/key, adds auth and the model
        // name, and returns { ok, status, text } or { error }. opts: { path, body, timeoutMs }.
        callModel: (id, opts) => callApi(runId, 'callModel', [String(id || ''), opts || {}]),
        // Restricted host bridge for local Git storage (enforced host-side to bash_run / bash_git).
        gitStore: (op, params) => callApi(runId, 'gitStore', [op, params || {}])
    };
    try {
        console.log("--- DEBUG: TOOL CODE ABOUT TO COMPILE ---");
        console.log(toolMeta.code);
        console.log("-----------------------------------------");
        // The tool body is re-evaluated inside a NEW Function on every call (never cached), so any
        // file-level const declared by a tool — e.g. the _strippedPaths ledger behind its
        // "[note: corrected …]" line — is fresh per run and safe under parallel calls. If this ever
        // becomes a cached precompiled module, that per-call state would leak between runs.
        // WARNING: this entire body is the TOOL_WORKER_SOURCE template literal. Comments inside it
        // must never contain a backtick or a dollar-brace: the backtick ends the literal and the
        // dollar-brace opens an interpolation, so a "comment" can break the file, not just itself.
        const factory = new Function('args', 'api',
            toolMeta.code + '\\nreturn (typeof handler === "function") ? handler(args, api) : (() => { throw new Error("Tool file does not define an async function handler(args, api)."); })();'
        );
        const raw = await factory(args, api);

        let output, displayHtml = null, summary = null, image = null, images = null;
        if (raw && typeof raw === 'object' && !Array.isArray(raw) && 'output' in raw) {
            output = raw.output === undefined ? '(no output)' : String(raw.output);
            // raw.displayHtml is deprecated (kept so existing tools keep working); prefer api.showUI().
            displayHtml = (typeof raw.displayHtml === 'string' && raw.displayHtml) ? raw.displayHtml : lastDisplayHtml;
            if (typeof raw.summary === 'string' && raw.summary.trim()) summary = raw.summary;
            // Optional images handed to a vision model alongside the text result (never shown as text).
            if (Array.isArray(raw.images)) {
                const cleaned = [];
                for (const it of raw.images) {
                    if (typeof it === 'string' && it.startsWith('data:image/')) {
                        cleaned.push({ url: it });
                    } else if (it && typeof it === 'object' && typeof it.url === 'string' && it.url.startsWith('data:image/')) {
                        const imgObj = { url: it.url };
                        if (typeof it.label === 'string' && it.label.trim()) imgObj.label = it.label.trim();
                        cleaned.push(imgObj);
                    }
                }
                if (cleaned.length) images = cleaned;
            }
            if (typeof raw.image === 'string' && raw.image.startsWith('data:image/')) image = raw.image;
        } else {
            output = raw === undefined ? '(no output)' : String(raw);
            displayHtml = lastDisplayHtml;
        }

        if (toolMeta.headless && !toolMeta.captureDisplayHtml) displayHtml = null;

        self.postMessage({ type: 'done', runId, output, displayHtml, summary, image, images });
    } catch (e) {
        self.postMessage({ type: 'done', runId, error: e.message || String(e) });
    }
}
`;

// Custom/MCP-tool safety net for bash-style paths. The built-in file tools correct a leading
// "/workspace/" themselves and print their own "[note: corrected …]" line, so for them
// entry._strippedPaths is normally empty and this adds nothing. It fires for tools that pass
// such a path straight to api.readFile()/api.writeFile() without normalizing it — which is what
// a hand-written or MCP tool does, since it cannot import the shared helper.
function maybeNoteStrippedPaths(entry, output, failed) {
    const stripped = entry && Array.isArray(entry._strippedPaths) ? entry._strippedPaths : [];
    if (!stripped.length || failed) return output;
    const text = output === undefined ? '(no output)' : String(output);
    if (text.includes('[note: corrected')) return output;   // the tool already said it
    const ex = stripped.slice(0, 3).map(s => `"${s.from}" -> "${s.to}"`).join(', ');
    const more = stripped.length > 3 ? ` (+${stripped.length - 3} more)` : '';
    const note = `[note: corrected ${stripped.length} bash-style path${stripped.length === 1 ? '' : 's'} in this call's arguments — these tools take workspace-relative paths like "src/app.js", not the "/workspace/..." paths bash and py_run print. Corrected: ${ex}${more}.]`;
    return (text === '(no output)') ? note : `${note}\n\n${text}`;
}

function _hasPendingRunsInPool(poolKey) {
    const key = poolKey || 'main';
    for (const entry of toolWorkerPending.values()) {
        if ((entry.poolKey || 'main') === key) return true;
    }
    return false;
}

function terminateWorkerPool(poolKey = 'main', opts = {}) {
    const key = poolKey || 'main';
    const pool = toolWorkerPools.get(key);
    if (pool) {
        toolWorkerPools.delete(key);
        if (pool.onMessage) {
            try { window.removeEventListener('message', pool.onMessage); } catch (_) {}
            pool.onMessage = null;
        }
        pool.outbox.length = 0;
        pool.ready = false;
        try {
            if (pool.iframe && pool.iframe.contentWindow) {
                pool.iframe.contentWindow.postMessage({ type: 'tool-kill' }, '*');
            }
        } catch (_) {}
        try {
            if (pool.iframe && pool.iframe.parentNode) pool.iframe.remove();
        } catch (_) {}
    }

    let removedAny = false;
    if (opts.failPending !== false) {
        const reason = opts.reason || 'Tool worker terminated';
        for (const [runId, entry] of [...toolWorkerPending]) {
            if ((entry.poolKey || 'main') !== key) continue;
            removedAny = true;
            toolWorkerPending.delete(runId);
            clearTimeout(entry.timeoutId);
            if (entry._cleanupAbort) entry._cleanupAbort();
            try { entry.abortCtrl && entry.abortCtrl.abort(); } catch (_) {}
            if (entry.box) entry.box.dataset.aborted = 'true';
            const err = new Error(reason);
            if (opts.aborted) err.aborted = true;
            entry.reject(err);
        }
    }

    if ((pool || removedAny) && typeof reapDeadPendingUI === 'function') {
        reapDeadPendingUI();
    }
}

function getToolWorker(poolKey = 'main') {
    const key = poolKey || 'main';
    const existing = toolWorkerPools.get(key);
    if (existing) return existing.proxy;

    // 1. Sandboxed iframe => opaque origin => origin-scoped storage is unreachable.
    const iframe = document.createElement('iframe');
    iframe.setAttribute('sandbox', 'allow-scripts'); // NOTE: no allow-same-origin
    iframe.style.cssText = 'position:fixed;left:-9999px;top:-9999px;width:1px;height:1px;';
    iframe.dataset.workerPool = key;
    iframe.srcdoc = `<!doctype html><meta charset="utf-8"><script>
        let worker = null;
        window.addEventListener('message', (e) => {
            const m = e.data || {};
            if (m.type === 'tool-init') {
                const blob = new Blob([m.source], { type: 'application/javascript' });
                worker = new Worker(URL.createObjectURL(blob));
                worker.onmessage = (ev) => parent.postMessage({ tool: 'msg',  data: ev.data }, '*');
                worker.onerror   = (ev) => parent.postMessage({ tool: 'err',  message: ev.message }, '*');
                parent.postMessage({ tool: 'ready' }, '*');
            } else if (m.type === 'tool-post' && worker) {
                worker.postMessage(m.data);
            } else if (m.type === 'tool-kill' && worker) {
                worker.terminate(); worker = null;
            }
        });
    <\/script>`;
    document.body.appendChild(iframe);

    const pool = {
        key,
        iframe,
        ready: false,
        outbox: [],
        onMessage: null,
        proxy: null
    };

    // 2. Route everything from this pool's iframe into the message handler.
    const onMessage = (e) => {
        if (e.source !== iframe.contentWindow || !e.data || !e.data.tool) return;
        if (toolWorkerPools.get(key) !== pool) return;
        if (e.data.tool === 'ready') {
            pool.ready = true;
            for (const d of pool.outbox) iframe.contentWindow.postMessage({ type: 'tool-post', data: d }, '*');
            pool.outbox.length = 0;
            return;
        }
        if (e.data.tool === 'err') {
            terminateWorkerPool(key, {
                reason: `Tool worker crashed: ${e.data.message || 'unknown error'}`
            });
            return;
        }
        if (e.data.tool === 'msg') handleToolWorkerMessage(e.data.data, key, pool);
    };
    pool.onMessage = onMessage;
    window.addEventListener('message', onMessage);

    // 3. Proxy that quacks like a Worker for this pool.
    pool.proxy = {
        poolKey: key,
        postMessage(data) {
            if (toolWorkerPools.get(key) !== pool) return;
            if (pool.ready && iframe.contentWindow)
                iframe.contentWindow.postMessage({ type: 'tool-post', data }, '*');
            else
                pool.outbox.push(data);
        },
        terminate() {
            if (toolWorkerPools.get(key) === pool) terminateWorkerPool(key);
        }
    };

    toolWorkerPools.set(key, pool);

    // 4. Boot once the iframe document is ready.
    iframe.addEventListener('load', () => {
        if (toolWorkerPools.get(key) !== pool || !iframe.contentWindow) return;
        iframe.contentWindow.postMessage({ type: 'tool-init', source: TOOL_WORKER_SOURCE }, '*');
    }, { once: true });

    return pool.proxy;
}

function handleToolWorkerMessage(msg, poolKey = 'main', sourcePool = null) {
    const key = poolKey || 'main';
    const replyToPool = (payload) => {
        const activePool = toolWorkerPools.get(key);
        if (!activePool) return;
        if (sourcePool && activePool !== sourcePool) return;
        activePool.proxy.postMessage(payload);
    };

    if (msg.type === 'api') {
        const entry = toolWorkerPending.get(msg.runId);
        const impl = TOOL_API_METHODS[msg.method];
        if (!impl || !entry) {
            replyToPool({ type: 'api-result', id: msg.id, error: `Unknown api method: ${msg.method}` });
            return;
        }
        (async () => {
            try {
                const value = await impl(entry.toolName, msg.args || [], entry.sessionId, entry);
                replyToPool({ type: 'api-result', id: msg.id, value });
            } catch (err) {
                replyToPool({ type: 'api-result', id: msg.id, error: err.message || String(err) });
            }
        })();
    } else if (msg.type === 'done') {
        const entry = toolWorkerPending.get(msg.runId);
        if (!entry) return;
        toolWorkerPending.delete(msg.runId);
        reapDeadPendingUI();
        clearTimeout(entry.timeoutId);
        if (entry._cleanupAbort) entry._cleanupAbort();
        if (msg.error) entry.reject(new Error(msg.error));
        else {
            const outputStr = msg.output === undefined ? '(no output)' : String(msg.output);
            const failed = outputStr.startsWith('ERROR:');
            const suppressDisplay = entry.headless && !entry.captureDisplayHtml;
            entry.resolve({
                output: maybeNoteStrippedPaths(entry, msg.output, failed),
                displayHtml: suppressDisplay ? null : (msg.displayHtml || entry.displayHtml || null),
                summary: msg.summary || (failed ? null : entry.headerMsg) || null,
                image: msg.image || null,
                images: Array.isArray(msg.images) && msg.images.length ? msg.images : null
            });
        }
    }
}

function runToolInWorker(toolName, toolMeta, args, sessionId, runningBox, opts = {}) {
    const poolKey = (opts && typeof opts.poolKey === 'string' && opts.poolKey) ? opts.poolKey : 'main';
    const headless = !!(opts && opts.headless);
    const captureDisplayHtml = !!(opts && opts.captureDisplayHtml);
    const onLiveHtml = (opts && typeof opts.onLiveHtml === 'function') ? opts.onLiveHtml : null;
    const externalSignal = (opts && opts.signal && typeof opts.signal.addEventListener === 'function')
        ? opts.signal
        : null;
    if (externalSignal && externalSignal.aborted) {
        return Promise.resolve({
            output: 'ERROR: Aborted by user',
            displayHtml: null,
            summary: null,
            image: null,
            images: null,
            aborted: true
        });
    }

    const worker = getToolWorker(poolKey);
    const runId = ++toolWorkerRunId;
    const defaultTimeoutMs = toolMeta.interactive
        ? Math.max(INTERACTIVE_TOOL_TIMEOUT_MS, getToolTimeoutMs())
        : getToolTimeoutMs();
    let timeoutMs = defaultTimeoutMs;
    if (opts && typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0) {
        timeoutMs = Math.max(5000, Math.min(600000, Math.round(opts.timeoutMs)));
    }

    return new Promise((resolve, reject) => {
        const abortCtrl = new AbortController();
        let onExternalAbort = null;
        const cleanupAbort = () => {
            if (externalSignal && onExternalAbort) {
                try { externalSignal.removeEventListener('abort', onExternalAbort); } catch (_) {}
            }
        };

        const timeoutId = setTimeout(() => {
            const entry = toolWorkerPending.get(runId);
            if (!entry) return;
            toolWorkerPending.delete(runId);
            cleanupAbort();
            try { entry.abortCtrl.abort(); } catch (_) {}
            reject(new Error(`Tool "${toolName}" timed out after ${timeoutMs / 1000}s.`));
            if (!_hasPendingRunsInPool(poolKey)) terminateWorkerPool(poolKey);
            reapDeadPendingUI();
        }, timeoutMs);

        if (externalSignal) {
            onExternalAbort = () => {
                const entry = toolWorkerPending.get(runId);
                if (!entry) return;
                toolWorkerPending.delete(runId);
                clearTimeout(entry.timeoutId);
                cleanupAbort();
                try { entry.abortCtrl.abort(); } catch (_) {}
                if (!_hasPendingRunsInPool(poolKey)) terminateWorkerPool(poolKey);
                reapDeadPendingUI();
                entry.resolve({
                    output: 'ERROR: Aborted by user',
                    displayHtml: null,
                    summary: null,
                    image: null,
                    images: null,
                    aborted: true
                });
            };
            externalSignal.addEventListener('abort', onExternalAbort, { once: true });
        }

        const effectiveSessionId = sessionId || state.activeSessionId;
        const hasVision = (opts && opts.hasVision !== undefined)
            ? !!opts.hasVision
            : (headless ? true : !!(
                (typeof window.getCurrentModelInfo === 'function'
                    ? window.getCurrentModelInfo(effectiveSessionId)?.vision
                    : undefined) ??
                (typeof window.currentModelHasVision === 'function' ? window.currentModelHasVision() : false)
            ));
        const wsKey = (typeof window.currentWsName === 'function' ? window.currentWsName() : '') || '_default_ws_';
        toolWorkerPending.set(runId, {
            resolve, reject, timeoutId, toolName,
            poolKey,
            sessionId: effectiveSessionId,
            box: runningBox || null,
            abortCtrl,
            headless,
            captureDisplayHtml,
            onLiveHtml,
            onHeaderMsg: (opts && typeof opts.onHeaderMsg === 'function') ? opts.onHeaderMsg : null,
            _cleanupAbort: cleanupAbort
        });
        worker.postMessage({
            type: 'run',
            runId,
            toolMeta: {
                mode: (opts && opts.mode) || state.mode,
                planFile: PLAN_FILE,
                wsKey,
                code: toolMeta.code,
                toolName,
                interactive: !!toolMeta.interactive,
                headless,
                captureDisplayHtml,
                hasVision
            },
            args
        });
    });
}

// --- AST_EXPORTS_START ---
window.TOOL_WORKER_SOURCE = TOOL_WORKER_SOURCE;
window.getToolWorker = getToolWorker;
window.terminateWorkerPool = terminateWorkerPool;
window.handleToolWorkerMessage = handleToolWorkerMessage;
window.runToolInWorker = runToolInWorker;
// --- AST_EXPORTS_END ---
