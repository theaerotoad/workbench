function seedDefaultModels() {
    // Returns v2 providers (array). A model's `name` is its API id; `vision: true` enables image input and vision-only tools.
    // Runtime MODEL_PROVIDERS stays an array; the v2 envelope ({version, providers, defaults})
    // is only the persisted form (see modelsFileContent / normalizeOrMigrateModelsData).
    return [
        {
            id: newModelUuid(),
            provider: "Llama.cpp (local:8888)",
            url: "http://127.0.0.1:8888/v1",
            key: "",
            useProxy: false,
            defaults: {},
            models: [
                { name: "llama", uuid: newModelUuid(), type: 'llm', context_window: DEFAULT_CONTEXT_WINDOW, vision: false, params: { context_window: DEFAULT_CONTEXT_WINDOW, vision: false } }
            ]
        },
        {
            id: newModelUuid(),
            provider: "LM Studio (local:1234)",
            url: "http://127.0.0.1:1234/v1",
            key: "",
            useProxy: false,
            defaults: {},
            models: [
                { name: "local-model", uuid: newModelUuid(), type: 'llm', context_window: DEFAULT_CONTEXT_WINDOW, vision: false, params: { context_window: DEFAULT_CONTEXT_WINDOW, vision: false } }
            ]
        },
    ];
}

function _modelsEnvelope(providers, defaults) {
    return { version: MODELS_SCHEMA_VERSION, providers: Array.isArray(providers) ? providers : [], defaults: (defaults && typeof defaults === 'object' && !Array.isArray(defaults)) ? defaults : {} };
}

function _modelsLsKeyForSource(source) {
    if (typeof source === 'string' && source.startsWith('workspace-ls:')) return `models_${source.slice('workspace-ls:'.length)}`;
    return 'models_json';
}

// Raw (pre-fallback) stored selection key for a source; never uses the entries[0] fallback.
function _rawStoredSelectionKey(source) {
    try {
        if (typeof source === 'string' && source.startsWith('workspace-ls:')) {
            const v = localStorage.getItem(`selected_model_${source.slice('workspace-ls:'.length)}`);
            if (v) return v;
        }
        return localStorage.getItem('selected_model');
    } catch (_) { return null; }
}

// Pure normalizer: v1 bare array -> v2 providers/defaults; v2 -> normalized.
// Returns {providers, defaults, changed, fromVersion} or null when unrecognizable.
// Never mutates its input. `source` is only used to infer defaults.primary from the raw stored selection.
function normalizeOrMigrateModelsData(raw, source) {
    const isV2 = raw && typeof raw === 'object' && !Array.isArray(raw) && Array.isArray(raw.providers);
    if (isV2 && raw.version !== MODELS_SCHEMA_VERSION && raw.version !== undefined) return null;
    const fromVersion = Array.isArray(raw) ? 1 : (isV2 ? 2 : null);
    if (!fromVersion) return null;
    const rawProviders = Array.isArray(raw) ? raw : raw.providers;
    const rawDefaults = (isV2 && raw.defaults && typeof raw.defaults === 'object' && !Array.isArray(raw.defaults)) ? raw.defaults : {};
    // Structural validation (mirrors isValidProvidersShape, plus url for v1 parity with fs_core).
    if (!rawProviders.every(p => p && typeof p === 'object' && typeof p.provider === 'string' && Array.isArray(p.models) && p.models.every(m => m && typeof m === 'object' && typeof m.name === 'string'))) return null;
    let changed = fromVersion === 1;
    const seenUuids = new Set();
    const providers = rawProviders.map(p => {
        const np = { ...p };
        if (typeof np.id !== 'string' || !MODEL_UUID_RE.test(np.id)) { np.id = newModelUuid(); changed = true; }
        if (!np.defaults || typeof np.defaults !== 'object' || Array.isArray(np.defaults)) { np.defaults = {}; changed = true; }
        else np.defaults = { ...np.defaults };
        np.models = (p.models || []).map(m => {
            const nm = { ...m };
            if (typeof nm.uuid !== 'string' || !MODEL_UUID_RE.test(nm.uuid) || seenUuids.has(nm.uuid.toLowerCase())) {
                nm.uuid = newModelUuid(); changed = true;
            }
            seenUuids.add(nm.uuid.toLowerCase());
            if (!MODEL_TYPES.includes(nm.type)) { nm.type = 'llm'; changed = true; }
            if (!nm.params || typeof nm.params !== 'object' || Array.isArray(nm.params)) { nm.params = {}; changed = true; }
            else nm.params = { ...nm.params };
            if (nm.params.context_window === undefined && nm.context_window !== undefined) { nm.params.context_window = nm.context_window; changed = true; }
            if (nm.params.vision === undefined && nm.vision !== undefined) { nm.params.vision = nm.vision; changed = true; }
            return nm;
        });
        return np;
    });
    const defaults = { ...rawDefaults };
    const validUuids = new Set();
    providers.forEach(p => (p.models || []).forEach(m => validUuids.add(m.uuid.toLowerCase())));
    Object.keys(defaults).forEach(k => {
        if (typeof defaults[k] !== 'string' || !validUuids.has(defaults[k].toLowerCase())) { delete defaults[k]; changed = true; }
    });
    if (fromVersion === 1 && !defaults.primary) {
        const stored = _rawStoredSelectionKey(source);
        if (stored && stored.includes('::')) {
            const [pn, mn] = [stored.slice(0, stored.indexOf('::')), stored.slice(stored.indexOf('::') + 2)];
            const found = providers.some(p => p.provider === pn && (p.models || []).some(m => m.name === mn && m.type === 'llm'));
            if (found) {
                const hit = providers.find(p => p.provider === pn).models.find(m => m.name === mn);
                defaults.primary = hit.uuid;
            }
        }
    }
    return { providers, defaults, changed, fromVersion };
}

// Awaited one-time v1 backup into localStorage (never synced, never overwritten).
// Returns true on success or when a backup already exists; false when it could not be written.
async function stashModelsV1Backup(rawText) {
    try {
        if (localStorage.getItem('models_json_v1_backup')) return true;
        window.lsSafeSet('models_json_v1_backup', String(rawText));
        return !!localStorage.getItem('models_json_v1_backup');
    } catch (_) { return false; }
}

