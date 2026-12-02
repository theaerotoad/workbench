// Sandboxed per-tab iframe host + postMessage RPC bridge for filetype viewer plugins.
// Mirrors media_viewer.js (persistent per-tab views) and worker.js (opaque-origin sandbox + RPC).
(function () {
    'use strict';

    const CONTAINER_ID = 'filetype-viewer-container';
    const MAX_LIVE_VIEWS = 8;
    const MAX_BINARY_BYTES = 64 * 1024 * 1024; // 64 MB

    const THEME_VAR_NAMES = [
        '--bg-main', '--bg-panel', '--bg-input', '--bg-hover',
        '--fg', '--dim', '--border', '--border-highlight',
        '--primary', '--primary-rgb', '--primary-2', '--accent',
        '--green', '--red', '--yellow', '--blue', '--magenta', '--orange', '--purple',
        '--font-mono', '--font-sans'
    ];

    // filepath -> { fp, viewerId, iframe, token, ready, actions, dirty, closed, lastUsedAt, _suppressEcho }
    const views = new Map();
    let activeKey = null;
    let messageBound = false;

    function baseEl() {
        return document.getElementById(CONTAINER_ID);
    }

    function makeToken() {
        if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
            return crypto.randomUUID();
        }
        return 'vt_' + Math.random().toString(36).slice(2) + '_' + Date.now().toString(36);
    }

    function collectThemeSnapshot() {
        const cs = getComputedStyle(document.documentElement);
        const vars = {};
        for (const name of THEME_VAR_NAMES) {
            const val = cs.getPropertyValue(name);
            if (val && val.trim()) vars[name] = val.trim();
        }
        const theme = (window.AppConfig && window.AppConfig.get('ui-theme', 'dark')) || 'dark';
        return { theme, vars };
    }

    function normalizeRelPath(baseFile, relPath) {
        if (typeof relPath !== 'string' || !relPath.trim()) return { error: 'Path is required.' };
        const raw = relPath.trim().replace(/\\/g, '/');
        if (raw.includes('\0') || /[\x00-\x1f]/.test(raw)) return { error: 'Invalid characters in path.' };

        const baseDir = baseFile.includes('/') ? baseFile.slice(0, baseFile.lastIndexOf('/')) : '';
        const combined = raw.startsWith('/') ? raw.slice(1) : (baseDir ? `${baseDir}/${raw}` : raw);
        const segs = [];
        for (const seg of combined.split('/')) {
            if (!seg || seg === '.') continue;
            if (seg === '..') {
                if (!segs.length) return { error: 'Path escapes workspace root.' };
                segs.pop();
            } else {
                segs.push(seg);
            }
        }
        if (!segs.length) return { error: 'Empty path.' };
        return { path: segs.join('/') };
    }

    function checkPathGuard(fp) {
        if (window.isSecurityProtectedPath?.(fp)) {
            return `Access denied: ${fp} is a protected path.`;
        }
        if (window.isSensitiveUserFile?.(fp)) {
            return `Access denied: ${fp} is a private settings file.`;
        }
        if (window.isAgentPath?.(fp)) {
            return `Access denied: ${fp} is inside .agent/.`;
        }
        return null;
    }

    async function readWorkspaceText(fp) {
        if (typeof window.monacoModels !== 'undefined' && window.monacoModels && window.monacoModels.has(fp)) {
            return window.monacoModels.get(fp).getValue();
        }
        if (typeof window.readFileContent === 'function') {
            return await window.readFileContent(fp);
        }
        return (window.registry && window.registry.files && typeof window.registry.files[fp] === 'string')
            ? window.registry.files[fp]
            : '';
    }

    async function readWorkspaceBytes(fp) {
        if (window.isFileDirty?.(fp) && typeof window.monacoModels !== 'undefined' && window.monacoModels && window.monacoModels.has(fp)) {
            return new TextEncoder().encode(window.monacoModels.get(fp).getValue());
        }
        const reg = window.registry;
        const stored = reg && reg.files ? reg.files[fp] : undefined;
        if (typeof Blob !== 'undefined' && stored instanceof Blob) {
            if (stored.size > MAX_BINARY_BYTES) throw new Error(`File exceeds ${MAX_BINARY_BYTES / (1024 * 1024)}MB limit.`);
            return new Uint8Array(await stored.arrayBuffer());
        }
        if (!window.rootHandle) {
            if (typeof stored === 'string') return new TextEncoder().encode(stored);
            throw new Error(`File not found: ${fp}`);
        }
        const handle = await window.getHandleByPath(fp);
        if (!handle) throw new Error(`File not found: ${fp}`);
        const file = await handle.getFile();
        if (file.size > MAX_BINARY_BYTES) throw new Error(`File exceeds ${MAX_BINARY_BYTES / (1024 * 1024)}MB limit.`);
        return new Uint8Array(await file.arrayBuffer());
    }

    function buildBootstrapSrcdoc(token, themeSnapshot) {
        const themeCss = Object.entries(themeSnapshot.vars || {})
            .map(([k, v]) => `${k}: ${v};`)
            .join('\n');

        return `<!DOCTYPE html>
<html lang="en" class="${themeSnapshot.theme === 'light' ? 'theme-light' : ''}">
<head>
<meta charset="UTF-8">
<style id="ion-theme-vars">
:root {
color-scheme: ${themeSnapshot.theme === 'light' ? 'light' : 'dark'};
${themeCss}
}
</style>
<style>
*, *::before, *::after { box-sizing: border-box; }
html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: var(--bg-main, #1e1e1e);
    color: var(--fg, #e2e8f0);
    font-family: var(--font-sans, Inter, system-ui, -apple-system, sans-serif);
    font-size: 13px;
}
#viewer-root {
    width: 100%;
    height: 100%;
    overflow: auto;
    position: relative;
}
.ion-viewer-error {
    margin: 24px;
    padding: 14px 16px;
    border-radius: 8px;
    border: 1px solid var(--red, #f85149);
    background: rgba(248, 81, 73, 0.08);
    color: var(--fg, #e2e8f0);
    font-family: var(--font-mono, monospace);
    font-size: 12px;
    white-space: pre-wrap;
}
::-webkit-scrollbar { width: 8px; height: 8px; }
::-webkit-scrollbar-track { background: transparent; }
::-webkit-scrollbar-thumb { background: rgba(148, 163, 184, 0.25); border-radius: 4px; }
::-webkit-scrollbar-thumb:hover { background: rgba(148, 163, 184, 0.42); }
</style>
</head>
<body>
<div id="viewer-root"></div>
<script>
(function() {
    "use strict";
    const TOKEN = ${JSON.stringify(token)};
    let reqId = 0;
    const pending = new Map();
    const listeners = {
        fileChanged: new Set(),
        themeChanged: new Set(),
        readOnlyChanged: new Set(),
        settingsChanged: new Set(),
        action: new Set(),
        saveRequested: new Set()
    };
    let teardownFn = null;
    let fileState = null;

    function callHost(method, args, transfer) {
        const id = ++reqId;
        return new Promise((resolve, reject) => {
            pending.set(id, { resolve, reject });
            parent.postMessage({ __ionViewer: true, token: TOKEN, type: 'rpc', id, method, args: args || [] }, '*', transfer || []);
        });
    }

    function applyTheme(snap) {
        if (!snap) return;
        const isLight = snap.theme === 'light';
        document.documentElement.classList.toggle('theme-light', isLight);
        const cssVars = Object.entries(snap.vars || {}).map(([k, v]) => k + ': ' + v + ';').join('\\n');
        const styleEl = document.getElementById('ion-theme-vars');
        if (styleEl) {
            styleEl.textContent = ':root {\\ncolor-scheme: ' + (isLight ? 'light' : 'dark') + ';\\n' + cssVars + '\\n}';
        }
    }

    function showFatalError(msg) {
        const root = document.getElementById('viewer-root');
        if (!root) return;
        root.innerHTML = '';
        const box = document.createElement('div');
        box.className = 'ion-viewer-error';
        box.textContent = 'Viewer error: ' + msg;
        root.appendChild(box);
    }

    function onEvent(name, fn) {
        if (typeof fn !== 'function' || !listeners[name]) return () => {};
        listeners[name].add(fn);
        return () => listeners[name].delete(fn);
    }

    function emit(name, payload) {
        const set = listeners[name];
        if (!set) return;
        for (const fn of Array.from(set)) {
            try { fn(payload); } catch (err) { console.error('[viewer listener]', name, err); }
        }
    }

    document.addEventListener('keydown', (e) => {
        if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 's') {
            e.preventDefault();
            parent.postMessage({ __ionViewer: true, token: TOKEN, type: 'shortcut', key: 'save' }, '*');
        }
    }, true);

    window.addEventListener('message', async (e) => {
        const msg = e.data;
        if (!msg || !msg.__ionViewerHost || msg.token !== TOKEN) return;

        if (msg.type === 'rpc-result') {
            const p = pending.get(msg.id);
            if (!p) return;
            pending.delete(msg.id);
            if (msg.error) p.reject(new Error(msg.error));
            else p.resolve(msg.value);
            return;
        }

        if (msg.type === 'event') {
            if (msg.name === 'themeChanged') {
                applyTheme(msg.payload);
            } else if (msg.name === 'readOnlyChanged' && fileState) {
                fileState.readOnly = !!(msg.payload && msg.payload.readOnly);
            }
            emit(msg.name, msg.payload);
            return;
        }

        if (msg.type === 'destroy') {
            if (typeof teardownFn === 'function') {
                try { teardownFn(); } catch (_) {}
                teardownFn = null;
            }
            return;
        }

        if (msg.type === 'init') {
            fileState = Object.assign({}, msg.file || {});
            const root = document.getElementById('viewer-root');
            const api = {
                file: fileState,
                readText: () => callHost('readText'),
                readBytes: () => callHost('readBytes'),
                readRelatedText: (relPath) => callHost('readRelatedText', [relPath]),
                readRelatedBytes: (relPath) => callHost('readRelatedBytes', [relPath]),
                updateContent: (text, opts) => callHost('updateContent', [text, opts || {}]),
                writeFile: (content) => {
                    if (content instanceof Uint8Array) {
                        const copy = content.slice();
                        return callHost('writeFile', [copy], [copy.buffer]);
                    }
                    if (content instanceof ArrayBuffer) {
                        const copy = content.slice(0);
                        return callHost('writeFile', [new Uint8Array(copy)], [copy]);
                    }
                    return callHost('writeFile', [content]);
                },
                setDirty: (dirty) => callHost('setDirty', [!!dirty]),
                setActions: (actions) => callHost('setActions', [actions || []]),
                getSetting: (key) => callHost('getSetting', [key]),
                getAllSettings: () => callHost('getAllSettings'),
                showToast: (text, kind) => callHost('showToast', [text, kind || 'info']),
                copyText: (text) => callHost('copyText', [text]),
                openFile: (relPath, opts) => callHost('openFile', [relPath, opts || {}]),
                onAction: (fn) => onEvent('action', fn),
                onFileChanged: (fn) => onEvent('fileChanged', fn),
                onThemeChanged: (fn) => onEvent('themeChanged', fn),
                onReadOnlyChanged: (fn) => onEvent('readOnlyChanged', fn),
                onSettingsChanged: (fn) => onEvent('settingsChanged', fn),
                onSaveRequested: (fn) => onEvent('saveRequested', fn)
            };

            try {
                const factory = new Function(
                    'root',
                    'api',
                    msg.code + '\\nif (typeof mount !== "function") { throw new Error("Viewer plugin must define async function mount(root, api)."); }\\nreturn mount(root, api);'
                );
                const ret = await factory(root, api);
                if (typeof ret === 'function') teardownFn = ret;
                parent.postMessage({ __ionViewer: true, token: TOKEN, type: 'mounted' }, '*');
            } catch (err) {
                const errMsg = (err && err.stack) ? err.stack : String(err);
                showFatalError(errMsg);
                parent.postMessage({ __ionViewer: true, token: TOKEN, type: 'error', error: errMsg }, '*');
            }
        }
    });

    parent.postMessage({ __ionViewer: true, token: TOKEN, type: 'ready' }, '*');
})();
<\/script>
</body>
</html>`;
    }

    async function handleRpc(vs, method, args) {
        const viewer = window.getViewerById?.(vs.viewerId);
        const caps = new Set((viewer && viewer.capabilities) || ['read']);
        const hasCap = (cap) => caps.has(cap);

        switch (method) {
            case 'readText': {
                const guard = checkPathGuard(vs.fp);
                if (guard) throw new Error(guard);
                return { value: await readWorkspaceText(vs.fp) };
            }
            case 'readBytes': {
                const guard = checkPathGuard(vs.fp);
                if (guard) throw new Error(guard);
                const bytes = await readWorkspaceBytes(vs.fp);
                return { value: bytes, transfer: [bytes.buffer] };
            }
            case 'readRelatedText': {
                if (!hasCap('relatedFiles')) throw new Error('Viewer does not declare "relatedFiles" capability.');
                const res = normalizeRelPath(vs.fp, args[0]);
                if (res.error) throw new Error(res.error);
                const guard = checkPathGuard(res.path);
                if (guard) throw new Error(guard);
                return { value: await readWorkspaceText(res.path) };
            }
            case 'readRelatedBytes': {
                if (!hasCap('relatedFiles')) throw new Error('Viewer does not declare "relatedFiles" capability.');
                const res = normalizeRelPath(vs.fp, args[0]);
                if (res.error) throw new Error(res.error);
                const guard = checkPathGuard(res.path);
                if (guard) throw new Error(guard);
                const bytes = await readWorkspaceBytes(res.path);
                return { value: bytes, transfer: [bytes.buffer] };
            }
            case 'updateContent': {
                if (!hasCap('write')) throw new Error('Viewer does not declare "write" capability.');
                if (window.isWorkspaceReadOnly?.()) throw new Error('Workspace is read-only.');
                const guard = checkPathGuard(vs.fp);
                if (guard) throw new Error(guard);
                const text = String(args[0] ?? '');
                const opts = args[1] || {};

                vs._suppressEcho = true;
                try {
                    if (typeof window.getOrCreateModel === 'function' && window.MONACO) {
                        const model = window.getOrCreateModel(vs.fp, undefined);
                        if (model && model.getValue() !== text) {
                            if (typeof window.withDirtyTrackingSuppressed === 'function') {
                                window.withDirtyTrackingSuppressed(() => model.setValue(text));
                            } else {
                                model.setValue(text);
                            }
                        }
                    } else if (window.registry && window.registry.files) {
                        window.registry.files[vs.fp] = text;
                    }
                    if (typeof window.markFileDirty === 'function') {
                        window.markFileDirty(vs.fp);
                    }
                    if (opts.save && typeof window.saveEditorFile === 'function' && window.state?.currentEditorPath === vs.fp) {
                        await window.saveEditorFile();
                    }
                } finally {
                    vs._suppressEcho = false;
                }
                return { value: true };
            }
            case 'writeFile': {
                if (!hasCap('write')) throw new Error('Viewer does not declare "write" capability.');
                if (window.isWorkspaceReadOnly?.()) throw new Error('Workspace is read-only.');
                const guard = checkPathGuard(vs.fp);
                if (guard) throw new Error(guard);
                const content = args[0];

                vs._suppressEcho = true;
                try {
                    const res = await window.writeDisk(vs.fp, content);
                    if (res && res.output && res.output.startsWith('ERROR:')) {
                        throw new Error(res.output);
                    }
                    if (typeof content === 'string' && typeof window.monacoModels !== 'undefined' && window.monacoModels.has(vs.fp)) {
                        const model = window.monacoModels.get(vs.fp);
                        if (typeof window.setModelFromDisk === 'function') {
                            window.setModelFromDisk(vs.fp, model, content);
                        }
                    }
                    vs.dirty = false;
                    if (typeof window.clearFileDirty === 'function') window.clearFileDirty(vs.fp);
                } finally {
                    vs._suppressEcho = false;
                }
                return { value: true };
            }
            case 'setDirty': {
                const isDirty = !!args[0];
                vs.dirty = isDirty;
                if (isDirty && typeof window.markFileDirty === 'function') {
                    window.markFileDirty(vs.fp);
                } else if (!isDirty && typeof window.clearFileDirty === 'function') {
                    window.clearFileDirty(vs.fp);
                }
                return { value: isDirty };
            }
            case 'setActions': {
                const raw = Array.isArray(args[0]) ? args[0] : [];
                vs.actions = raw.slice(0, 6)
                    .filter(a => a && typeof a.id === 'string' && a.id.trim())
                    .map(a => ({
                        id: a.id.trim(),
                        label: typeof a.label === 'string' ? a.label.trim() : '',
                        icon: typeof a.icon === 'string' ? a.icon.trim() : '',
                        title: typeof a.title === 'string' ? a.title.trim() : '',
                        active: !!a.active
                    }));
                if (window.state && window.state.activeTab === vs.fp && typeof window.updateDocumentControlBar === 'function') {
                    window.updateDocumentControlBar(vs.fp);
                }
                return { value: true };
            }
            case 'getSetting': {
                const key = String(args[0] || '');
                return { value: window.getViewerSettingValue ? window.getViewerSettingValue(vs.viewerId, key) : undefined };
            }
            case 'getAllSettings': {
                const v = window.getViewerById?.(vs.viewerId);
                return { value: v && v.settingsValues ? { ...v.settingsValues } : {} };
            }
            case 'showToast': {
                if (typeof window.showToast === 'function') {
                    const kind = ['success', 'info', 'error'].includes(args[1]) ? args[1] : 'info';
                    window.showToast(String(args[0] || ''), kind);
                }
                return { value: true };
            }
            case 'copyText': {
                const text = String(args[0] ?? '');
                if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
                    await navigator.clipboard.writeText(text);
                    return { value: true };
                }
                throw new Error('Clipboard API unavailable.');
            }
            case 'openFile': {
                const res = normalizeRelPath(vs.fp, args[0]);
                if (res.error) throw new Error(res.error);
                const guard = checkPathGuard(res.path);
                if (guard) throw new Error(guard);
                if (typeof window.openFileTab === 'function') {
                    await window.openFileTab(res.path, args[1] || {});
                }
                return { value: true };
            }
            default:
                throw new Error(`Unknown viewer API method: ${method}`);
        }
    }

    function ensureMessageListener() {
        if (messageBound) return;
        messageBound = true;
        window.addEventListener('message', (e) => {
            const msg = e.data;
            if (!msg || !msg.__ionViewer || !msg.token) return;

            let vs = null;
            for (const candidate of views.values()) {
                if (candidate.token === msg.token && candidate.iframe && e.source === candidate.iframe.contentWindow) {
                    vs = candidate;
                    break;
                }
            }
            if (!vs || vs.closed) return;

            if (msg.type === 'ready') {
                vs.ready = true;
                const viewer = window.getViewerById?.(vs.viewerId);
                if (!viewer || viewer.error) return;
                const meta = window.registry?.meta?.[vs.fp];
                const name = vs.fp.split('/').pop();
                const dotIdx = name.lastIndexOf('.');
                const ext = dotIdx !== -1 ? name.slice(dotIdx).toLowerCase() : '';
                vs.iframe.contentWindow.postMessage({
                    __ionViewerHost: true,
                    token: vs.token,
                    type: 'init',
                    code: viewer.code,
                    file: {
                        path: vs.fp,
                        name,
                        ext,
                        size: meta?.size || 0,
                        readOnly: !!window.isWorkspaceReadOnly?.()
                    }
                }, '*');
                return;
            }

            if (msg.type === 'shortcut' && msg.key === 'save') {
                if (window.state?.activeTab === vs.fp) {
                    const viewer = window.getViewerById?.(vs.viewerId);
                    if (viewer && viewer.mode === 'binary') {
                        postEvent(vs, 'saveRequested', {});
                    } else if (typeof window.saveEditorFile === 'function') {
                        window.saveEditorFile();
                    }
                }
                return;
            }

            if (msg.type === 'rpc') {
                (async () => {
                    try {
                        const res = await handleRpc(vs, msg.method, msg.args || []);
                        if (vs.closed || !vs.iframe?.contentWindow) return;
                        vs.iframe.contentWindow.postMessage({
                            __ionViewerHost: true,
                            token: vs.token,
                            type: 'rpc-result',
                            id: msg.id,
                            value: res.value
                        }, '*', res.transfer || []);
                    } catch (err) {
                        if (vs.closed || !vs.iframe?.contentWindow) return;
                        vs.iframe.contentWindow.postMessage({
                            __ionViewerHost: true,
                            token: vs.token,
                            type: 'rpc-result',
                            id: msg.id,
                            error: err.message || String(err)
                        }, '*');
                    }
                })();
            }
        });
    }

    function postEvent(vs, name, payload) {
        if (!vs || vs.closed || !vs.ready || !vs.iframe?.contentWindow) return;
        try {
            vs.iframe.contentWindow.postMessage({
                __ionViewerHost: true,
                token: vs.token,
                type: 'event',
                name,
                payload
            }, '*');
        } catch (_) {}
    }

    function destroyView(vs) {
        if (!vs) return;
        vs.closed = true;
        if (vs.iframe && vs.iframe.contentWindow) {
            try {
                vs.iframe.contentWindow.postMessage({
                    __ionViewerHost: true,
                    token: vs.token,
                    type: 'destroy'
                }, '*');
            } catch (_) {}
        }
        if (vs.iframe && vs.iframe.parentNode) {
            vs.iframe.parentNode.removeChild(vs.iframe);
        }
        views.delete(vs.fp);
        if (activeKey === vs.fp) activeKey = null;
    }

    function enforceLruLimit(keepFp) {
        if (views.size <= MAX_LIVE_VIEWS) return;
        const candidates = Array.from(views.values())
            .filter(v => v.fp !== keepFp && !v.dirty)
            .sort((a, b) => (a.lastUsedAt || 0) - (b.lastUsedAt || 0));
        while (views.size > MAX_LIVE_VIEWS && candidates.length) {
            destroyView(candidates.shift());
        }
    }

    function open(filepath, viewerId, opts = {}) {
        const container = baseEl();
        if (!container || !filepath || !viewerId) return false;
        const viewer = window.getViewerById?.(viewerId);
        if (!viewer || viewer.error || !viewer.enabled) return false;

        ensureMessageListener();

        // Hide all sibling iframes inside the container
        for (const v of views.values()) {
            if (v.iframe) v.iframe.style.display = 'none';
        }

        let vs = views.get(filepath);
        if (vs && (vs.closed || vs.viewerId !== viewerId || opts.forceReload)) {
            destroyView(vs);
            vs = null;
        }

        if (!vs) {
            const token = makeToken();
            const iframe = document.createElement('iframe');
            iframe.className = 'filetype-viewer-frame';
            iframe.setAttribute('sandbox', 'allow-scripts');
            iframe.setAttribute('title', `${viewer.name}: ${filepath}`);
            iframe.srcdoc = buildBootstrapSrcdoc(token, collectThemeSnapshot());
            container.appendChild(iframe);

            vs = {
                fp: filepath,
                viewerId,
                iframe,
                token,
                ready: false,
                actions: [],
                dirty: false,
                closed: false,
                lastUsedAt: Date.now(),
                _suppressEcho: false
            };
            views.set(filepath, vs);
            enforceLruLimit(filepath);
        } else {
            vs.lastUsedAt = Date.now();
            if (opts.refreshContent) {
                postEvent(vs, 'fileChanged', { path: filepath, source: 'refresh' });
            }
        }

        vs.iframe.style.display = 'block';
        container.style.display = 'flex';
        activeKey = filepath;
        return true;
    }

    function hide() {
        const container = baseEl();
        if (container) container.style.display = 'none';
        activeKey = null;
    }

    function close(filepath) {
        const vs = views.get(filepath);
        if (!vs) return;
        destroyView(vs);
        if (views.size === 0) hide();
    }

    function closeByViewerId(viewerId) {
        for (const vs of Array.from(views.values())) {
            if (vs.viewerId === viewerId) {
                destroyView(vs);
            }
        }
        if (views.size === 0) hide();
    }

    function closeAll() {
        for (const vs of Array.from(views.values())) {
            destroyView(vs);
        }
        hide();
    }

    function getView(filepath) {
        const vs = views.get(filepath);
        if (!vs || vs.closed) return null;
        return {
            fp: vs.fp,
            viewerId: vs.viewerId,
            actions: vs.actions.slice(),
            dirty: !!vs.dirty
        };
    }

    function triggerAction(filepath, actionId) {
        const vs = views.get(filepath);
        if (!vs || vs.closed) return;
        postEvent(vs, 'action', { id: actionId });
    }

    function notifyFileChanged(filepath, source = 'external') {
        const vs = views.get(filepath);
        if (!vs || vs.closed || vs._suppressEcho) return;
        postEvent(vs, 'fileChanged', { path: filepath, source });
    }

    function notifyThemeChanged() {
        if (!views.size) return;
        const snap = collectThemeSnapshot();
        for (const vs of views.values()) {
            postEvent(vs, 'themeChanged', snap);
        }
    }

    function notifyReadOnlyChanged(readOnly) {
        if (!views.size) return;
        const ro = !!readOnly;
        for (const vs of views.values()) {
            postEvent(vs, 'readOnlyChanged', { readOnly: ro });
        }
    }

    function notifySettingsChanged(viewerId) {
        const viewer = window.getViewerById?.(viewerId);
        const settings = viewer && viewer.settingsValues ? { ...viewer.settingsValues } : {};
        for (const vs of views.values()) {
            if (vs.viewerId === viewerId) {
                postEvent(vs, 'settingsChanged', { settings });
            }
        }
    }

    function hasDirtyViewer(filepath) {
        const vs = views.get(filepath);
        return !!(vs && !vs.closed && vs.dirty);
    }

    window.viewerHost = {
        open,
        hide,
        close,
        closeByViewerId,
        closeAll,
        getView,
        triggerAction,
        notifyFileChanged,
        notifyThemeChanged,
        notifyReadOnlyChanged,
        notifySettingsChanged,
        hasDirtyViewer
    };
})();