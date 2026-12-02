// Per-workspace filetype viewer plugin registry (.agent/viewers/*.js + .agent/viewers.json).
// Mirrors tools_registry.js, with static VIEWER_META parsing so plugin JS never executes on the host.

let viewerRegistry = {};
let activeWorkspaceViewersConfig = null;

function _viewersDir() {
    return (typeof VIEWERS_DIR !== 'undefined' && VIEWERS_DIR) ? VIEWERS_DIR : (window.VIEWERS_DIR || '.agent/viewers');
}

function _viewersFile() {
    return (typeof VIEWERS_FILE !== 'undefined' && VIEWERS_FILE) ? VIEWERS_FILE : (window.VIEWERS_FILE || '.agent/viewers.json');
}

function _defaultViewersConfig() {
    if (typeof window.viewersDefaults === 'function') return window.viewersDefaults();
    return { version: 1, enabled: {}, locks: {}, settings: {}, customViewers: [] };
}

function viewerFilePath(id) {
    return `${_viewersDir()}/${id}.js`;
}

function getWorkspaceViewersKey() {
    if (window.rootHandle && typeof window.wsStorageName === 'function') {
        return window.wsStorageName(window.rootHandle);
    }
    return null;
}

function loadWorkspaceViewersState(wsKey) {
    const key = wsKey || getWorkspaceViewersKey();
    const lsKey = key ? `viewers_config_${key}` : 'viewers_config_default';
    try {
        const raw = localStorage.getItem(lsKey);
        if (raw) {
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
        }
    } catch (_) {}
    return _defaultViewersConfig();
}

function getWorkspaceViewersConfig() {
    if (!activeWorkspaceViewersConfig) {
        const wsKey = getWorkspaceViewersKey();
        activeWorkspaceViewersConfig = wsKey ? loadWorkspaceViewersState(wsKey) : _defaultViewersConfig();
    }
    return activeWorkspaceViewersConfig;
}

function registerViewersVirtualFile() {
    if (!window.registry || !window.registry.files || !window.registry.meta) return;
    const fp = _viewersFile();
    const cfg = getWorkspaceViewersConfig();
    const text = JSON.stringify(cfg, null, 2) + '\n';
    window.registry.files[fp] = text;
    window.registry.meta[fp] = { kind: 'file', size: text.length, isBinary: false, virtual: true };
}

function setWorkspaceViewersConfig(cfg) {
    const base = _defaultViewersConfig();
    activeWorkspaceViewersConfig = (cfg && typeof cfg === 'object' && !Array.isArray(cfg))
        ? {
            version: cfg.version || 1,
            enabled: { ...(cfg.enabled || {}) },
            locks: { ...(cfg.locks || {}) },
            settings: { ...(cfg.settings || {}) },
            customViewers: Array.isArray(cfg.customViewers) ? cfg.customViewers : []
        }
        : base;
    registerViewersVirtualFile();
}

function saveWorkspaceViewersState(wsKey, config, writeToDisk = true) {
    const key = wsKey || getWorkspaceViewersKey();
    const cfg = config || getWorkspaceViewersConfig();
    const lsKey = key ? `viewers_config_${key}` : 'viewers_config_default';
    try {
        localStorage.setItem(lsKey, JSON.stringify(cfg));
    } catch (_) {}
    if (writeToDisk && typeof window.writeAgentFileToDisk === 'function') {
        const isWebDav = window.rootHandle && window.rootHandle.isWebDAV;
        const syncDisabled = isWebDav && window.AppConfig && window.AppConfig.get('webdav-sync-agent') !== 'true';
        if (!syncDisabled) {
            window.writeAgentFileToDisk(_viewersFile(), JSON.stringify(cfg, null, 2) + '\n');
        }
    }
    registerViewersVirtualFile();
}

// --- Per-workspace viewer file persistence ---
function loadViewerFilesState() {
    try {
        const wsKey = getWorkspaceViewersKey();
        const lsKey = wsKey ? `viewer_files_${wsKey}` : 'viewer_files_json';
        const stored = JSON.parse(localStorage.getItem(lsKey) || (wsKey ? 'null' : (localStorage.getItem('viewer_files_json') || '{}')));
        return (stored && typeof stored === 'object' && !Array.isArray(stored)) ? stored : {};
    } catch (_) {
        return {};
    }
}

function saveViewerFilesState(filesMap) {
    const wsKey = getWorkspaceViewersKey();
    const lsKey = wsKey ? `viewer_files_${wsKey}` : 'viewer_files_json';
    try {
        localStorage.setItem(lsKey, JSON.stringify(filesMap));
        if (!wsKey) localStorage.setItem('viewer_files_json', JSON.stringify(filesMap));
    } catch (_) {}
}