// Serializes the v2 envelope ({version, providers, defaults}) with one compact line per model.
function modelsFileContent(providers, defaults) {
    const env = _modelsEnvelope(providers === undefined ? MODEL_PROVIDERS : providers, defaults === undefined ? MODEL_DEFAULTS : defaults);
    const indentProvider = '  ';
    const indentModel = '    ';
    const indentModelBody = '      ';
    const compactModel = (m) => '{' + Object.keys(m).map(k => `${JSON.stringify(k)}: ${JSON.stringify(m[k])}`).join(', ') + '}';
    const providerLines = env.providers.map(p => {
        const modelLines = (p.models || []).map(m => indentModelBody + compactModel(m)).join(',\n');
        const otherKeys = Object.keys(p).filter(k => k !== 'models');
        const headerLines = otherKeys.map(k => `${indentModel}${JSON.stringify(k)}: ${JSON.stringify(p[k])}`).join(',\n');
        return `${indentProvider}{\n${headerLines},\n${indentModel}"models": [\n${modelLines}\n${indentModel}]\n${indentProvider}}`;
    }).join(',\n');
    return `{\n  "version": ${env.version},\n  "providers": [\n${providerLines}\n  ],\n  "defaults": ${JSON.stringify(env.defaults, null, 2).replace(/^/gm, '  ')}\n}\n`;
}

function registerModelsVirtualFile() {
    const text = modelsFileContent();
    registry.files[MODELS_FILE] = text;
    registry.meta[CUSTOM_TOOLS_DIR] = { kind: 'directory' };
    registry.meta[MODELS_FILE] = { kind: 'file', size: text.length, isBinary: false, virtual: true };
}

function newModelUuid() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
    const b = crypto.getRandomValues(new Uint8Array(16));
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    const h = Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

// Assigns a UUID to every model/provider that lacks a valid, unique one. Returns true if anything changed.
function ensureModelUuids() {
    if (!Array.isArray(MODEL_PROVIDERS)) return false;
    const seen = new Set();
    let changed = false;
    MODEL_PROVIDERS.forEach(p => {
        if (typeof p.id !== 'string' || !MODEL_UUID_RE.test(p.id)) { p.id = newModelUuid(); changed = true; }
        (p.models || []).forEach(m => {
            let id = (typeof m.uuid === 'string' && MODEL_UUID_RE.test(m.uuid)) ? m.uuid.toLowerCase() : '';
            if (!id || seen.has(id)) id = newModelUuid();
            if (m.uuid !== id) { m.uuid = id; changed = true; }
            seen.add(id);
        });
    });
    return changed;
}

// Single registry setter: sets lexical + window globals together, refreshes derived UI.
// Never writes storage; persistence is explicit (persistModelsToSource / saveModels).
function applyModelRegistry(providers, defaults) {
    const norm = normalizeOrMigrateModelsData({ version: MODELS_SCHEMA_VERSION, providers, defaults }, 'global-ls');
    if (!norm) return false;
    MODEL_PROVIDERS = norm.providers;
    MODEL_DEFAULTS = norm.defaults;
    window.MODEL_PROVIDERS = MODEL_PROVIDERS;
    window.MODEL_DEFAULTS = MODEL_DEFAULTS;
    registerModelsVirtualFile();
    if (typeof renderModelDropdown === 'function') renderModelDropdown();
    return true;
}

// Persist the current registry to one source only. Returns false if the source is unwritable.
function persistModelsToSource(source) {
    ensureModelUuids();
    const text = JSON.stringify(_modelsEnvelope(MODEL_PROVIDERS, MODEL_DEFAULTS));
    if (source === 'disk') {
        return writeAgentFileToDiskAsync ? writeAgentFileToDiskAsync(MODELS_FILE, modelsFileContent()) : Promise.resolve(false);
    }
    const key = _modelsLsKeyForSource(source);
    window.lsSafeSet(key, text);
    return Promise.resolve(!!localStorage.getItem(key));
}

// Adopt raw text from a source: normalize/migrate, apply, and persist back only to that source
// when changed. On v1 migration, stash an awaited LS backup first; abort the source write on failure.
async function adoptModelsFromText(rawText, source) {
    let parsed;
    try { parsed = JSON.parse(rawText); } catch (_) { return null; }
    const norm = normalizeOrMigrateModelsData(parsed, source);
    if (!norm) return null;
    if (norm.fromVersion === 1 && !(await stashModelsV1Backup(rawText))) return null;
    applyModelRegistry(norm.providers, norm.defaults);
    if (norm.changed) {
        if (source === 'disk') {
            if (typeof writeAgentFileToDiskAsync === 'function' && !(await writeAgentFileToDiskAsync(MODELS_FILE, modelsFileContent()))) return null;
        } else {
            window.lsSafeSet(_modelsLsKeyForSource(source), JSON.stringify(_modelsEnvelope(MODEL_PROVIDERS, MODEL_DEFAULTS)));
        }
    }
    return norm;
}

async function reloadModelsFromStorage() {
    let raw = null, source = 'global-ls';
    if (typeof rootHandle !== 'undefined' && rootHandle && rootHandle.isWebDAV && typeof wsStorageName === 'function') {
        const wsKey = wsStorageName(rootHandle);
        if (wsKey && localStorage.getItem(`models_${wsKey}`)) { raw = localStorage.getItem(`models_${wsKey}`); source = `workspace-ls:${wsKey}`; }
    }
    if (!raw) raw = localStorage.getItem('models_json');
    if (raw) await adoptModelsFromText(raw, source);
    registerModelsVirtualFile();
    renderModelDropdown();
}

function saveModels() {
    // Stale-tab guard: re-adopt a newer stored revision before overwriting it.
    try {
        const storedRev = parseInt(localStorage.getItem('models_revision') || '0', 10) || 0;
        if (window._modelsRevision !== undefined && storedRev > (window._modelsRevision || 0)) {
            const stored = localStorage.getItem('models_json');
            if (stored) { const n = normalizeOrMigrateModelsData(JSON.parse(stored), 'global-ls'); if (n) { MODEL_PROVIDERS = n.providers; MODEL_DEFAULTS = n.defaults; window.MODEL_PROVIDERS = MODEL_PROVIDERS; window.MODEL_DEFAULTS = MODEL_DEFAULTS; } }
        }
    } catch (_) {}
    ensureModelUuids();
    window._modelsRevision = (window._modelsRevision || 0) + 1;
    window.lsSafeSet('models_revision', String(window._modelsRevision));
    window.lsSafeSet('models_json', JSON.stringify(_modelsEnvelope(MODEL_PROVIDERS, MODEL_DEFAULTS)));
    if (typeof rootHandle !== 'undefined' && rootHandle && rootHandle.isWebDAV && typeof wsStorageName === 'function') {
        const wsKey = wsStorageName(rootHandle);
        if (wsKey) window.lsSafeSet(`models_${wsKey}`, JSON.stringify(_modelsEnvelope(MODEL_PROVIDERS, MODEL_DEFAULTS)));
    }
    registerModelsVirtualFile();
    writeAgentFileToDisk(MODELS_FILE, modelsFileContent());
}

