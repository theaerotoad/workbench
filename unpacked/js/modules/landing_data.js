// landing_data.js — read-only data layer for the three-panel start screen.
//
// HARD INVARIANT: nothing in this file mutates anything. It reads
// localStorage['recent_folders_json'] and the IndexedDB *session index* blobs
// (`<wsKey>::index`) and nothing else. It never calls saveRecentFolders, never
// writes localStorage, never opens a readwrite IndexedDB transaction, and never
// touches the fat `<wsKey>::session::<id>` records (those hold full messages[] +
// chatHTML, which is why message-body search is out of scope here).
//
// Degrades gracefully with no server.py and no opened workspace.

const LANDING_RECENT_WINDOW_MS = 24 * 60 * 60 * 1000;   // "Recent" dot / filter window
const LANDING_MAX_PARALLEL_INDEX_READS = 12;
const LANDING_SOFT_DEADLINE_MS = 400;
const LANDING_MAX_SESSIONS_PER_ENTRY = 12;
// Cap the (cheap) getKey existence probes used to prune phantom index ids.
const LANDING_MAX_PRUNE_CHECKS = 8;

function _now() { return Date.now(); }

/**
 * Derive the IndexedDB session namespace for a *catalog entry* without opening
 * the workspace. Honours a pinned entry.storageKey first (written elsewhere, by
 * ensureCatalogEntry when the workspace is opened normally) and otherwise falls
 * back to the handle-free legacy computation in remote_store.js.
 *
 * Read-only: the computed value is never written back to the catalog, and never
 * assigned onto entry.storageKey.
 * @param {Object} entry raw recent_folders_json record
 * @returns {string} `codeagent_sessions_<storageKey>`
 */
function wsKeyForCatalogEntry(entry) {
    if (!entry || typeof entry !== 'object') return '';
    let storageKey = entry.storageKey || '';
    if (!storageKey && typeof window._computeLegacyStorageKeyForCatalogEntry === 'function') {
        try {
            storageKey = window._computeLegacyStorageKeyForCatalogEntry(entry) || '';
        } catch (e) {
            storageKey = '';
        }
    }
    if (!storageKey) {
        // Last resort mirrors wsStorageName()/getWorkspaceSessionKey() so a
        // malformed entry still lines up with whatever the app would use.
        if (entry.virtual && entry.vid) storageKey = 'virtual_' + entry.vid;
        else storageKey = String(entry.name || '');
    }
    return 'codeagent_sessions_' + storageKey;
}

// --- AST_EXPORTS_START ---
window.wsKeyForCatalogEntry = wsKeyForCatalogEntry;
// --- AST_EXPORTS_END ---

/**
 * Read one workspace's session index blob and shape it for the landing page.
 * Only `<wsKey>::index` is read — never a fat session record.
 * @param {Object} entry raw catalog record
 * @param {{maxSessions?: number, prune?: boolean}} [opts]
 * @returns {Promise<{sessions: Array<Object>, activeSessionId: string|null, total: number}>}
 */
async function loadSessionSummaryForEntry(entry, opts = {}) {
    const empty = { sessions: [], activeSessionId: null, total: 0 };
    if (!entry || typeof window.loadSessionIndexFromDB !== 'function') return empty;
    const maxSessions = Math.max(1, Number(opts.maxSessions) || LANDING_MAX_SESSIONS_PER_ENTRY);
    const wsKey = wsKeyForCatalogEntry(entry);
    if (!wsKey || wsKey === 'codeagent_sessions_') return empty;

    let index = null;
    try {
        index = await window.loadSessionIndexFromDB(wsKey);
    } catch (e) {
        return empty;
    }
    if (!index || typeof index !== 'object') return empty;

    const rawIds = Array.isArray(index.sessionIds) ? index.sessionIds : [];
    const metaMap = (index.meta && typeof index.meta === 'object') ? index.meta : {};
    const titles = (typeof window.sanitizeSessionTitle === 'function')
        ? window.sanitizeSessionTitle
        : (t) => String(t || '');

    const sessions = [];
    const seen = new Set();
    for (const id of rawIds) {
        if (typeof id !== 'string' || !id || seen.has(id)) continue;
        seen.add(id);
        const m = metaMap[id] || {};
        const createdAt = Number(m.createdAt) || 0;
        const updatedAt = Number(m.updatedAt) || createdAt;
        sessions.push({
            id,
            title: titles(m.title || '') || id,
            createdAt,
            updatedAt,
            runningTimeMs: Number(m.runningTimeMs) || 0,
            msgCount: Number(m.msgCount) || 0
        });
    }

    // Stale index entries can survive in IDB. Prune the *view* (never rewrite
    // the stored index) and only when the cost is bounded.
    const prune = opts.prune !== false && sessions.length > 0 && sessions.length <= LANDING_MAX_PRUNE_CHECKS
        && typeof window.sessionRecordExistsInDB === 'function';
    if (prune) {
        const kept = [];
        for (const s of sessions) {
            let exists = true;
            try { exists = await window.sessionRecordExistsInDB(wsKey, s.id); } catch (e) { exists = true; }
            if (exists) kept.push(s);
        }
        sessions.length = 0;
        sessions.push(...kept);
    }

    sessions.sort((a, b) => (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt));

    const activeSessionId = (typeof index.activeSessionId === 'string'
        && sessions.some(s => s.id === index.activeSessionId))
        ? index.activeSessionId
        : null;

    return { sessions: sessions.slice(0, maxSessions), activeSessionId, total: sessions.length };
}