function persistViewerFile(id, source) {
    const filesMap = loadViewerFilesState();
    filesMap[id] = source;
    saveViewerFilesState(filesMap);
    if (typeof window.writeAgentFileToDisk === 'function') {
        window.writeAgentFileToDisk(viewerFilePath(id), source);
    }
}

function forgetPersistedViewerFile(id) {
    const filesMap = loadViewerFilesState();
    delete filesMap[id];
    saveViewerFilesState(filesMap);
    if (typeof window.deleteAgentFileFromDisk === 'function') {
        window.deleteAgentFileFromDisk(viewerFilePath(id));
    }
}

function loadDeletedViewerNames() {
    try {
        const stored = JSON.parse(localStorage.getItem('viewer_deleted_names') || '[]');
        return Array.isArray(stored) ? stored : [];
    } catch (_) {
        return [];
    }
}

function markViewerDeleted(id) {
    const list = loadDeletedViewerNames();
    if (!list.includes(id)) list.push(id);
    try { localStorage.setItem('viewer_deleted_names', JSON.stringify(list)); } catch (_) {}
}

function unmarkViewerDeleted(id) {
    const list = loadDeletedViewerNames().filter(n => n !== id);
    try { localStorage.setItem('viewer_deleted_names', JSON.stringify(list)); } catch (_) {}
}

function wasViewerEverDeleted(id) {
    return loadDeletedViewerNames().includes(id);
}

// --- Browse/GitHub provenance tracking ---
function loadGithubViewerState() {
    try {
        const stored = JSON.parse(localStorage.getItem('viewer_github_state') || '{}');
        return (stored && typeof stored === 'object' && !Array.isArray(stored)) ? stored : {};
    } catch (_) {
        return {};
    }
}

function saveGithubViewerState(state) {
    try { localStorage.setItem('viewer_github_state', JSON.stringify(state)); } catch (_) {}
}

function rememberGithubViewer(fileKey, file) {
    const state = loadGithubViewerState();
    state[fileKey] = { file };
    saveGithubViewerState(state);
}

function forgetGithubViewer(fileKey) {
    const state = loadGithubViewerState();
    if (!(fileKey in state)) return;
    delete state[fileKey];
    saveGithubViewerState(state);
}

// --- Static literal parser for VIEWER_META (zero host eval) ---
function _parseStaticJsLiteral(src) {
    let i = 0;
    const len = src.length;

    function skipWsAndComments() {
        while (i < len) {
            const ch = src[i];
            if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
                i++;
                continue;
            }
            if (ch === '/' && src[i + 1] === '/') {
                i += 2;
                while (i < len && src[i] !== '\n') i++;
                continue;
            }
            if (ch === '/' && src[i + 1] === '*') {
                i += 2;
                while (i < len && !(src[i] === '*' && src[i + 1] === '/')) i++;
                if (i >= len) throw new Error('Unterminated block comment');
                i += 2;
                continue;
            }
            break;
        }
    }

    function parseString(quote) {
        i++; // skip opening quote
        let out = '';
        while (i < len) {
            const ch = src[i++];
            if (ch === quote) return out;
            if (quote === '`' && ch === '$' && src[i] === '{') {
                throw new Error('Template interpolation is not allowed in VIEWER_META');
            }
            if (ch === '\\') {
                if (i >= len) throw new Error('Unterminated escape');
                const esc = src[i++];
                if (esc === 'n') out += '\n';
                else if (esc === 'r') out += '\r';
                else if (esc === 't') out += '\t';
                else if (esc === 'b') out += '\b';
                else if (esc === 'f') out += '\f';
                else if (esc === '\\' || esc === '"' || esc === "'" || esc === '`') out += esc;
                else if (esc === 'u') {
                    const hex = src.slice(i, i + 4);
                    if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new Error('Invalid unicode escape');
                    out += String.fromCharCode(parseInt(hex, 16));
                    i += 4;
                } else {
                    out += esc;
                }
            } else {
                out += ch;
            }
        }
        throw new Error('Unterminated string literal');
    }

    function parseNumber() {
        const start = i;
        if (src[i] === '-') i++;
        while (i < len && /[0-9]/.test(src[i])) i++;
        if (src[i] === '.') {
            i++;
            while (i < len && /[0-9]/.test(src[i])) i++;
        }
        if (src[i] === 'e' || src[i] === 'E') {
            i++;
            if (src[i] === '+' || src[i] === '-') i++;
            while (i < len && /[0-9]/.test(src[i])) i++;
        }
        const raw = src.slice(start, i);
        const num = Number(raw);
        if (!Number.isFinite(num)) throw new Error(`Invalid number: ${raw}`);
        return num;
    }

    function parseIdentifier() {
        const start = i;
        while (i < len && /[a-zA-Z0-9_$]/.test(src[i])) i++;
        return src.slice(start, i);
    }

    function parseArray() {
        i++; // skip [
        const arr = [];
        skipWsAndComments();
        while (i < len && src[i] !== ']') {
            arr.push(parseValue());
            skipWsAndComments();
            if (src[i] === ',') {
                i++;
                skipWsAndComments();
            } else if (src[i] !== ']') {
                throw new Error(`Expected ',' or ']' at ${i}`);
            }
        }
        if (src[i] !== ']') throw new Error('Unterminated array');
        i++;
        return arr;
    }

    function parseObject() {
        i++; // skip {
        const obj = {};
        skipWsAndComments();
        while (i < len && src[i] !== '}') {
            let key;
            const ch = src[i];
            if (ch === '"' || ch === "'" || ch === '`') {
                key = parseString(ch);
            } else if (/[a-zA-Z_$]/.test(ch)) {
                key = parseIdentifier();
            } else {
                throw new Error(`Expected property key at ${i}`);
            }
            skipWsAndComments();
            if (src[i] !== ':') throw new Error(`Expected ':' after "${key}"`);
            i++;
            obj[key] = parseValue();
            skipWsAndComments();
            if (src[i] === ',') {
                i++;
                skipWsAndComments();
            } else if (src[i] !== '}') {
                throw new Error(`Expected ',' or '}' at ${i}`);
            }
        }
        if (src[i] !== '}') throw new Error('Unterminated object');
        i++;
        return obj;
    }

    function parseValue() {
        skipWsAndComments();
        if (i >= len) throw new Error('Unexpected end of VIEWER_META');
        const ch = src[i];
        if (ch === '{') return parseObject();
        if (ch === '[') return parseArray();
        if (ch === '"' || ch === "'" || ch === '`') return parseString(ch);
        if (ch === '-' || /[0-9]/.test(ch)) return parseNumber();
        if (/[a-zA-Z_$]/.test(ch)) {
            const ident = parseIdentifier();
            if (ident === 'true') return true;
            if (ident === 'false') return false;
            if (ident === 'null') return null;
            throw new Error(`Unsupported identifier "${ident}" in VIEWER_META`);
        }
        throw new Error(`Unexpected token "${ch}" in VIEWER_META`);
    }

    const result = parseValue();
    skipWsAndComments();
    if (i < len) throw new Error('Trailing tokens in VIEWER_META');
    return result;
}