// Pure structural predicate: accepts v1 bare arrays and v2 envelopes. Never normalizes.
function isValidProvidersShape(data) {
    const providers = Array.isArray(data) ? data : (data && typeof data === 'object' && !Array.isArray(data) ? data.providers : null);
    return Array.isArray(providers) && providers.every(p =>
        p && typeof p === 'object' &&
        typeof p.provider === 'string' &&
        Array.isArray(p.models) &&
        p.models.every(m => m && typeof m === 'object' && typeof m.name === 'string')
    );
}

// Vision is opt-in: only `true` (or "true"/"1"/"yes" strings from hand-edited JSON) enables it.
function normalizeVisionFlag(v) {
    if (v === true) return true;
    if (typeof v === 'string') return ['true', '1', 'yes'].includes(v.trim().toLowerCase());
    return false;
}

// Null-aware pick: explicit false/0/'' override; only null/undefined inherits.
function _pickParam(modelParams, providerDefaults, key) {
    if (modelParams && modelParams[key] !== undefined && modelParams[key] !== null) return modelParams[key];
    if (providerDefaults && providerDefaults[key] !== undefined && providerDefaults[key] !== null) return providerDefaults[key];
    return undefined;
}

// Resolve effective params for a registry model entry (provider + model object).
// Returns host-side and wire fields; callers must not re-implement inheritance.
function resolveModelParams(entry) {
    const p = entry && entry._provider ? entry._provider : null;
    const m = entry && entry._model ? entry._model : null;
    const mp = (m && m.params && typeof m.params === 'object') ? m.params : {};
    const pd = (p && p.defaults && typeof p.defaults === 'object') ? p.defaults : {};
    const cwRaw = _pickParam(mp, pd, 'context_window');
    const cw = parseContextWindowValue(cwRaw);
    const visionRaw = _pickParam(mp, pd, 'vision');
    const maxReq = _pickParam(mp, pd, 'maxRequestChars');
    return {
        context_window: cw >= 4096 ? cw : DEFAULT_CONTEXT_WINDOW,
        vision: visionRaw !== undefined ? normalizeVisionFlag(visionRaw) : normalizeVisionFlag(m ? m.vision : undefined),
        temperature: _pickParam(mp, pd, 'temperature'),
        maxOutputTokens: _pickParam(mp, pd, 'maxOutputTokens'),
        maxCompletionTokens: _pickParam(mp, pd, 'maxCompletionTokens'),
        topP: _pickParam(mp, pd, 'topP'),
        frequencyPenalty: _pickParam(mp, pd, 'frequencyPenalty'),
        presencePenalty: _pickParam(mp, pd, 'presencePenalty'),
        stopSequences: _pickParam(mp, pd, 'stopSequences'),
        seed: _pickParam(mp, pd, 'seed'),
        reasoningEffort: _pickParam(mp, pd, 'reasoningEffort'),
        extraBody: _pickParam(mp, pd, 'extraBody'),
        maxRequestChars: (typeof maxReq === 'number' && maxReq > 0) ? maxReq : undefined,
        timeoutMs: _pickParam(mp, pd, 'timeoutMs'),
        maxRetries: _pickParam(mp, pd, 'maxRetries'),
        customHeaders: _pickParam(mp, pd, 'customHeaders')
    };
}

function getDefaultModel(role) {
    const roleDef = MODEL_ROLES.find(r => r.key === role);
    const uuid = MODEL_DEFAULTS && MODEL_DEFAULTS[role];
    if (!uuid || !roleDef) return null;
    const entry = findModelEntryById(uuid);
    return entry && roleDef.allowedTypes.includes(entry.type) ? entry : null;
}

function setDefaultModel(role, uuid) {
    if (!MODEL_ROLES.find(r => r.key === role)) return false;
    if (!uuid) { delete MODEL_DEFAULTS[role]; window.MODEL_DEFAULTS = MODEL_DEFAULTS; saveModels(); return true; }
    const entry = findModelEntryById(uuid);
    if (!entry || !MODEL_ROLES.find(r => r.key === role).allowedTypes.includes(entry.type)) return false;
    MODEL_DEFAULTS[role] = entry.uuid; window.MODEL_DEFAULTS = MODEL_DEFAULTS; saveModels(); return true;
}

function getModelRole(uuid) {
    if (!uuid) return null;
    for (const r of MODEL_ROLES) { if (MODEL_DEFAULTS && MODEL_DEFAULTS[r.key] && String(MODEL_DEFAULTS[r.key]).toLowerCase() === String(uuid).toLowerCase()) return r.key; }
    return null;
}

function getChatModelEntries() { return getAllModelEntries({ types: ['llm'] }); }

// Flattens providers into model entries, keyed by (providerName, modelName).
function getAllModelEntries(opts) {
    const out = [];
    if (!Array.isArray(MODEL_PROVIDERS)) return out;
    const types = opts && Array.isArray(opts.types) ? opts.types : null;
    MODEL_PROVIDERS.forEach(p => {
        (p.models || []).forEach(m => {
            const type = MODEL_TYPES.includes(m.type) ? m.type : 'llm';
            if (types && !types.includes(type)) return;
            const rawName = m.name || '';
            const uuid = (typeof m.uuid === 'string' ? m.uuid.toLowerCase() : '');
            const entry = {
                id: uuid || `${p.provider || ''}::${rawName}`,
                uuid: uuid,
                providerName: p.provider || 'Unknown provider',
                providerId: p.id || '',
                name: rawName,
                displayName: m.displayName || shortenModelName(rawName),
                url: p.url || '',
                key: p.key || '',
                type,
                params: (m.params && typeof m.params === 'object') ? m.params : {},
                useProxy: !!p.useProxy,
                _provider: p, _model: m
            };
            const resolved = resolveModelParams(entry);
            entry.contextWindow = resolved.context_window;
            entry.vision = resolved.vision;
            entry.resolvedParams = resolved;
            out.push(entry);
        });
    });
    return out;
}

const _modelsEndpointCache = (typeof window._modelsEndpointCache !== 'undefined') ? window._modelsEndpointCache : (window._modelsEndpointCache = {});

function findModelEntry(providerName, modelName) {
    return getAllModelEntries().find(e => e.providerName === providerName && e.name === modelName) || null;
}