// --- AST_EXPORTS_START ---
window.loadSessionSummaryForEntry = loadSessionSummaryForEntry;
// --- AST_EXPORTS_END ---

/** "just now" / "5m ago" / "3h ago" / "12d ago"; beyond 7d delegate to formatSessionStamp. */
function makeRelativeTimeLabel(ts) {
    const t = Number(ts) || 0;
    if (!t) return '';
    const diff = Math.max(0, _now() - t);
    const mins = Math.floor(diff / 60000);
    if (mins < 1) return 'just now';
    if (mins < 60) return `${mins}m ago`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return `${hours}h ago`;
    const days = Math.floor(hours / 24);
    if (days <= 7) return `${days}d ago`;
    if (typeof window.formatSessionStamp === 'function') return window.formatSessionStamp(t);
    return `${days}d ago`;
}

// --- AST_EXPORTS_START ---
window.makeRelativeTimeLabel = makeRelativeTimeLabel;
// --- AST_EXPORTS_END ---

function _kindOf(entry) {
    if (entry && entry.virtual) return 'virtual';
    if (entry && entry.type === 'webdav') return 'webdav';
    return 'local';
}

function _pathOf(entry, kind) {
    if (kind === 'webdav') {
        let url = String(entry.url || '');
        try { url = url.replace(/^[a-z]+:\/\//i, ''); } catch (e) {}
        url = url.replace(/\/+$/, '');
        const p = String(entry.webdavPath || '/').replace(/\/+$/, '');
        return (url || 'webdav') + (p && p !== '/' ? p : '');
    }
    if (kind === 'virtual') return 'Virtual \u00b7 Browser storage';
    return String(entry.name || '');
}

/** Raw catalog record -> landing view-model (no session data yet). */
function toLandingViewModel(entry, index) {
    const kind = _kindOf(entry);
    return {
        id: String((entry && (entry.id || entry.vid || entry.name))) || ('ws_' + Math.random().toString(36).slice(2, 8)),
        name: String((entry && entry.name) || 'Untitled'),
        kind,
        path: _pathOf(entry || {}, kind),
        lastAccessed: Number(entry && entry.lastAccessed) || 0,
        storageKey: (entry && entry.storageKey) || '',
        entry,                     // raw record, handed straight back to the action handlers
        sessions: [],
        activeSessionId: null,
        sessionTotal: 0,
        sessionsLoaded: false,
        isRecent: false,
        index: index || null
    };
}

// --- AST_EXPORTS_START ---
window.toLandingViewModel = toLandingViewModel;
// --- AST_EXPORTS_END ---

function _sortModel(items, sortBy) {
    const arr = items.slice();
    if (sortBy === 'created') {
        // No created-at is stored on catalog records, so "created" falls back to
        // reverse insertion order (the catalog is unshift()-ed on every write).
        return arr;
    }
    return arr.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
}

/**
 * View-model filter, exposed so the renderer can re-filter its own cache with
 * exactly the same rules as loadLandingModel().
 * @param {Array<Object>} items
 * @param {'all'|'webdav'|'virtual'|'recent'} filter
 */
function filterLandingItems(items, filter) {
    const list = Array.isArray(items) ? items : [];
    if (filter === 'webdav') return list.filter(i => i.kind === 'webdav');
    if (filter === 'virtual') return list.filter(i => i.kind === 'virtual');
    if (filter === 'recent') {
        const cutoff = _now() - LANDING_RECENT_WINDOW_MS;
        return list.filter(i => i.isRecent
            || (i.lastAccessed || 0) >= cutoff
            || (i.sessions || []).some(s => (s.updatedAt || s.createdAt || 0) >= cutoff));
    }
    return list.slice();
}

/** View-model sort: 'opened' (lastAccessed desc) or 'created' (insertion order). */
function sortLandingItems(items, sortBy) {
    return _sortModel(Array.isArray(items) ? items : [], sortBy);
}

// --- AST_EXPORTS_START ---
window.filterLandingItems = filterLandingItems;
window.sortLandingItems = sortLandingItems;
window.LANDING_RECENT_WINDOW_MS = LANDING_RECENT_WINDOW_MS;
// --- AST_EXPORTS_END ---

function _applyFilter(items, filter) {
    return filterLandingItems(items, filter);
}

function _markRecent(vm) {
    const cutoff = _now() - LANDING_RECENT_WINDOW_MS;
    const lastSessionTs = vm.sessions.reduce((acc, s) => Math.max(acc, s.updatedAt || s.createdAt || 0), 0);
    vm.isRecent = (vm.lastAccessed || 0) >= cutoff || lastSessionTs >= cutoff;
    return vm;
}

/**
 * Build the landing page model from the catalog + session indexes.
 *
 * Index reads are fanned out (bounded concurrency) behind a soft deadline:
 * whatever has resolved by ~400ms is returned immediately and `patchRest`
 * finishes the job afterwards, calling `onPatch({ allItems, items })` — the
 * complete sorted set plus the filtered view of it.
 *
 * @param {{sortBy?: 'opened'|'created', filter?: 'all'|'webdav'|'virtual'|'recent', onPatch?: Function}} [opts]
 * @returns {Promise<{items: Array<Object>, patchRest: Promise<Array<Object>|null>}>}
 */
async function loadLandingModel(opts = {}) {
    const sortBy = opts.sortBy === 'created' ? 'created' : 'opened';
    const filter = opts.filter || 'all';

    let catalog = [];
    if (typeof window.getRecentFolders === 'function') {
        try { catalog = window.getRecentFolders() || []; } catch (e) { catalog = []; }
    }
    if (!Array.isArray(catalog)) catalog = [];
    const canFS = (typeof window.HAS_FS_API === 'undefined') ? true : !!window.HAS_FS_API;

    const items = [];
    for (const entry of catalog) {
        if (!entry || typeof entry !== 'object') continue;
        const vm = toLandingViewModel(entry);
        // Non-Chromium browsers cannot reopen a real folder handle: mirror the
        // filter the old list used so the start screen doesn't show dead rows.
        if (vm.kind === 'local' && !canFS) continue;
        items.push(vm);
    }

    const ordered = _sortModel(items, sortBy);

    // Bounded-concurrency index reads. Each finishes a vm in place.
    const queue = ordered.slice();
    const worker = async () => {
        while (queue.length) {
            const vm = queue.shift();
            if (!vm) continue;
            try {
                const sum = await loadSessionSummaryForEntry(vm.entry);
                vm.sessions = sum.sessions;
                vm.activeSessionId = sum.activeSessionId;
                vm.sessionTotal = sum.total;
                vm.sessionsLoaded = true;
                _markRecent(vm);
            } catch (e) {
                vm.sessions = [];
                vm.sessionsLoaded = true;
            }
        }
    };
    const workers = [];
    const nWorkers = Math.max(1, Math.min(LANDING_MAX_PARALLEL_INDEX_READS, ordered.length));
    for (let i = 0; i < nWorkers; i++) workers.push(worker());
    const allDone = Promise.all(workers).catch(() => null);

    // Resolve what's ready by the soft deadline, then patch the rest in.
    let timedOut = false;
    const deadline = new Promise((resolve) => {
        setTimeout(() => { timedOut = true; resolve(null); }, LANDING_SOFT_DEADLINE_MS);
    });
    await Promise.race([allDone, deadline]);

    // `allItems` is the unfiltered, sorted set: the renderer keeps it so switching
    // filter chips re-filters from complete data instead of a stale subset.
    const settle = () => {
        const allItems = _sortModel(items, sortBy);
        return { allItems, items: _applyFilter(allItems, filter) };
    };

    const finish = async () => {
        await allDone;
        const settled = settle();
        if (typeof opts.onPatch === 'function') {
            try { opts.onPatch(settled); } catch (e) { /* rendering is best-effort */ }
        }
        return settled;
    };

    return {
        ...settle(),
        patchRest: timedOut ? finish() : Promise.resolve(null)
    };
}

// --- AST_EXPORTS_START ---
window.loadLandingModel = loadLandingModel;
// --- AST_EXPORTS_END ---

/**
 * Read-only phantom-id check for the view. Never rewrites the stored index.
 * @param {Object} entry raw catalog record
 * @param {string[]} ids candidate session ids
 * @returns {Promise<string[]>} ids that still have a record behind them
 */
async function pruneStaleSessionIds(entry, ids) {
    const list = Array.isArray(ids) ? ids.filter(id => typeof id === 'string' && id) : [];
    if (!list.length) return [];
    if (list.length > LANDING_MAX_PRUNE_CHECKS) return list;
    if (typeof window.sessionRecordExistsInDB !== 'function') return list;
    const wsKey = wsKeyForCatalogEntry(entry);
    const out = [];
    for (const id of list) {
        let exists = true;
        try { exists = await window.sessionRecordExistsInDB(wsKey, id); } catch (e) { exists = true; }
        if (exists) out.push(id);
    }
    return out;
}

// --- AST_EXPORTS_START ---
window.pruneStaleSessionIds = pruneStaleSessionIds;
// --- AST_EXPORTS_END ---