function _locateViewerMetaBounds(source) {
    if (typeof source !== 'string') return null;
    const startMatch = source.match(/(?:(?:const|let|var)\s+)?VIEWER_META\s*=\s*/);
    if (!startMatch) return null;
    let i = startMatch.index + startMatch[0].length;
    if (source[i] !== '{') return null;
    let depth = 0, inStr = null, escaped = false, inLineComment = false, inBlockComment = false;
    const objStart = i;
    for (; i < source.length; i++) {
        const ch = source[i];
        if (inLineComment) {
            if (ch === '\n') inLineComment = false;
            continue;
        }
        if (inBlockComment) {
            if (ch === '*' && source[i + 1] === '/') { inBlockComment = false; i++; }
            continue;
        }
        if (inStr) {
            if (escaped) { escaped = false; }
            else if (ch === '\\') { escaped = true; }
            else if (ch === inStr) { inStr = null; }
            continue;
        }
        if (ch === '/' && source[i + 1] === '/') { inLineComment = true; i++; continue; }
        if (ch === '/' && source[i + 1] === '*') { inBlockComment = true; i++; continue; }
        if (ch === '"' || ch === "'" || ch === '`') { inStr = ch; continue; }
        if (ch === '{') depth++;
        else if (ch === '}') {
            depth--;
            if (depth === 0) {
                const objEnd = i + 1;
                let stmtEnd = objEnd;
                if (source[stmtEnd] === ';') stmtEnd++;
                return { stmtStart: startMatch.index, objStart, objEnd, stmtEnd };
            }
        }
    }
    return null;
}

function parseViewerMeta(source) {
    const bounds = _locateViewerMetaBounds(source);
    if (!bounds) return null;
    const objSource = source.slice(bounds.objStart, bounds.objEnd);
    try {
        const meta = _parseStaticJsLiteral(objSource);
        return (meta && typeof meta === 'object' && !Array.isArray(meta)) ? meta : null;
    } catch (e) {
        console.warn('[viewers] Failed to parse VIEWER_META:', e.message);
        return null;
    }
}

function extractViewerBody(source) {
    const bounds = _locateViewerMetaBounds(source);
    if (!bounds) return source || '';
    return source.slice(0, bounds.stmtStart) + source.slice(bounds.stmtEnd);
}

function deriveViewerIdFromFile(fileName, source) {
    const meta = parseViewerMeta(source || '');
    if (meta && typeof meta.id === 'string' && /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(meta.id)) {
        return meta.id;
    }
    let base = (fileName || '').replace(/\.js$/i, '');
    base = base.replace(/[^a-zA-Z0-9_]/g, '_');
    if (/^[0-9]/.test(base) || !base) base = '_' + base;
    return base;
}