// Flexible matcher that handles exact match, case-insensitivity, displayName, shortened model
// filename, or partial provider name (e.g. host:port matching).
function findModelEntryFlexible(providerName, modelName) {
    if (!providerName && !modelName) return null;
    const all = getAllModelEntries();
    if (!all.length) return null;

    const pNorm = (providerName || '').trim().toLowerCase();
    const mNorm = (modelName || '').trim().toLowerCase();

    // 1. Exact match
    let match = all.find(e => e.providerName === providerName && e.name === modelName);
    if (match) return match;

    // 2. Case-insensitive match on both
    if (pNorm && mNorm) {
        match = all.find(e => e.providerName.toLowerCase() === pNorm && e.name.toLowerCase() === mNorm);
        if (match) return match;
    }

    // 3. Match provider and shortened model name (displayName is a label only, never identity)
    if (pNorm && mNorm) {
        match = all.find(e => {
            const pMatch = e.providerName.toLowerCase() === pNorm;
            const sNorm = shortenModelName(e.name).toLowerCase();
            return pMatch && sNorm === mNorm;
        });
        if (match) return match;
    }

    // 4. Loose provider match (substring / URL) with model match
    if (pNorm && mNorm) {
        match = all.find(e => {
            const pMatch = e.providerName.toLowerCase().includes(pNorm) || pNorm.includes(e.providerName.toLowerCase()) || (e.url && pNorm.includes(e.url.toLowerCase()));
            const mMatch = e.name.toLowerCase() === mNorm || shortenModelName(e.name).toLowerCase() === mNorm;
            return pMatch && mMatch;
        });
        if (match) return match;
    }

    // 5. UUID or id match
    if (mNorm) {
        match = findModelEntryById(modelName);
        if (match) return match;
    }

    // 6. Model name match across any provider
    if (mNorm) {
        match = all.find(e => e.name.toLowerCase() === mNorm || shortenModelName(e.name).toLowerCase() === mNorm);
        if (match) return match;
    }

    // 7. Provider match fallback (first model of matching provider)
    if (pNorm) {
        match = all.find(e => e.providerName.toLowerCase() === pNorm || e.providerName.toLowerCase().includes(pNorm) || pNorm.includes(e.providerName.toLowerCase()));
        if (match) return match;
    }

    return null;
}

// Resolves a model UUID to its entry. Also accepts the legacy 'Provider::model' id or raw model name so tool settings
// saved before UUIDs existed keep working.
function findModelEntryById(id) {
    const s = String(id || '').trim();
    if (!s) return null;
    const all = getAllModelEntries();
    const byUuid = all.find(e => e.uuid && e.uuid === s.toLowerCase());
    if (byUuid) return byUuid;
    const byId = all.find(e => e.id && e.id.toLowerCase() === s.toLowerCase());
    if (byId) return byId;
    const byName = all.find(e => e.name && e.name.toLowerCase() === s.toLowerCase());
    if (byName) return byName;
    const i = s.indexOf('::');
    if (i === -1) return null;
    return all.find(e => e.providerName === s.slice(0, i) && e.name === s.slice(i + 2)) || null;
}

function getSelectedModelKey() {
    let stored = null;
    if (typeof rootHandle !== 'undefined' && rootHandle && rootHandle.isWebDAV && typeof wsStorageName === 'function') {
        const wsKey = wsStorageName(rootHandle);
        if (wsKey) stored = localStorage.getItem(`selected_model_${wsKey}`);
    }
    if (!stored) {
        stored = localStorage.getItem('selected_model');
    }
    if (stored) {
        const sepIdx = stored.indexOf('::');
        if (sepIdx !== -1) {
            const providerName = stored.slice(0, sepIdx);
            const modelName = stored.slice(sepIdx + 2);
            const found = findModelEntry(providerName, modelName);
            if (found) return { providerName: found.providerName, modelName: found.name };
        }
    }
    const chatEntries = getChatModelEntries();
    return chatEntries.length ? { providerName: chatEntries[0].providerName, modelName: chatEntries[0].name } : null;
}

function setSelectedModel(providerName, modelName) {
    const entry = findModelEntryFlexible(providerName, modelName);
    if (!entry) return;
    const val = `${entry.providerName}::${entry.name}`;
    window.lsSafeSet('selected_model', val);
    if (typeof rootHandle !== 'undefined' && rootHandle && rootHandle.isWebDAV && typeof wsStorageName === 'function') {
        const wsKey = wsStorageName(rootHandle);
        if (wsKey) window.lsSafeSet(`selected_model_${wsKey}`, val);
    }
    if (typeof state !== 'undefined' && state && state.activeSessionId && state.sessions && state.sessions[state.activeSessionId]) {
        state.sessions[state.activeSessionId].selectedModel = { providerName: entry.providerName, modelName: entry.name };
    }
    renderModelDropdown();
}

function renderModelDropdown() {
    const nameEl = document.getElementById('msb-name');
    const providerEl = document.getElementById('msb-provider');
    if (!nameEl || !providerEl) return;
    const sel = getSelectedModelKey();
    const entry = sel && findModelEntryFlexible(sel.providerName, sel.modelName);
    nameEl.textContent = entry ? (entry.displayName || shortenModelName(entry.name)) : 'No model';
    providerEl.textContent = entry ? entry.providerName : '';

    const btn = document.getElementById('model-select-btn');
    if (btn && entry) {
        btn.setAttribute('data-provider-name', entry.providerName);
        btn.setAttribute('data-model-name', entry.name);
        btn.title = `${entry.name} (${entry.providerName}) — ${entry.url || 'No URL'}`;
    }

    if (typeof _modelSelectState !== 'undefined' && _modelSelectState.visible) renderModelSelectList();
    applyVisionCapabilityToUI();
}

// --- Reasoning effort (thinking level) ---
const REASONING_EFFORTS = ['Default', 'Off', 'Minimal', 'Low', 'Medium', 'High', 'Max'];

// Per-workspace persisted thinking level. Same keying as the model selection:
// a plain `reasoning_effort` fallback plus `reasoning_effort_<wsKey>` for WebDAV workspaces.
function getReasoningEffort() {
    let stored = null;
    if (typeof rootHandle !== 'undefined' && rootHandle && rootHandle.isWebDAV && typeof wsStorageName === 'function') {
        const wsKey = wsStorageName(rootHandle);
        if (wsKey) stored = localStorage.getItem(`reasoning_effort_${wsKey}`);
    }
    if (!stored) stored = localStorage.getItem('reasoning_effort');
    if (REASONING_EFFORTS.includes(stored)) return stored;
    // Also accept discovered levels (e.g. "xhigh") if the active model's capability
    // list includes them, matching case-insensitively. (Uses the primitive lookup,
    // NOT getCurrentModelInfo — which itself calls getReasoningEffort.)
    let activeModel = null;
    try {
        const sel = getSelectedModelKey();
        activeModel = sel ? findModelEntryFlexible(sel.providerName, sel.modelName) : null;
    } catch (_) {}
    const supported = activeModel ? getSupportedEfforts(activeModel.providerName, activeModel.name) : null;
    const norm = typeof stored === 'string' ? stored.trim().toLowerCase() : '';
    if (supported && supported.includes(norm)) {
        return norm.charAt(0).toUpperCase() + norm.slice(1);
    }
    return 'Default';
}

function setReasoningEffort(value) {
    const valid = REASONING_EFFORTS.includes(value)
        || (typeof getEffortOptions === 'function' && getEffortOptions().options.some(o => o.value === value && o.available));
    if (!valid) value = 'Default';
    window.lsSafeSet('reasoning_effort', value);
    if (typeof rootHandle !== 'undefined' && rootHandle && rootHandle.isWebDAV && typeof wsStorageName === 'function') {
        const wsKey = wsStorageName(rootHandle);
        if (wsKey) window.lsSafeSet(`reasoning_effort_${wsKey}`, value);
    }
}

// Wire value for the request body: 'Default' sends nothing, otherwise the lowercase value ('' also means omit).
function getReasoningEffortWireValue() {
    const v = getReasoningEffort();
    return v === 'Default' ? '' : v.toLowerCase();
}

// Known per-model capability lists, learned from "supported levels: ..." errors.
// localStorage `reasoning_effort_caps`: { "Provider::model": ["low","medium","xhigh"] }
const EFFORT_RANKS = { off: 0, minimal: 1, low: 2, medium: 3, high: 4, xhigh: 5, max: 6 };

function getEffortCaps() {
    try {
        const raw = localStorage.getItem('reasoning_effort_caps');
        const obj = raw ? JSON.parse(raw) : {};
        return (obj && typeof obj === 'object') ? obj : {};
    } catch (e) { return {}; }
}

// Tolerant context_window parser: accepts "512000", "512,000", "512k"/"512K",
// "1.5m"/"1.5M". Returns 0 for blank/invalid so callers can reject it instead
// of silently substituting DEFAULT_CONTEXT_WINDOW (bare parseInt made "512k"
// collapse to 512).
function parseContextWindowValue(raw) {
    if (typeof raw === 'number') return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
    if (typeof raw !== 'string') return 0;
    const m = raw.trim().replace(/,/g, '').match(/^(\d+(?:\.\d+)?)\s*([kKmM])?$/);
    if (!m) return 0;
    const mult = m[2] ? (m[2].toLowerCase() === 'k' ? 1000 : 1000000) : 1;
    const n = Math.floor(parseFloat(m[1]) * mult);
    return n > 0 ? n : 0;
}
window.parseContextWindowValue = parseContextWindowValue;

function getRequestCharCaps() {
    try { const raw = localStorage.getItem('request_char_limits'); const obj = raw ? JSON.parse(raw) : {}; return obj && typeof obj === 'object' ? obj : {}; } catch (_) { return {}; }
}
function getLearnedRequestCharLimit(providerName, modelName) { return getRequestCharCaps()[`${providerName || ''}::${modelName || ''}`] || 0; }
function setLearnedRequestCharLimit(providerName, modelName, n) { const caps = getRequestCharCaps(); caps[`${providerName || ''}::${modelName || ''}`] = n; window.lsSafeSet('request_char_limits', JSON.stringify(caps)); }
function getRequestCharLimit(providerName, modelName) {
    const entry = findModelEntry(providerName, modelName);
    let configured = (entry && entry.resolvedParams && entry.resolvedParams.maxRequestChars) || 0;
    if (!configured) configured = parseInt(AppConfig.get('max-request-chars', '10000000'), 10) || 0;
    const learned = getLearnedRequestCharLimit(providerName, modelName);
    return learned ? Math.min(configured, Math.floor(learned * 0.95)) : configured;
}

function getSupportedEfforts(providerName, modelName) {
    const list = getEffortCaps()[`${providerName || ''}::${modelName || ''}`];
    return Array.isArray(list) && list.length ? list : null;
}

function setSupportedEfforts(providerName, modelName, levels) {
    const caps = getEffortCaps();
    caps[`${providerName || ''}::${modelName || ''}`] = levels;
    window.lsSafeSet('reasoning_effort_caps', JSON.stringify(caps));
}

function clearSupportedEfforts(providerName, modelName) {
    const caps = getEffortCaps();
    const key = `${providerName || ''}::${modelName || ''}`;
    if (key in caps) {
        delete caps[key];
        window.lsSafeSet('reasoning_effort_caps', JSON.stringify(caps));
        return true;
    }
    return false;
}

// Dropdown options for the active model: the base list plus any discovered levels,
// each flagged available per the model's known capability list.
// Rejected sampling params per model (learned from 400s). Local-only.
function getRejectedParams() { try { const o = JSON.parse(localStorage.getItem('model_rejected_params') || '{}'); return o && typeof o === 'object' ? o : {}; } catch (_) { return {}; } }
function markParamsRejected(providerName, modelName, keys) {
    const all = getRejectedParams(); const k = `${providerName || ''}::${modelName || ''}`;
    all[k] = [...new Set([...(all[k] || []), ...keys])];
    window.lsSafeSet('model_rejected_params', JSON.stringify(all));
}
function clearRejectedParams(providerName, modelName) { const all = getRejectedParams(); delete all[`${providerName || ''}::${modelName || ''}`]; window.lsSafeSet('model_rejected_params', JSON.stringify(all)); }