function _normalizeExtensions(raw) {
    if (!Array.isArray(raw)) return [];
    const seen = new Set();
    const out = [];
    for (const item of raw) {
        if (typeof item !== 'string') continue;
        let ext = item.trim().toLowerCase();
        if (!ext) continue;
        if (!ext.startsWith('.')) ext = '.' + ext;
        if (!seen.has(ext)) {
            seen.add(ext);
            out.push(ext);
        }
    }
    return out;
}

function _normalizeStringList(raw) {
    if (!Array.isArray(raw)) return [];
    return raw.map(s => (typeof s === 'string' ? s.trim() : '')).filter(Boolean);
}

const VALID_VIEWER_CAPABILITIES = new Set(['read', 'write', 'relatedFiles', 'writeRelated', 'listFiles', 'model', 'tools']);

function _normalizeCapabilities(raw) {
    if (!Array.isArray(raw)) return ['read'];
    const out = [];
    for (const c of raw) {
        if (typeof c === 'string' && VALID_VIEWER_CAPABILITIES.has(c) && !out.includes(c)) {
            out.push(c);
        }
    }
    if (!out.includes('read')) out.unshift('read');
    return out;
}

function _normalizeViewerSettings(raw) {
    if (typeof window.normalizeToolSettingsList === 'function') {
        // Viewer plugins do not invoke LLM models directly; keep standard setting types.
        return window.normalizeToolSettingsList(raw).filter(s => s.type !== 'model');
    }
    return [];
}

function _viewerMetaError(id, msg, fileName) {
    return {
        id,
        name: id,
        description: '',
        icon: 'error',
        color: 'var(--red)',
        extensions: [],
        pathPatterns: [],
        contentPattern: '',
        mode: 'text',
        defaultView: 'viewer',
        capabilities: ['read'],
        settings: [],
        settingsValues: {},
        enabled: false,
        locked: true,
        code: '',
        fileName: fileName || id,
        error: msg
    };
}

function rebuildViewerRegistryFromFiles() {
    const cfg = getWorkspaceViewersConfig();
    const enabledMap = (cfg && cfg.enabled && typeof cfg.enabled === 'object') ? cfg.enabled : {};
    const locksMap = (cfg && cfg.locks && typeof cfg.locks === 'object') ? cfg.locks : {};
    const settingsMap = (cfg && cfg.settings && typeof cfg.settings === 'object') ? cfg.settings : {};
    const prefix = _viewersDir() + '/';
    const next = {};

    const files = (window.registry && window.registry.files) ? window.registry.files : {};
    Object.keys(files).forEach(fp => {
        if (!fp.startsWith(prefix) || !fp.endsWith('.js')) return;
        const fileName = fp.slice(prefix.length, -3);
        const source = files[fp] || '';
        const meta = parseViewerMeta(source);
        if (!meta || typeof meta.id !== 'string' || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(meta.id)) {
            next[fileName] = _viewerMetaError(
                fileName,
                'VIEWER_META not found or invalid (must be a static object literal with a valid id).',
                fileName
            );
            next[fileName].locked = locksMap[fileName] !== undefined ? !!locksMap[fileName] : false;
            return;
        }

        const id = meta.id;
        const extensions = _normalizeExtensions(meta.extensions);
        const pathPatterns = _normalizeStringList(meta.pathPatterns);
        const contentPattern = typeof meta.contentPattern === 'string' ? meta.contentPattern.trim() : '';
        if (!extensions.length && !pathPatterns.length && !contentPattern) {
            next[id] = _viewerMetaError(
                id,
                'VIEWER_META must declare at least one matcher (extensions, pathPatterns, or contentPattern).',
                fileName
            );
            return;
        }

        const mode = ['text', 'binary', 'any'].includes(meta.mode) ? meta.mode : 'text';
        const defaultView = ['viewer', 'edit', 'manual'].includes(meta.defaultView) ? meta.defaultView : 'viewer';
        const capabilities = _normalizeCapabilities(meta.capabilities);
        const settingsDefs = _normalizeViewerSettings(meta.settings);
        const storedValues = settingsMap[id] || {};
        const settingsValues = {};
        settingsDefs.forEach(def => {
            if (storedValues[def.key] !== undefined && typeof window.coerceToolSettingValue === 'function') {
                settingsValues[def.key] = window.coerceToolSettingValue(def, storedValues[def.key]);
            } else if (storedValues[def.key] !== undefined) {
                settingsValues[def.key] = storedValues[def.key];
            } else {
                settingsValues[def.key] = def.default;
            }
        });

        next[id] = {
            id,
            name: (typeof meta.name === 'string' && meta.name.trim()) ? meta.name.trim() : id,
            description: typeof meta.description === 'string' ? meta.description.trim() : '',
            icon: (typeof meta.icon === 'string' && meta.icon.trim()) ? meta.icon.trim() : 'preview',
            color: (typeof meta.color === 'string' && meta.color.trim()) ? meta.color.trim() : 'var(--primary)',
            extensions,
            pathPatterns,
            contentPattern,
            mode,
            defaultView,
            capabilities,
            settings: settingsDefs,
            settingsValues,
            enabled: enabledMap[id] !== undefined ? !!enabledMap[id] : true,
            locked: locksMap[id] !== undefined ? !!locksMap[id] : false,
            code: extractViewerBody(source),
            fileName
        };
    });

    viewerRegistry = next;
    window.viewerRegistry = viewerRegistry;
}