// Merge resolved model params into a chat request body. Allow-listed wire keys only;
// stream/stream_options/model/messages/tools/tool_choice are reserved and never set here.
// Wire value for a thinking level: 'Default'/blank -> '', otherwise lowercase.
function _effortWireFromValue(v) {
    if (typeof v !== 'string') return '';
    const norm = v.trim().toLowerCase();
    return norm && norm !== 'default' ? norm : '';
}
// Display value ('Default' or e.g. 'High'/'Xhigh') for a thinking level.
function _effortDisplayFromValue(v) {
    if (typeof v !== 'string' || !v.trim() || v.trim().toLowerCase() === 'default') return 'Default';
    const norm = v.trim().toLowerCase();
    return norm.charAt(0).toUpperCase() + norm.slice(1);
}
function _clampEffortWire(wire, providerName, modelName) {
    if (!wire || typeof getSupportedEfforts !== 'function') return wire;
    const supported = getSupportedEfforts(providerName, modelName);
    if (Array.isArray(supported) && supported.length) {
        if (supported.includes(wire)) return wire;
        return (typeof closestSupportedEffort === 'function' ? closestSupportedEffort(wire, supported) : null) || '';
    }
    return wire;
}
// Single source of truth for the thinking level sent on the wire.
// Precedence: explicit per-call override -> per-model resolved
// params.reasoningEffort (model, then provider defaults) -> legacy
// localStorage reasoning_effort (transition fallback, only when a
// provider/model is known) -> omit. Result is clamped by learned caps.
function resolveReasoningEffortForEntry(entry, explicitEffort) {
    const providerName = entry ? (entry.providerName || entry.provider || '') : '';
    const modelName = entry ? (entry.name || entry.model || '') : '';
    if (typeof explicitEffort === 'string') {
        const wire = _effortWireFromValue(explicitEffort);
        if (wire) return _clampEffortWire(wire, providerName, modelName);
        if (explicitEffort.trim() && explicitEffort.trim().toLowerCase() === 'default') return '';
    }
    let resolvedVal = null;
    if (entry && entry.resolvedParams && entry.resolvedParams.reasoningEffort !== undefined) resolvedVal = entry.resolvedParams.reasoningEffort;
    else if (entry && typeof resolveModelParams === 'function') { try { resolvedVal = resolveModelParams(entry).reasoningEffort; } catch (_) {} }
    let wire = _effortWireFromValue(resolvedVal);
    if (wire) return _clampEffortWire(wire, providerName, modelName);
    if (resolvedVal !== undefined && resolvedVal !== null && String(resolvedVal).trim() !== '') return '';
    if ((providerName || modelName) && typeof getReasoningEffort === 'function') {
        wire = _effortWireFromValue(getReasoningEffort());
        if (wire) return _clampEffortWire(wire, providerName, modelName);
    }
    return '';
}
// Display value for getCurrentModelInfo: per-model resolved level, else legacy fallback.
function _resolveReasoningEffortDisplay(entry) {
    let v = entry && entry.resolvedParams ? entry.resolvedParams.reasoningEffort : undefined;
    if (v === undefined && entry && typeof resolveModelParams === 'function') { try { v = resolveModelParams(entry).reasoningEffort; } catch (_) {} }
    if (typeof v === 'string' && v.trim()) return _effortDisplayFromValue(v);
    return (typeof getReasoningEffort === 'function') ? getReasoningEffort() : 'Default';
}

function applyResolvedParamsToBody(body, resolved, opts) {
    opts = opts || {};
    const out = { ...body };
    if (!resolved) return out;
    const rejected = new Set((opts.rejected || []).map(String));
    const set = (key, val) => { if (val !== undefined && val !== null && !rejected.has(key)) out[key] = val; };
    if (resolved.temperature !== undefined && !rejected.has('temperature')) out.temperature = resolved.temperature;
    if (resolved.topP !== undefined && !rejected.has('top_p')) out.top_p = resolved.topP;
    if (resolved.frequencyPenalty !== undefined && !rejected.has('frequency_penalty')) out.frequency_penalty = resolved.frequencyPenalty;
    if (resolved.presencePenalty !== undefined && !rejected.has('presence_penalty')) out.presence_penalty = resolved.presencePenalty;
    if (resolved.seed !== undefined && !rejected.has('seed')) out.seed = resolved.seed;
    if (resolved.stopSequences !== undefined && !rejected.has('stop')) out.stop = resolved.stopSequences;
    // Thinking level: explicit override (opts.explicitEffort) wins, else the
    // resolved per-model value; legacy global only when provider/model known.
    if (!rejected.has('reasoning_effort')) {
        const wire = resolveReasoningEffortForEntry(opts.entry || null, opts.explicitEffort !== undefined ? opts.explicitEffort : undefined);
        if (wire) out.reasoning_effort = wire;
        else if (resolved && typeof resolved.reasoningEffort === 'string' && resolved.reasoningEffort.trim() && resolved.reasoningEffort.trim().toLowerCase() !== 'default') {
            const w2 = _clampEffortWire(_effortWireFromValue(resolved.reasoningEffort), opts.providerName, opts.modelName);
            if (w2) out.reasoning_effort = w2;
        }
    }
    // One max-token key only: explicit maxCompletionTokens wins, else max_tokens.
    if (resolved.maxCompletionTokens !== undefined && !rejected.has('max_completion_tokens')) out.max_completion_tokens = resolved.maxCompletionTokens;
    else if (resolved.maxOutputTokens !== undefined && !rejected.has('max_tokens')) out.max_tokens = resolved.maxOutputTokens;
    if (resolved.extraBody && typeof resolved.extraBody === 'object' && !Array.isArray(resolved.extraBody)) {
        const reserved = new Set(['model', 'messages', 'stream', 'tools', 'tool_choice', 'stream_options']);
        Object.entries(resolved.extraBody).forEach(([k, v]) => { if (!reserved.has(k) && !(k in out)) out[k] = v; });
    }
    return out;
}

function getEffortOptions(providerName, modelName) {
    const info = (providerName !== undefined || modelName !== undefined)
        ? { providerName: providerName || '', model: modelName || '' }
        : ((typeof getCurrentModelInfo === 'function') ? getCurrentModelInfo() : {});
    const supported = getSupportedEfforts(info.providerName, info.model);
    const options = REASONING_EFFORTS.map(v => ({
        value: v,
        available: !supported || v === 'Default' || supported.includes(v.toLowerCase())
    }));
    if (supported) {
        supported.forEach(s => {
            if (!REASONING_EFFORTS.some(v => v.toLowerCase() === s)) {
                options.push({ value: s.charAt(0).toUpperCase() + s.slice(1), available: true });
            }
        });
    }
    return { options, supported };
}

// Nearest supported level by rank distance, or null if no ranking is possible.
function closestSupportedEffort(value, supported) {
    const cur = String(value || '').toLowerCase();
    if (supported.includes(cur)) return cur;
    const rank = EFFORT_RANKS[cur];
    if (rank === undefined) return null;
    let best = null, bestDiff = Infinity;
    supported.forEach(s => {
        const r = EFFORT_RANKS[s];
        if (r === undefined) return;
        const diff = Math.abs(r - rank);
        if (diff < bestDiff) { best = s; bestDiff = diff; }
    });
    return best;
}

// Called from the chat runner when a model rejects the current reasoning_effort.
// Records the model's supported levels and reverts the selection to the closest
// supported level (or 'Default') so the automatic retry sends a valid value.
function handleReasoningEffortError(message, providerName, modelName) {
    const m = /supported levels:\s*([a-zA-Z][a-zA-Z]*(?:\s*,\s*[a-zA-Z][a-zA-Z]*)*)/.exec(String(message || ''));
    if (!m) return false;
    const supported = [...new Set(m[1].split(',').map(s => s.trim().toLowerCase()).filter(Boolean))];
    if (!supported.length) return false;
    setSupportedEfforts(providerName, modelName, supported);
    // Retarget: clamp the *stored per-model* level, not a global. Only write
    // when the model itself has an explicit (unsupported) value; inherited
    // and legacy-global levels are clamped at send time instead.
    let fixed = false;
    const entry = (typeof findModelEntry === 'function') ? findModelEntry(providerName, modelName) : null;
    if (entry && entry._model && entry._model.params && typeof entry._model.params.reasoningEffort === 'string'
        && entry._model.params.reasoningEffort.trim() && entry._model.params.reasoningEffort.trim().toLowerCase() !== 'default'
        && !supported.includes(entry._model.params.reasoningEffort.trim().toLowerCase())) {
        const fallback = closestSupportedEffort(entry._model.params.reasoningEffort, supported);
        if (fallback) { entry._model.params.reasoningEffort = _effortDisplayFromValue(fallback); fixed = true; }
        else delete entry._model.params.reasoningEffort;
        if (typeof saveModels === 'function') saveModels();
        if (typeof showToast === 'function') {
            showToast(`Model ${shortenModelName(modelName) || modelName} supports: ${supported.join(', ')} — thinking level ${fallback ? 'set to ' + _effortDisplayFromValue(fallback) : 'cleared'}`, 'info');
        }
    }
    return true;
}

function getCurrentModelInfo(sessionId) {
    const sid = sessionId || (typeof state !== 'undefined' && state ? state.activeSessionId : null);
    let sel = null;

    // 1. If the target session has an explicitly saved selectedModel, check it
    if (sid && typeof state !== 'undefined' && state.sessions && state.sessions[sid] && state.sessions[sid].selectedModel) {
        const sm = state.sessions[sid].selectedModel;
        sel = findModelEntryFlexible(sm.providerName, sm.modelName);
    }

    // 2. Cross-check against the active UI button labels to guarantee that prompt
    // execution matches what the user sees highlighted in the prompt bar
    if (!sel) {
        const btn = document.getElementById('model-select-btn');
        const nameEl = document.getElementById('msb-name');
        const providerEl = document.getElementById('msb-provider');
        const btnProv = btn ? btn.getAttribute('data-provider-name') : null;
        const btnMod = btn ? btn.getAttribute('data-model-name') : null;

        if (btnProv && btnMod) {
            sel = findModelEntryFlexible(btnProv, btnMod);
        }
        if (!sel && nameEl && providerEl) {
            const uiName = nameEl.textContent.trim();
            const uiProv = providerEl.textContent.trim();
            if (uiName && uiName !== 'No model') {
                sel = findModelEntryFlexible(uiProv, uiName);
            }
        }
    }

    // 3. Fallback to persisted selected_model key
    if (!sel) {
        const storedKey = getSelectedModelKey();
        sel = storedKey && findModelEntryFlexible(storedKey.providerName, storedKey.modelName);
    }
    // 4. Fallback to defaults.primary, then first llm entry
    if (!sel) sel = getDefaultModel('primary');
    const entry = sel || (getChatModelEntries().length ? getChatModelEntries()[0] : null);
    return entry
        ? {
            url: entry.url,
            model: entry.name,
            key: entry.key,
            uuid: entry.uuid || '',
            type: entry.type || 'llm',
            contextWindow: entry.contextWindow,
            vision: entry.vision,
            useProxy: !!entry.useProxy,
            providerName: entry.providerName,
            displayName: entry.displayName || shortenModelName(entry.name),
            resolvedParams: entry.resolvedParams || resolveModelParams(entry),
            reasoningEffort: _resolveReasoningEffortDisplay(entry)
        }
        : {
            url: '',
            model: '',
            key: '',
            contextWindow: DEFAULT_CONTEXT_WINDOW,
            vision: false,
            useProxy: false,
            providerName: '',
            displayName: 'No model',
            reasoningEffort: (typeof getReasoningEffort === 'function') ? getReasoningEffort() : 'Default'
        };
}

// Bi-directional synchronizer that ensures session state, memory, localStorage, and
// the main UI button/dropdown display strictly refer to the exact same LLM model and endpoint.
function ensureModelAndUISynced(sessionId) {
    const sid = sessionId || (typeof state !== 'undefined' && state ? state.activeSessionId : null);
    const all = getAllModelEntries();
    if (!all.length) return null;

    let targetEntry = null;

    // A. Inspect UI button content first to give precedence to what is visibly highlighted
    const btn = document.getElementById('model-select-btn');
    const nameEl = document.getElementById('msb-name');
    const providerEl = document.getElementById('msb-provider');
    const btnProv = btn ? btn.getAttribute('data-provider-name') : null;
    const btnMod = btn ? btn.getAttribute('data-model-name') : null;

    if (btnProv && btnMod) {
        targetEntry = findModelEntryFlexible(btnProv, btnMod);
    }
    if (!targetEntry && nameEl && providerEl) {
        const uiName = nameEl.textContent.trim();
        const uiProv = providerEl.textContent.trim();
        if (uiName && uiName !== 'No model') {
            targetEntry = findModelEntryFlexible(uiProv, uiName);
        }
    }

    // B. Check session's explicitly saved selectedModel
    if (!targetEntry && sid && typeof state !== 'undefined' && state.sessions && state.sessions[sid] && state.sessions[sid].selectedModel) {
        const sm = state.sessions[sid].selectedModel;
        targetEntry = findModelEntryFlexible(sm.providerName, sm.modelName);
    }

    // C. Fallback to stored selection key, then defaults.primary, then first llm entry
    if (!targetEntry) {
        const sel = getSelectedModelKey();
        targetEntry = (sel && findModelEntryFlexible(sel.providerName, sel.modelName)) || getDefaultModel('primary') || getChatModelEntries()[0] || null;
    }
    if (!targetEntry) return null;

    // Re-align storage and session with canonical model metadata
    const val = `${targetEntry.providerName}::${targetEntry.name}`;
    window.lsSafeSet('selected_model', val);
    if (typeof rootHandle !== 'undefined' && rootHandle && rootHandle.isWebDAV && typeof wsStorageName === 'function') {
        const wsKey = wsStorageName(rootHandle);
        if (wsKey) window.lsSafeSet(`selected_model_${wsKey}`, val);
    }

    if (sid && typeof state !== 'undefined' && state.sessions && state.sessions[sid]) {
        state.sessions[sid].selectedModel = {
            providerName: targetEntry.providerName,
            modelName: targetEntry.name
        };
    }

    renderModelDropdown();
    verifyActiveModelEndpoint(targetEntry);
    return targetEntry;
}