function registerViewersVirtualFiles() {
    if (!window.registry || !window.registry.files || !window.registry.meta) return;
    window.registry.meta[window.CUSTOM_TOOLS_DIR || '.agent'] = { kind: 'directory' };
    window.registry.meta[_viewersDir()] = { kind: 'directory' };
    registerViewersVirtualFile();

    const persisted = loadViewerFilesState();
    Object.keys(persisted).forEach(id => {
        if (wasViewerEverDeleted(id)) return;
        const fp = viewerFilePath(id);
        if (window.registry.files[fp] === undefined) {
            window.registry.files[fp] = persisted[id];
        }
    });

    const prefix = _viewersDir() + '/';
    Object.keys(window.registry.files).forEach(fp => {
        if (!fp.startsWith(prefix) || !fp.endsWith('.js')) return;
        const text = window.registry.files[fp] || '';
        window.registry.meta[fp] = { kind: 'file', size: text.length, isBinary: false, virtual: true };
    });

    rebuildViewerRegistryFromFiles();
}

function resetViewerRegistry() {
    const prefix = _viewersDir() + '/';
    if (window.registry && window.registry.files && window.registry.meta) {
        Object.keys(window.registry.files).forEach(fp => {
            if (fp.startsWith(prefix) && fp.endsWith('.js')) {
                delete window.registry.files[fp];
                delete window.registry.meta[fp];
            }
        });
    }
    activeWorkspaceViewersConfig = null;
    viewerRegistry = {};
    window.viewerRegistry = viewerRegistry;
    registerViewersVirtualFile();
}

async function reconcileWorkspaceViewers(diskViewersDirHandle = null) {
    const wsKey = getWorkspaceViewersKey();
    let manifest = null;

    if (window.rootHandle && typeof window.readFileContent === 'function') {
        try {
            const content = await window.readFileContent(_viewersFile(), { fromDisk: true });
            if (content && typeof content === 'string') {
                manifest = JSON.parse(content);
            }
        } catch (_) {}
    }

    if (!manifest && wsKey) {
        const raw = localStorage.getItem(`viewers_config_${wsKey}`);
        if (raw) {
            try { manifest = JSON.parse(raw); } catch (_) {}
        }
    }

    const defaults = _defaultViewersConfig();
    const prefix = _viewersDir() + '/';

    // Discover viewer files in memory (registry.meta) or from disk handle
    const discoveredFiles = [];
    if (window.registry && window.registry.meta) {
        for (const p of Object.keys(window.registry.meta)) {
            if (p.startsWith(prefix) && p.endsWith('.js') && window.registry.meta[p].kind === 'file') {
                discoveredFiles.push(p.slice(prefix.length));
            }
        }
    }
    if (discoveredFiles.length === 0 && diskViewersDirHandle && typeof diskViewersDirHandle.entries === 'function') {
        try {
            for await (const [name, handle] of diskViewersDirHandle.entries()) {
                if (handle.kind === 'file' && name.endsWith('.js')) {
                    discoveredFiles.push(name);
                    const fp = `${_viewersDir()}/${name}`;
                    try {
                        const file = await handle.getFile();
                        const text = await file.text();
                        window.registry.files[fp] = text;
                        window.registry.meta[fp] = { kind: 'file', size: text.length, isBinary: false, handle };
                    } catch (_) {}
                }
            }
        } catch (_) {}
    }

    // Ensure disk viewer files already in registry.meta have their source loaded into registry.files
    for (const name of discoveredFiles) {
        const fp = `${_viewersDir()}/${name}`;
        if (window.registry && window.registry.files[fp] === undefined && typeof window.readFileContent === 'function') {
            try {
                const text = await window.readFileContent(fp, { fromDisk: true });
                if (typeof text === 'string' && text) {
                    window.registry.files[fp] = text;
                }
            } catch (_) {}
        }
    }

    let needsDiskWrite = false;
    if (manifest && typeof manifest === 'object' && !Array.isArray(manifest)) {
        manifest = {
            version: manifest.version || 1,
            enabled: { ...(manifest.enabled || {}) },
            locks: { ...(manifest.locks || {}) },
            settings: { ...(manifest.settings || {}) },
            customViewers: Array.isArray(manifest.customViewers) ? manifest.customViewers : []
        };
    } else {
        manifest = { ...defaults, enabled: {}, locks: {}, settings: {}, customViewers: [] };
        if (discoveredFiles.length > 0) needsDiskWrite = true;
    }

    const knownFiles = new Set(manifest.customViewers.map(v => v.file || viewerFilePath(v.id)));
    for (const name of discoveredFiles) {
        const fp = `${_viewersDir()}/${name}`;
        const id = deriveViewerIdFromFile(name, window.registry?.files?.[fp] || '');
        if (!knownFiles.has(fp)) {
            manifest.customViewers.push({ id, file: fp });
            if (manifest.enabled[id] === undefined) manifest.enabled[id] = true;
            if (manifest.locks[id] === undefined) manifest.locks[id] = false;
            knownFiles.add(fp);
            needsDiskWrite = true;
        }
    }

    setWorkspaceViewersConfig(manifest);
    saveWorkspaceViewersState(wsKey, manifest, needsDiskWrite);
    registerViewersVirtualFiles();
    return manifest;
}