// Non-blocking query to local endpoints (llama.cpp, LM Studio, etc.) verifying that
// the served endpoint is active and alive.
async function verifyActiveModelEndpoint(entry) {
    if (!entry || !entry.url) return;
    const isLocal = entry.url.includes('127.0.0.1') || entry.url.includes('localhost');
    if (!isLocal) return;
    try {
        fetchActiveModelName(entry.url, entry.key, entry.name, entry.useProxy).then(activeName => {
            if (activeName) {
                const btn = document.getElementById('model-select-btn');
                if (btn) {
                    btn.title = `${entry.name} (${entry.providerName}) — Active: ${activeName} (${entry.url})`;
                }
            }
        }).catch(() => {});
    } catch (_) {}
}

// True when the currently selected model is configured with vision (image input) support.
function currentModelHasVision() {
    return !!getCurrentModelInfo().vision;
}

// Keeps everything that depends on the selected model's vision capability in sync: the attach
// menu's "Images" entry, any image chips already staged in the prompt, and the tool list badges.
// Call after any change to the selected model or to models.json.
function applyVisionCapabilityToUI() {
    const hasVision = currentModelHasVision();

    const imageItem = document.querySelector('#attach-menu .attach-menu-item[data-attach-type="image"]');
    if (imageItem) imageItem.style.display = hasVision ? '' : 'none';

    if (!hasVision && Array.isArray(state.attachedReferences)) {
        const before = state.attachedReferences.length;
        state.attachedReferences = state.attachedReferences.filter(ref => ref.type !== 'image');
        const dropped = before - state.attachedReferences.length;
        if (dropped > 0) {
            renderAttachmentChips();
        }
    }

    // Only re-render the tool list once its container exists (it doesn't during early startup).
    if (document.getElementById('tools-list')) renderToolsList();
}

function shortenModelName(name) {
    if (!name) return name;
    const isPath = name.includes('/') || name.includes('\\');
    if (!isPath) return name;
    const base = name.split(/[\\/]/).pop() || name;
    return base.replace(/\.(gguf|bin|safetensors)$/i, '');
}

async function fetchActiveModelName(apiUrl, apiKey, fallbackModel, useProxy = false) {
    if (!apiUrl) return fallbackModel || '';
    const cacheKey = `${apiUrl}::${apiKey || ''}`;
    const cached = _modelsEndpointCache[cacheKey];
    if (cached && (Date.now() - cached.ts) < 60000) {
        return cached.name || fallbackModel || '';
    }
    try {
        const headers = {};
        if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;
        
        const targetUrl = `${apiUrl}/models`;
        const reqUrl = useProxy ? '/proxy' : targetUrl;
        if (useProxy) headers["x-proxy-target"] = targetUrl;
        
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 4000);
        const resp = await fetch(reqUrl, { headers, signal: controller.signal });
        clearTimeout(timer);
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const json = await resp.json();
        const list = Array.isArray(json.data) ? json.data : (Array.isArray(json.models) ? json.models : []);
        let name = fallbackModel || '';
        if (list.length) {
            const match = list.find(m => m.id === fallbackModel || m.name === fallbackModel);
            name = (match && (match.id || match.name)) || list[0].id || list[0].name || fallbackModel || '';
        }
        name = shortenModelName(name);
        _modelsEndpointCache[cacheKey] = { name, ts: Date.now() };
        return name;
    } catch (e) {
        _modelsEndpointCache[cacheKey] = { name: fallbackModel || '', ts: Date.now() };
        return fallbackModel || '';
    }
}

// --- AST_EXPORTS_START ---
window.seedDefaultModels = seedDefaultModels;
window.modelsFileContent = modelsFileContent;
window.registerModelsVirtualFile = registerModelsVirtualFile;
window.newModelUuid = newModelUuid;
window.ensureModelUuids = ensureModelUuids;
window.reloadModelsFromStorage = reloadModelsFromStorage;
window.saveModels = saveModels;
window.isValidProvidersShape = isValidProvidersShape;
window.normalizeVisionFlag = normalizeVisionFlag;
window.getAllModelEntries = getAllModelEntries;
window.findModelEntry = findModelEntry;
window.findModelEntryById = findModelEntryById;
window.getSelectedModelKey = getSelectedModelKey;
window.setSelectedModel = setSelectedModel;
window.renderModelDropdown = renderModelDropdown;
window.REASONING_EFFORTS = REASONING_EFFORTS;
window.getReasoningEffort = getReasoningEffort;
window.setReasoningEffort = setReasoningEffort;
window.getReasoningEffortWireValue = getReasoningEffortWireValue;
window.getSupportedEfforts = getSupportedEfforts;
window.getRequestCharCaps = getRequestCharCaps;
window.getLearnedRequestCharLimit = getLearnedRequestCharLimit;
window.setLearnedRequestCharLimit = setLearnedRequestCharLimit;
window.getRequestCharLimit = getRequestCharLimit;
window.setSupportedEfforts = setSupportedEfforts;
window.clearSupportedEfforts = clearSupportedEfforts;
window.getEffortOptions = getEffortOptions;
window.closestSupportedEffort = closestSupportedEffort;
window.handleReasoningEffortError = handleReasoningEffortError;
window.normalizeOrMigrateModelsData = normalizeOrMigrateModelsData;
window.applyModelRegistry = applyModelRegistry;
window.adoptModelsFromText = adoptModelsFromText;
window.persistModelsToSource = persistModelsToSource;
window.stashModelsV1Backup = stashModelsV1Backup;
window.resolveModelParams = resolveModelParams;
window.getDefaultModel = getDefaultModel;
window.setDefaultModel = setDefaultModel;
window.getModelRole = getModelRole;
window.getChatModelEntries = getChatModelEntries;
window.applyResolvedParamsToBody = applyResolvedParamsToBody;
window.resolveReasoningEffortForEntry = resolveReasoningEffortForEntry;
window._effortDisplayFromValue = _effortDisplayFromValue;
window.getRejectedParams = getRejectedParams;
window.markParamsRejected = markParamsRejected;
window.clearRejectedParams = clearRejectedParams;
window.getCurrentModelInfo = getCurrentModelInfo;
window.currentModelHasVision = currentModelHasVision;
window.applyVisionCapabilityToUI = applyVisionCapabilityToUI;
window.shortenModelName = shortenModelName;
window.fetchActiveModelName = fetchActiveModelName;
window.findModelEntryFlexible = findModelEntryFlexible;
window.ensureModelAndUISynced = ensureModelAndUISynced;
window.verifyActiveModelEndpoint = verifyActiveModelEndpoint;
// --- AST_EXPORTS_END ---