// --- CRUD ---
function createViewerFile(id, sourceOverride) {
    if (!id || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(id)) {
        return { ok: false, error: 'Viewer ID must be letters, numbers, or underscore, and cannot start with a number.' };
    }
    if (viewerRegistry[id]) {
        return { ok: false, error: `A viewer with ID "${id}" already exists.` };
    }
    let source = sourceOverride;
    if (typeof source !== 'string' || !source.trim()) {
        source = (window.newViewerDefaultSource || '').replace(/id:\s*"my_viewer"/, `id: "${id}"`);
    } else {
        const meta = parseViewerMeta(source);
        if (!meta || !meta.id) {
            const metaObj = {
                id,
                name: id,
                description: 'Custom filetype viewer.',
                icon: 'preview',
                color: 'var(--primary)',
                extensions: ['.txt'],
                mode: 'text',
                defaultView: 'viewer',
                capabilities: ['read']
            };
            const hasMount = /(?:^|\W)(?:async\s+)?function\s+mount\s*\(/.test(source);
            source = `// ${id} - filetype viewer plugin.\nconst VIEWER_META = ${JSON.stringify(metaObj, null, 4)};\n\n${source.trim()}\n`;
            if (!hasMount) {
                source += `\nasync function mount(root, api) {\n    root.textContent = await api.readText();\n}\n`;
            }
        } else if (meta.id !== id) {
            source = source.replace(/(VIEWER_META\s*=\s*\{[\s\S]*?id\s*:\s*)(["'`])([\s\S]*?)\2/, `$1$2${id}$2`);
        }
    }

    const fp = viewerFilePath(id);
    window.registry.files[fp] = source;
    window.registry.meta[fp] = { kind: 'file', size: source.length, isBinary: false, virtual: true };
    persistViewerFile(id, source);
    unmarkViewerDeleted(id);

    const cfg = getWorkspaceViewersConfig();
    if (!Array.isArray(cfg.customViewers)) cfg.customViewers = [];
    const existing = cfg.customViewers.find(v => v.id === id);
    if (existing) {
        existing.file = fp;
    } else {
        cfg.customViewers.push({ id, file: fp });
    }
    if (!cfg.enabled) cfg.enabled = {};
    cfg.enabled[id] = true;
    if (!cfg.locks) cfg.locks = {};
    if (cfg.locks[id] === undefined) cfg.locks[id] = false;
    saveWorkspaceViewersState(getWorkspaceViewersKey(), cfg);

    rebuildViewerRegistryFromFiles();
    return { ok: true, path: fp };
}

async function deleteViewerFile(id) {
    const viewer = viewerRegistry[id] || Object.values(viewerRegistry).find(v => v.fileName === id);
    if (!viewer) return false;

    const viewerId = viewer.id;
    const fileKey = viewer.fileName || viewerId;
    const fp = viewerFilePath(fileKey);

    if (window.viewerHost && typeof window.viewerHost.closeByViewerId === 'function') {
        window.viewerHost.closeByViewerId(viewerId);
    }

    delete window.registry.files[fp];
    delete window.registry.meta[fp];
    forgetPersistedViewerFile(viewerId);
    forgetGithubViewer(viewerId);
    forgetGithubViewer(fileKey);
    markViewerDeleted(viewerId);
    if (fileKey !== viewerId) {
        forgetPersistedViewerFile(fileKey);
        markViewerDeleted(fileKey);
    }

    const cfg = getWorkspaceViewersConfig();
    if (Array.isArray(cfg.customViewers)) {
        cfg.customViewers = cfg.customViewers.filter(v => v.id !== viewerId && v.id !== fileKey);
    }
    if (cfg.enabled) { delete cfg.enabled[viewerId]; delete cfg.enabled[fileKey]; }
    if (cfg.locks) { delete cfg.locks[viewerId]; delete cfg.locks[fileKey]; }
    if (cfg.settings) { delete cfg.settings[viewerId]; delete cfg.settings[fileKey]; }
    saveWorkspaceViewersState(getWorkspaceViewersKey(), cfg);

    if (window.rootHandle) {
        if (window.isWorkspaceReadOnly?.()) throw new Error('Workspace is read-only');
        try {
            const parts = fp.split('/').filter(Boolean);
            const targetName = parts.pop();
            let parentHandle = window.rootHandle;
            for (const p of parts) {
                parentHandle = await parentHandle.getDirectoryHandle(p);
            }
            await parentHandle.removeEntry(targetName);
        } catch (_) {}
    }

    rebuildViewerRegistryFromFiles();
    return true;
}

function setViewerEnabled(id, enabled) {
    const isOn = !!enabled;
    const cfg = getWorkspaceViewersConfig();
    if (!cfg.enabled) cfg.enabled = {};
    cfg.enabled[id] = isOn;
    saveWorkspaceViewersState(getWorkspaceViewersKey(), cfg);

    if (viewerRegistry[id]) viewerRegistry[id].enabled = isOn;

    if (!isOn && window.viewerHost && typeof window.viewerHost.closeByViewerId === 'function') {
        window.viewerHost.closeByViewerId(id);
    }
    if (window.state && window.state.activeTab && window.state.activeTab !== 'chat' && !window.state.activeTab.startsWith('filediff:')) {
        if (typeof window.switchTab === 'function') {
            window.switchTab(window.state.activeTab, { keepFocus: true });
        }
    }
    if (typeof window.renderExplorerTree === 'function') window.renderExplorerTree();
}

function setViewerLocked(id, locked) {
    const isLocked = !!locked;
    const cfg = getWorkspaceViewersConfig();
    if (!cfg.locks) cfg.locks = {};
    cfg.locks[id] = isLocked;
    saveWorkspaceViewersState(getWorkspaceViewersKey(), cfg);
    if (viewerRegistry[id]) viewerRegistry[id].locked = isLocked;
}

function isViewerLocked(id) {
    const v = viewerRegistry[id] || Object.values(viewerRegistry).find(x => x.fileName === id);
    return !!(v && v.locked);
}

function getViewerSettingValue(viewerId, key) {
    const cfg = getWorkspaceViewersConfig();
    if (cfg && cfg.settings && cfg.settings[viewerId] && cfg.settings[viewerId][key] !== undefined) {
        return cfg.settings[viewerId][key];
    }
    const viewer = viewerRegistry[viewerId];
    if (!viewer) return undefined;
    if (viewer.settingsValues && viewer.settingsValues[key] !== undefined) return viewer.settingsValues[key];
    const def = (viewer.settings || []).find(s => s.key === key);
    return def ? def.default : undefined;
}

function setViewerSettingValue(viewerId, key, val) {
    const viewer = viewerRegistry[viewerId];
    if (!viewer) return;
    const def = (viewer.settings || []).find(s => s.key === key);
    const coerced = (def && typeof window.coerceToolSettingValue === 'function')
        ? window.coerceToolSettingValue(def, val)
        : val;
    if (!viewer.settingsValues) viewer.settingsValues = {};
    viewer.settingsValues[key] = coerced;

    const cfg = getWorkspaceViewersConfig();
    if (!cfg.settings) cfg.settings = {};
    if (!cfg.settings[viewerId]) cfg.settings[viewerId] = {};
    cfg.settings[viewerId][key] = coerced;
    saveWorkspaceViewersState(getWorkspaceViewersKey(), cfg);

    if (window.viewerHost && typeof window.viewerHost.notifySettingsChanged === 'function') {
        window.viewerHost.notifySettingsChanged(viewerId);
    }
}

// --- Matching logic ---
function _viewerGlobToRegex(glob) {
    let re = '^';
    for (let i = 0; i < glob.length; i++) {
        const ch = glob[i];
        if (ch === '*') {
            if (glob[i + 1] === '*') {
                if (glob[i + 2] === '/') {
                    re += '(?:.*/)?';
                    i += 2;
                } else {
                    re += '.*';
                    i += 1;
                }
            } else {
                re += '[^/]*';
            }
        } else if (ch === '?') {
            re += '[^/]';
        } else if ('\\^$.|+()[]{}'.includes(ch)) {
            re += '\\' + ch;
        } else {
            re += ch;
        }
    }
    re += '$';
    return new RegExp(re, 'i');
}

function viewerMatchesFile(viewer, filepath, opts = {}) {
    if (!viewer || viewer.error || !viewer.enabled) return false;
    if (!filepath || typeof filepath !== 'string') return false;
    if (filepath === 'chat' || filepath.startsWith('filediff:') || filepath.startsWith('attachment:')) return false;
    if (typeof window.isViewerFilePath === 'function' && window.isViewerFilePath(filepath)) return false;

    const normPath = filepath.replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/^\/+/, '');
    const lowerPath = normPath.toLowerCase();

    if (opts.mode && viewer.mode !== 'any' && viewer.mode !== opts.mode) return false;

    const hasExt = Array.isArray(viewer.extensions) && viewer.extensions.length > 0;
    const hasPath = Array.isArray(viewer.pathPatterns) && viewer.pathPatterns.length > 0;
    const hasContent = typeof viewer.contentPattern === 'string' && viewer.contentPattern.length > 0;
    if (!hasExt && !hasPath && !hasContent) return false;

    if (hasExt) {
        const matchedExt = viewer.extensions.some(ext => lowerPath.endsWith(ext));
        if (!matchedExt) return false;
    }

    if (hasPath) {
        const matchedPath = viewer.pathPatterns.some(pat => {
            try { return _viewerGlobToRegex(pat).test(normPath); } catch (_) { return false; }
        });
        if (!matchedPath) return false;
    }

    if (hasContent) {
        if (typeof opts.sampleText !== 'string') {
            return !!opts.allowMissingContent;
        }
        try {
            const re = new RegExp(viewer.contentPattern, 'i');
            if (!re.test(opts.sampleText.slice(0, 4096))) return false;
        } catch (_) {
            return false;
        }
    }

    return true;
}

function getAllViewers() {
    return Object.values(viewerRegistry);
}

function getViewerById(id) {
    return viewerRegistry[id] || null;
}

function getMatchingFileTypeViewers(filepath, opts = {}) {
    return getAllViewers()
        .filter(v => viewerMatchesFile(v, filepath, opts))
        .sort((a, b) => {
            // Prefer non-manual viewers first, then alphabetical by name
            const aManual = a.defaultView === 'manual' ? 1 : 0;
            const bManual = b.defaultView === 'manual' ? 1 : 0;
            if (aManual !== bManual) return aManual - bManual;
            return a.name.localeCompare(b.name);
        });
}

function getPrimaryFileTypeViewer(filepath, opts = {}) {
    const matches = getMatchingFileTypeViewers(filepath, opts);
    if (!matches.length) return null;
    if (opts.includeManual) return matches[0];
    return matches.find(v => v.defaultView !== 'manual') || null;
}

// --- AST_EXPORTS_START ---
window.viewerRegistry = viewerRegistry;
window.viewerFilePath = viewerFilePath;
window.getWorkspaceViewersKey = getWorkspaceViewersKey;
window.loadWorkspaceViewersState = loadWorkspaceViewersState;
window.getWorkspaceViewersConfig = getWorkspaceViewersConfig;
window.setWorkspaceViewersConfig = setWorkspaceViewersConfig;
window.saveWorkspaceViewersState = saveWorkspaceViewersState;
window.registerViewersVirtualFile = registerViewersVirtualFile;
window.registerViewersVirtualFiles = registerViewersVirtualFiles;
window.reconcileWorkspaceViewers = reconcileWorkspaceViewers;
window.resetViewerRegistry = resetViewerRegistry;
window.loadViewerFilesState = loadViewerFilesState;
window.saveViewerFilesState = saveViewerFilesState;
window.persistViewerFile = persistViewerFile;
window.forgetPersistedViewerFile = forgetPersistedViewerFile;
window.loadDeletedViewerNames = loadDeletedViewerNames;
window.markViewerDeleted = markViewerDeleted;
window.unmarkViewerDeleted = unmarkViewerDeleted;
window.wasViewerEverDeleted = wasViewerEverDeleted;
window.loadGithubViewerState = loadGithubViewerState;
window.saveGithubViewerState = saveGithubViewerState;
window.rememberGithubViewer = rememberGithubViewer;
window.forgetGithubViewer = forgetGithubViewer;
window.parseViewerMeta = parseViewerMeta;
window.extractViewerBody = extractViewerBody;
window.deriveViewerIdFromFile = deriveViewerIdFromFile;
window.rebuildViewerRegistryFromFiles = rebuildViewerRegistryFromFiles;
window.createViewerFile = createViewerFile;
window.deleteViewerFile = deleteViewerFile;
window.setViewerEnabled = setViewerEnabled;
window.setViewerLocked = setViewerLocked;
window.isViewerLocked = isViewerLocked;
window.getViewerSettingValue = getViewerSettingValue;
window.setViewerSettingValue = setViewerSettingValue;
window.viewerMatchesFile = viewerMatchesFile;
window.getAllViewers = getAllViewers;
window.getViewerById = getViewerById;
window.getMatchingFileTypeViewers = getMatchingFileTypeViewers;
window.getPrimaryFileTypeViewer = getPrimaryFileTypeViewer;
// --- AST_EXPORTS_END ---
