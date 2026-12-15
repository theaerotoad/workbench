/* storage_guard.js — localStorage quota resilience and per-workspace cache eviction.
 *
 * Why this exists:
 *   Chrome gives each origin ~10 MB of localStorage and the quota is TOTAL, not per
 *   key. workbench keeps per-workspace copies of tool/viewer source and config
 *   (tool_files_<wsKey>, viewer_files_<wsKey>, app_config_<wsKey>, ...), one suffix
 *   per workspace ever opened, and nothing ever removed them — so a long-lived
 *   profile drifts to 100% full and every subsequent setItem throws, which used to
 *   abort the DOMContentLoaded boot handler and leave the splash overlay forever.
 *
 * Two jobs:
 *   1. Never let a localStorage write throw into app code (lsSafeSet + the patched
 *      Storage.prototype hooks in remote_store.js), and say once what happened.
 *   2. Evict least-recently-used per-workspace caches once usage passes
 *      WB_EVICT_USAGE_FRACTION (75%). Eviction only ever removes per-workspace
 *      CACHE keys. The authoritative copies are (a) the workspace itself
 *      (.agent/tools/*.js, .agent/viewers/*.js, .agent/config.json,
 *      .agent/tools.json — written by tools_registry.js / viewers_registry.js /
 *      AppConfig.save()) and (b) the server KV mirror under store 'settings'.
 *      loadToolFilesState()/loadViewerFilesState() fall back to the global key and
 *      workspace_core.js repopulates from disk on the next open of that workspace.
 *
 * Must stay dependency-free: only touches window.*, never imports. Loaded before
 * every other module (see index.template.html head) so window.lsSafeSet exists for
 * the pre-paint scripts and for the remote_store.js Storage.prototype patch.
 */

/* --- Thresholds -------------------------------------------------------- */

/* Silent eviction starts once localStorage reaches this fraction of quota. */
const WB_EVICT_USAGE_FRACTION = 0.75;
/* How many per-workspace scopes stay resident (current workspace + this many
   most recent). Reopening an evicted workspace rebuilds its caches from disk. */
const WB_MAX_WS_SCOPES = 6;
/* Browser-local recency index. Deliberately prefixed 'sync_' so isSyncedLsKey()
   (remote_store.js) excludes it — it describes *this browser*, not shared state. */
const WB_WS_SCOPES_KEY = 'sync_ws_scopes';

/* Prefixes whose <prefix><wsKey> form is a disposable per-workspace cache.
   Keep in sync with SYNC_LS_KEYS.prefixes in constants.js, plus
   skills_import_state_ (local-only, never synced). */
const WB_WS_SCOPED_PREFIXES = [
    'app_config_', 'models_', 'mode_prompts_', 'tools_config_', 'tool_files_',
    'tool_lock_state_', 'tool_perm_state_', 'tool_settings_state_', 'selected_model_',
    'viewers_config_', 'viewer_files_', 'skills_import_state_'
];

/* Remainders that mean "the global fallback key", not a workspace scope. */
const WB_NOT_A_SCOPE = new Set(['json', 'default']);

/* No browser exposes a localStorage-specific quota, so we estimate: Chrome and
   Firefox allow ~10 MB per origin; Safari is far smaller. Only used as the
   denominator for ratio + messaging. */
const _DEFAULT_LS_QUOTA_BYTES = 10 * 1024 * 1024;

/* --- Quota detection --------------------------------------------------- */

function isQuotaExceeded(err) {
    if (!err) return false;
    const name = err.name || '';
    // Firefox: NS_ERROR_DOM_QUOTA_REACHED; Chrome/Safari: QuotaExceededError.
    if (name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED') return true;
    // Legacy WebKit raised NotSupportedError (code 22) for quota.
    if (name === 'NotSupportedError' && err.code === 22) return true;
    if (typeof err.message === 'string' && /quota/i.test(err.message)) return true;
    return false;
}

/* --- Key / scope helpers ----------------------------------------------- */

function _lsKeys() {
    const out = [];
    try {
        for (let i =0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (typeof k === 'string') out.push(k);
        }
    } catch (e) {}
    return out;
}

/* Which workspace scope a key belongs to, or null for global/never-evict keys. */
function _scopeOfKey(key) {
    if (typeof key !== 'string') return null;
    // Never evict the browser-local bookkeeping, the catalog, or anything global.
    if (key === WB_WS_SCOPES_KEY) return null;
    if (key === 'recent_folders_json') return null;
    if (key.indexOf('sync_') === 0) return null;
    for (const p of WB_WS_SCOPED_PREFIXES) {
        if (key.indexOf(p) === 0) {
            const rest = key.slice(p.length);
            if (!rest) return null;
            if (WB_NOT_A_SCOPE.has(rest)) return null;
            return rest;
        }
    }
    return null;
}

/* The workspace whose caches must always be protected. */
function _activeWorkspaceKey() {
    try {
        if (window.rootHandle && typeof window.wsStorageName === 'function') {
            return window.wsStorageName(window.rootHandle) || null;
        }
    } catch (e) {}
    return null;
}

/* --- Recency index ------------------------------------------------------ *
 *
 * IMPORTANT: this index used to live in localStorage, which made the eviction
 * engine inert exactly when it was needed. Once localStorage is full the index
 * could never be written, so _loadScopeIndex() returned {} and both eviction
 * loops — which iterated its keys — had nothing to evict, while 28 real scopes
 * sat in the store. Recency now lives in IndexedDB (separate, much larger
 * quota); localStorage keeps only a best-effort copy for the window before
 * IndexedDB opens.
 *
 * The record is stored under STORE_SYNC with `pending: null` set explicitly.
 * remote_store.js scans that store for `meta && meta.pending !== null`, so a
 * record without the field would be read as a pending upload and sent to
 * /api/v1/kv/undefined/undefined. The wbScopeIndex marker is secondary; the
 * null pending is what actually keeps the uploader away. */

let _scopeIndexMem = null;

function _idbStoreSync() {
    return (typeof window.STORE_SYNC === 'string' && window.STORE_SYNC) || null;
}

async function _idbGet(storeName, key) {
    if (typeof window.getDB !== 'function' || !storeName) return undefined;
    const db = await window.getDB();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const req = tx.objectStore(storeName).get(key);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
}

async function _idbPut(storeName, key, value) {
    if (typeof window.getDB !== 'function' || !storeName) return;
    const db = await window.getDB();
    await new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        tx.objectStore(storeName).put(value, key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('aborted'));
    });
}

/* Sync read of the in-memory copy. Callers that need up-to-date data must await
   _loadScopeIndexAsync() first. */
function _loadScopeIndex() {
    return _scopeIndexMem || {};
}

/* Pull the index from IndexedDB (falling back to the stale localStorage copy),
   then keep it in memory for the sync helpers. */
async function _loadScopeIndexAsync() {
    if (_scopeIndexMem) return _scopeIndexMem;
    let idx = null;
    try {
        const rec = await _idbGet(_idbStoreSync(), WB_WS_SCOPES_KEY);
        if (rec && typeof rec === 'object' && rec.wbScopeIndex && typeof rec.wbScopeIndex === 'object') {
            idx = rec.wbScopeIndex;
        }
    } catch (e) {}
    if (!idx) {
        try {
            const parsed = JSON.parse(localStorage.getItem(WB_WS_SCOPES_KEY) || 'null');
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) idx = parsed;
        } catch (e) {}
    }
    _scopeIndexMem = idx || {};
    return _scopeIndexMem;
}

async function _saveScopeIndex(idx) {
    _scopeIndexMem = idx;
    // Best-effort localStorage copy (works when there is headroom; the IndexedDB
    // write below is the one we actually rely on).
    _rawSet(WB_WS_SCOPES_KEY, JSON.stringify(idx), true);
    try {
        await _idbPut(_idbStoreSync(), WB_WS_SCOPES_KEY, {
            wbScopeIndex: idx,
            pending: null
        });
    } catch (e) {}
}

/* Record that `wsKey` was just used, and stamp any scope present in localStorage
   that the index has never seen (first sighting counts as "just used", so a
   scope is never evicted on the very load we discover it). */
async function _touchWorkspaceScopes() {
    const idx = { ...(await _loadScopeIndexAsync()) };
    const now = Date.now();
    const active = _activeWorkspaceKey();
    let changed = false;
    if (active && !idx[active]) { idx[active] = now; changed = true; }
    for (const k of _lsKeys()) {
        const sc = _scopeOfKey(k);
        if (sc && idx[sc] === undefined) { idx[sc] = now; changed = true; }
    }
    if (changed) await _saveScopeIndex(idx);
    return idx;
}

/* --- Safe raw writes --------------------------------------------------- */

/* Writes that must bypass the remote_store.js sync interceptor (bookkeeping keys)
   or which must never throw into app code. Prefer this over localStorage.setItem
   everywhere; the interceptor in remote_store.js also swallows quota, but going
   through lsSafeSet keeps the failing key attributed at the call site. */
function lsSafeSet(key, value) {
    try {
        window.localStorage.setItem(key, value);
        return { ok: true };
    } catch (e) {
        if (isQuotaExceeded(e)) _noteQuotaExceeded(key, e);
        else console.warn(`[storage] localStorage.setItem('${key}') failed:`, e);
        return { ok: false, quota: isQuotaExceeded(e), error: e };
    }
}

/* Read a setting that may exist only in memory because localStorage was full when
   sync hydration tried to write it (see remote_store.js getUnhydratedSetting).
   Falls back to localStorage first, so the normal path is unchanged. */
function lsRead(key) {
    let local = null;
    try { local = window.localStorage.getItem(key); } catch (e) { local = null; }
    if (local !== null && local !== undefined) return local;
    try {
        if (typeof window.getUnhydratedSetting === 'function') return window.getUnhydratedSetting(key);
    } catch (e) {}
    return null;
}

/* For keys that must not be treated as synced settings (sync_*, internal state).
   quiet=true suppresses the quota report: used for our own optional bookkeeping
   copies, so they don't show up as "failing keys" in the diagnostic (an earlier
   version listed sync_ws_scopes repeatedly there, which was pure noise). */
function _rawSet(key, value, quiet = false) {
    try {
        const orig = Storage && Storage.prototype && Storage.prototype._wbOrigSet
            ? Storage.prototype._wbOrigSet : null;
        if (orig) orig.call(window.localStorage, key, value);
        else window.localStorage.setItem(key, value);
        return true;
    } catch (e) {
        if (isQuotaExceeded(e)) {
            // Still mark the store hot (a real failure happened) but do not
            // attribute it to this bookkeeping key.
            if (quiet) _quotaHot = true;
            else _noteQuotaExceeded(key, e);
        }
        return false;
    }
}

/* --- Budget snapshot --------------------------------------------------- */

let _budgetCache = null;
let _budgetCacheAt = 0;
const _BUDGET_CACHE_MS = 30000;
let _quotaHot = false;
let _hotNotedAt = 0;
let _hotToastShown = false;
const _hotFailures = new Map();   // key -> count, for the diagnostic line

function _hotFailuresText() {
    const top = [..._hotFailures.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([k, n]) => `${k}${n > 1 ? ` (x${n})` : ''}`);
    return top.join(', ');
}

/* Enumerate localStorage once and describe what is holding the space.
   Sizes are UTF-16 code units * 2 (what Chrome accounts against), labelled bytes. */
async function runStorageBudget(opts = {}) {
    if (!opts.force && _budgetCache && (Date.now() - _budgetCacheAt) < _BUDGET_CACHE_MS) {
        return _budgetCache;
    }
    const keys = _lsKeys();
    const entries = [];
    const byWorkspace = new Map();
    let total = 0;
    for (const k of keys) {
        let v = '';
        try { v = localStorage.getItem(k) || ''; } catch (e) {}
        const bytes = (k.length + v.length) * 2;
        total += bytes;
        entries.push({ key: k, bytes, scope: _scopeOfKey(k) });
        const sc = _scopeOfKey(k);
        if (sc) byWorkspace.set(sc, (byWorkspace.get(sc) || 0) + bytes);
    }
    entries.sort((a, b) => b.bytes - a.bytes);

    // NOTE: navigator.storage.estimate() is ORIGIN-WIDE — usage includes the
    // IndexedDB session/baseline stores (which dwarf localStorage) and quota is
    // the whole-origin budget, typically many gigabytes. Using it as the
    // eviction ratio would read ~1% while localStorage is completely full.
    // So we measure localStorage exactly and compare against a quota estimate.
    let quota = null, usage = null;
    try {
        if (navigator.storage && typeof navigator.storage.estimate === 'function') {
            const est = await navigator.storage.estimate();
            if (est) {
                quota = typeof est.quota === 'number' ? est.quota : null;
                usage = typeof est.usage === 'number' ? est.usage : null;
            }
        }
    } catch (e) {}

    // No browser exposes a localStorage-specific quota. Chrome/Firefox allow
    // ~10 MB per origin for localStorage; Safari is much smaller. Take the
    // smaller of 10 MB and the origin quota so a tight origin isn't misread as
    // having headroom.
    const TEN_MB = 10 * 1024 * 1024;
    const lsQuota = (quota && quota < TEN_MB) ? quota : TEN_MB;
    const ratio = total / lsQuota;
    const scopes = [...byWorkspace.entries()]
        .map(([scope, bytes]) => ({ scope, bytes }))
        .sort((a, b) => b.bytes - a.bytes);

    _budgetCache = { at: Date.now(), total, entries, scopes, quota, usage, lsQuota, ratio, active: _activeWorkspaceKey() };
    _budgetCacheAt = Date.now();
    window.__wbStorageBudget = _budgetCache;
    return _budgetCache;
}

function _fmtMB(bytes) {
    if (typeof bytes !== 'number') return '?';
    const mb = bytes / (1024 * 1024);
    return mb >= 1 ? `${mb.toFixed(1)} MB` : `${Math.round(bytes / 1024)} KB`;
}

/* Friendly name for a scope, using the workspace catalog when it has one. */
function _scopeLabel(scope) {
    if (!scope) return 'workspace';
    try {
        const folders = typeof window.getRecentFolders === 'function' ? window.getRecentFolders() : [];
        for (const f of folders) {
            if (!f || typeof f !== 'object') continue;
            if (f.storageKey === scope) return f.name || scope;
        }
    } catch (e) {}
    // Drop the derived-hash tail: webdav_Ion-tmp_1z9x8b7a -> Ion-tmp
    const m = /^(?:webdav|virtual)_(.+?)_[0-9a-z]{6,}$/i.exec(scope);
    return m ? m[1] : scope;
}

/* Human-readable summary.
   Denominator: localStorage's own estimated limit (b.lsQuota) — NOT
   navigator.storage.estimate().quota, which is the ORIGIN quota and printed as
   nonsense like "100% of 434380.0 MB" for a 10 MB localStorage.
   Framing: the problem is usually the AGGREGATE across many workspace scopes,
   not one fat key, so lead with the aggregate and only name a workspace when it
   genuinely dominates. */
function formatStorageBudget(b) {
    if (!b) return 'Browser storage is full.';
    const pct = Math.round((b.ratio || 0) * 100);
    const denom = _fmtMB(b.lsQuota || _DEFAULT_LS_QUOTA_BYTES);
    const head = `local storage ${pct}% full (${_fmtMB(b.total)} of ~${denom})`;

    const scopes = b.scopes || [];
    if (!scopes.length) {
        if (b.entries && b.entries.length) {
            return `${head}; largest key: ${b.entries[0].key} (${_fmtMB(b.entries[0].bytes)})`;
        }
        return head;
    }

    const wsTotal = scopes.reduce((n, s) => n + s.bytes, 0);
    const top = scopes[0];
    const names = scopes.slice(0, 3)
        .map((s) => `'${_scopeLabel(s.scope)}' ${_fmtMB(s.bytes)}`)
        .join(', ');
    const more = scopes.length > 3 ? ` +${scopes.length - 3} more` : '';

    // Only call out a single holder when it really dominates (>40% of the cached
    // total and at least 2x the next); otherwise the honest message is "spread
    // across N workspaces", which is the case that actually fills the quota.
    const dominates = top.bytes >= 0.4 * wsTotal && (!scopes[1] || top.bytes >= 2 * scopes[1].bytes);
    if (dominates) {
        return `${head}; ${_fmtMB(wsTotal)} of tool/viewer caches across ${scopes.length} workspace(s), mostly '${_scopeLabel(top.scope)}' (${_fmtMB(top.bytes)})`;
    }
    return `${head}; ${_fmtMB(wsTotal)} of tool/viewer caches spread across ${scopes.length} workspace(s): ${names}${more}`;
}
/* --- Eviction ----------------------------------------------------------- *
 *
 * Candidate discovery is driven by enumerating localStorage keys, NEVER by
 * iterating the recency index. That distinction is the whole fix: if candidates
 * came from the index, a profile whose index was lost or unwriteable (the exact
 * state a full localStorage produces) would yield zero candidates and eviction
 * would silently do nothing. The index is used only to ORDER candidates —
 * least-recently-used first — and scopes with unknown recency sort last so we
 * never delete a workspace we have simply not observed yet. */

/* All scopes with live keys in localStorage, with their total byte size. */
async function _enumerateScopes() {
    await _loadScopeIndexAsync();
    const byScope = new Map();
    for (const k of _lsKeys()) {
        const sc = _scopeOfKey(k);
        if (!sc) continue;
        let v = '';
        try { v = localStorage.getItem(k) || ''; } catch (e) {}
        byScope.set(sc, (byScope.get(sc) || 0) + (k.length + v.length) * 2);
    }
    // Include indexed-but-currently-empty scopes so they can be purged from the
    // index; they contribute 0 bytes and sort last.
    for (const sc of Object.keys(_loadScopeIndex())) {
        if (sc && !byScope.has(sc)) byScope.set(sc, 0);
    }
    return byScope;
}

/* Eviction order: least-recently-used first.

   Tie-break is LARGEST footprint first, deliberately the opposite of "delete
   the smallest thing". On a first-ever run _touchWorkspaceScopes() stamps every
   scope with the same timestamp, so recency ties for all of them — and we stop
   as soon as usage falls under the threshold or the resident floor is reached.
   Shedding the fattest scope first gets us under the line in the fewest
   deletions, so fewer workspaces lose their cache overall. */
function _scopeEvictionOrder(byScope, idx, activeKey) {
    return [...byScope.entries()]
        .filter(([sc]) => sc && sc !== activeKey)
        .sort((a, b) => {
            const ta = idx[a[0]];
            const tb = idx[b[0]];
            const ka = typeof ta === 'number' && ta > 0;
            const kb = typeof tb === 'number' && tb > 0;
            // An unindexed scope is unknown, not old — never evict it ahead of
            // something we have actually observed.
            if (ka !== kb) return ka ? -1 : 1;
            if (ta !== tb) return ta - tb;               // LRU
            return b[1] - a[1];                          // tie: biggest first
        })
        .map(([sc]) => sc);
}

/* Delete every per-workspace cache key belonging to `wsKey`.
   Never touches global keys, the catalog, sync_*, or the active workspace. */
async function clearWorkspaceLocalCaches(wsKey) {
    const active = _activeWorkspaceKey();
    if (typeof wsKey !== 'string' || !wsKey) return { removed: 0, bytes: 0, skipped: 'empty' };
    // The workspace currently open is never evictable, whatever the recency index says.
    if (wsKey === active) return { removed: 0, bytes: 0, skipped: 'active' };
    const keys = _lsKeys().filter((k) => _scopeOfKey(k) === wsKey);
    let bytes = 0, removed = 0;
    for (const k of keys) {
        let v = '';
        try { v = localStorage.getItem(k) || ''; } catch (e) {}
        try {
            const orig = Storage && Storage.prototype && Storage.prototype._wbOrigRemove
                ? Storage.prototype._wbOrigRemove : null;
            if (orig) orig.call(window.localStorage, k);
            else window.localStorage.removeItem(k);
            bytes += (k.length + v.length) * 2;
            removed++;
        } catch (e) {}
    }
    const idx = { ..._loadScopeIndex() };
    if (idx[wsKey] !== undefined) {
        delete idx[wsKey];
        await _saveScopeIndex(idx);
    }
    if (removed) {
        _budgetCache = null;   // next budget call re-measures
        console.info(`[storage] dropped ${removed} cached key(s) for workspace '${_scopeLabel(wsKey)}' (${_fmtMB(bytes)})`);
    }
    return { removed, bytes };
}

/* Workspaces still present in the catalog (plus the active one). Everything else
   in localStorage is orphaned — the workspace was removed from the list, or was
   renamed and re-added under a new key. */
function _liveScopes() {
    const live = new Set();
    const active = _activeWorkspaceKey();
    if (active) live.add(active);
    try {
        const folders = typeof window.getRecentFolders === 'function'
            ? window.getRecentFolders()
            : (_readCatalogFallback());
        for (const f of (folders || [])) {
            if (!f || typeof f !== 'object') continue;
            // Both names: 'storageKey' is the pinned key (ensureCatalogEntry) and a
            // rename can leave a scope under the old derived name (see R1).
            if (f.storageKey) live.add(f.storageKey);
            if (f._storageKey) live.add(f._storageKey);
            try {
                if (typeof window.wsStorageName === 'function') {
                    const derived = window.wsStorageName(f);
                    if (derived) live.add(derived);
                }
            } catch (e) {}
            if (f.name) live.add(f.name);
        }
    } catch (e) {}
    return live;
}

function _readCatalogFallback() {
    try {
        const parsed = JSON.parse(localStorage.getItem('recent_folders_json') || '[]');
        return Array.isArray(parsed) ? parsed : [];
    } catch (e) { return []; }
}

/* Remove caches for workspaces no longer in the catalog.
   Candidates come from enumerating localStorage, not from the index. */
async function gcOrphanedWorkspaceScopes() {
    const live = _liveScopes();
    const active = _activeWorkspaceKey();
    const byScope = await _enumerateScopes();
    const orphans = [...byScope.keys()].filter((sc) => sc && sc !== active && !live.has(sc));
    let removed = 0, bytes = 0;
    for (const sc of orphans) {
        const res = await clearWorkspaceLocalCaches(sc);
        removed += res.removed; bytes += res.bytes;
    }
    if (orphans.length) {
        console.info(`[storage] orphan GC: ${orphans.length} workspace scope(s), ${removed} key(s), ${_fmtMB(bytes)} reclaimed`);
    }
    return { orphans, removed, bytes };
}

/* Server-persistence state for the eviction guard.
   Returns true / false / null, where null means UNKNOWN — remoteInit() has not
   resolved /api/v1/capabilities yet. Callers must treat null as "wait and
   re-check", never as "off": an earlier version read null as false, so during
   boot it always concluded there was no backstop, disabled eviction, and told
   the user they had no server copy — while the server was in fact reachable and
   hydrating normally. */
function _serverPersistence() {
    const caps = window.RemoteStore && window.RemoteStore.caps;
    if (!caps) return null;
    return caps.persistence === true;
}

async function _awaitCapabilityProbe(timeoutMs = 5000) {
    const stepMs = 250;
    for (let waited = 0; waited < timeoutMs; waited += stepMs) {
        const p = _serverPersistence();
        if (p !== null) return p;
        await new Promise((r) => setTimeout(r, stepMs));
    }
    return _serverPersistence();
}

/* Silent eviction entry point, called after boot and on workspace open.
   Candidates are enumerated from localStorage keys; the recency index only
   orders them. Orphans first, then least-recently-used, stopping as soon as
   usage is back under WB_EVICT_USAGE_FRACTION (75%).

   Guarded: with server persistence *confirmed off* we do NOT auto-evict, because
   for a WebDAV workspace running with webdav-sync-agent off, the browser copy can
   be the only place a modified built-in tool's source survives. Unknown state is
   waited on (see _awaitCapabilityProbe), not treated as off. */
async function maybeEnforceStorageBudget(opts = {}) {
    const force = !!opts.force;
    let b = await runStorageBudget({ force: true });
    if (!force && (b.ratio || 0) < WB_EVICT_USAGE_FRACTION) {
        await _touchWorkspaceScopes();
        return { evicted: [], skipped: 'under-threshold', budget: b };
    }

    let persistence = _serverPersistence();
    if (persistence === null) persistence = await _awaitCapabilityProbe();
    if (persistence === false) {
        console.warn(`[storage] ${formatStorageBudget(b)} — server persistence is off, so automatic eviction is disabled. Use Settings > Clear data to reclaim space, or run the server with --data-dir.`);
        return { evicted: [], skipped: 'no-server-backstop', budget: b };
    }
    if (persistence === null) {
        // Still unknown (server not answering). Evicting is safe — the disk copy
        // under .agent/ is authoritative regardless of sync — but say so rather
        // than implying we verified a server backstop.
        console.warn(`[storage] ${formatStorageBudget(b)} — server capabilities unknown; proceeding on the on-disk .agent/ copy alone.`);
    }

    await _touchWorkspaceScopes();
    const evicted = [];
    const live = _liveScopes();
    let scopes = await _enumerateScopes();

    // 1. Orphans: no longer in the catalog, so nothing can reach them by name.
    for (const sc of [...scopes.keys()].filter((s) => s && s !== b.active && !live.has(s))) {
        const r = await clearWorkspaceLocalCaches(sc);
        if (r.removed) evicted.push({ scope: sc, bytes: r.bytes, reason: 'orphan' });
        b = await runStorageBudget({ force: true });
        if ((b.ratio || 0) < WB_EVICT_USAGE_FRACTION) return { evicted, budget: b };
    }

    // 2. Live scopes, least-recently-used first (largest first on ties).
    //
    // Two floors, because the two states need different answers:
    //   - Steady state (crossed 75%, writes still succeeding): keep
    //     WB_MAX_WS_SCOPES resident so the workspaces you actually use stay warm.
    //     If that still leaves us over budget, stop and report rather than thrash.
    //   - Hard mode (a real quota exception fired, i.e. writes ARE failing — the
    //     state that used to break boot): shed every non-active scope until there
    //     is headroom again. Leaving the user stuck at 100% would defeat the point.
    const hard = _quotaHot || !!opts.hard;
    const floor = hard ? 1 : WB_MAX_WS_SCOPES;
    scopes = await _enumerateScopes();
    let resident = [...scopes.keys()].length;
    for (const sc of _scopeEvictionOrder(scopes, _loadScopeIndex(), b.active)) {
        if ((b.ratio || 0) < WB_EVICT_USAGE_FRACTION) break;
        if (resident <= floor) break;
        const r = await clearWorkspaceLocalCaches(sc);
        if (r.removed) {
            resident--;
            evicted.push({ scope: sc, bytes: r.bytes, reason: 'lru' });
            b = await runStorageBudget({ force: true });
        }
    }

    if (evicted.length) {
        console.info(`[storage] reclaimed ${_fmtMB(evicted.reduce((n, e) => n + e.bytes, 0))} by evicting ${evicted.length} workspace cache scope(s): ${evicted.map((e) => `'${_scopeLabel(e.scope)}' (${e.reason})`).join(', ')}`);
        // Proactive eviction at 75% stays silent (console only) — that is the
        // whole point of evicting before the wall. Only nag if writes have
        // actually started failing, which _reportHot handles.
        if (_quotaHot && typeof window.showToast === 'function' && !_hotToastShown) {
            _hotToastShown = true;
            window.showToast(`Browser storage was ${Math.round((b.ratio || 0) * 100)}% full — cleared cached tools/viewers for ${evicted.map((e) => _scopeLabel(e.scope)).join(', ')} (oldest first). They reload from disk next time you open those workspaces.`, 'info', 8000);
        }
    }
    return { evicted, budget: b };
}

/* Manual control used by the Clear Data dialog. `opts` is one of:
     { scope: 'webdav_...' }           drop that workspace's caches
     { allExceptActive: true }         drop every non-active scope */
async function clearWorkspaceCacheScopes(opts = {}) {
    const active = _activeWorkspaceKey();
    // Enumerate from localStorage rather than the recency index, so a scope is
    // cleared even if it predates the index.
    const seen = new Set();
    for (const k of _lsKeys()) {
        const sc = _scopeOfKey(k);
        if (sc) seen.add(sc);
    }
    for (const sc of Object.keys(_loadScopeIndex())) seen.add(sc);
    const scopes = opts.allExceptActive
        ? [...seen].filter((sc) => sc && sc !== active)
        : (opts.scope ? [opts.scope] : []);
    let removed = 0, bytes = 0;
    for (const sc of scopes) {
        const r = await clearWorkspaceLocalCaches(sc);
        removed += r.removed; bytes += r.bytes;
    }
    if (removed) window.showToast?.(`Cleared ${removed} cached key(s) (${_fmtMB(bytes)}) for ${scopes.length} workspace(s).`, 'success', 4000);
    return { removed, bytes, scopes };
}

/* Rows for the Clear Data dialog: every known workspace scope with its size. */
function listWorkspaceCacheScopes() {
    const b = _budgetCache;
    const active = _activeWorkspaceKey();
    const scopes = (b && b.scopes) ? b.scopes : [];
    return scopes.map((s) => ({
        scope: s.scope,
        label: _scopeLabel(s.scope),
        bytes: s.bytes,
        active: s.scope === active
    }));
}

/* --- Hot-state reporting ----------------------------------------------- */

function isStorageQuotaHot() { return _quotaHot; }

function _noteQuotaExceeded(key, err) {
    _hotFailures.set(key, (_hotFailures.get(key) || 0) + 1);
    const now = Date.now();
    // Debounce the *diagnostic* work, but flip the flag immediately.
    _quotaHot = true;
    if (now - _hotNotedAt < 5000) return;
    _hotNotedAt = now;
    _reportHot();
}

async function _reportHot() {
    let b = null;
    try { b = await runStorageBudget({ force: true }); } catch (e) {}
    const detail = _hotFailuresText();
    console.warn(
        `[storage] localStorage is full — writes are being dropped and the app keeps running without caching. `
        + `${formatStorageBudget(b)}${detail ? `; failing keys: ${detail}` : ''}`,
        b
    );

    // Try to recover. A quota exception means the steady-state threshold is long
    // past, so allow hard mode (shed every non-active scope); otherwise a profile
    // holding only a few scopes sits at 100% and stays broken all session.
    // The toast comes after eviction so it can report the outcome honestly.
    let recovered = null;
    try { recovered = await maybeEnforceStorageBudget({ force: true, hard: true }); } catch (e) {}
    const evicted = (recovered && recovered.evicted) || [];
    const freed = evicted.reduce((n, e) => n + e.bytes, 0);

    if (_hotToastShown || typeof window.showToast !== 'function') return;
    if (evicted.length && freed > 0 && recovered.budget && (recovered.budget.ratio || 0) < 1) {
        // Self-healed — informational only.
        _hotToastShown = true;
        window.showToast(
            `Browser storage was full — cleared ${evicted.length} stale workspace cache(s) (${_fmtMB(freed)}) so saving can resume, oldest first. They reload from each workspace's .agent folder.`,
            'info',
            7000
        );
        return;
    }
    _hotToastShown = true;
    const backstop = (window.RemoteStore && window.RemoteStore.caps && window.RemoteStore.caps.persistence)
        ? ' Your server copy (--data-dir) is unaffected — nothing is lost.'
        : ' Run the server with --data-dir to keep a server-side copy.';
    window.showToast(
        `Browser storage is full — local caching is off for this session. ${formatStorageBudget(b)}.${backstop} Settings > Clear Data can reclaim space.`,
        'error',
        9000
    );
}
/* --- Boot hook --------------------------------------------------------- */

/* Stamped when a workspace is opened / switched, so recency survives reloads.
   Async (IndexedDB-backed); callers fire-and-forget. */
function noteWorkspaceScopeUsed(wsKey) {
    try {
        const key = wsKey || _activeWorkspaceKey();
        if (!key) return Promise.resolve();
        return _loadScopeIndexAsync()
            .then((loaded) => {
                const idx = { ...loaded };
                idx[key] = Date.now();
                return _saveScopeIndex(idx);
            })
            .catch(() => {});
    } catch (e) { return Promise.resolve(); }
}

function _bootHook() {
    try {
        _touchWorkspaceScopes().catch(() => {});
        // Give hydration a beat so the budget reflects hydrated settings and
        // remoteInit has resolved /api/v1/capabilities, then enforce. Never
        // awaited by boot; failures are strictly non-fatal.
        const go = () => { maybeEnforceStorageBudget().catch(() => {}); };
        if (document.readyState === 'complete') setTimeout(go, 1500);
        else window.addEventListener('load', () => setTimeout(go, 1500), { once: true });
    } catch (e) {}
}

if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', _bootHook, { once: true });
    } else {
        _bootHook();
    }
}

/* --- Expose ------------------------------------------------------------ */

if (typeof window !== 'undefined') {
    window.isQuotaExceeded = isQuotaExceeded;
    window.lsSafeSet = lsSafeSet;
    window.lsRead = lsRead;
    window.isStorageQuotaHot = isStorageQuotaHot;
    window.noteQuotaExceeded = _noteQuotaExceeded;
    window.runStorageBudget = runStorageBudget;
    window.formatStorageBudget = formatStorageBudget;
    window.noteWorkspaceScopeUsed = noteWorkspaceScopeUsed;
    window.clearWorkspaceLocalCaches = clearWorkspaceLocalCaches;
    window.clearWorkspaceCacheScopes = clearWorkspaceCacheScopes;
    window.gcOrphanedWorkspaceScopes = gcOrphanedWorkspaceScopes;
    window.maybeEnforceStorageBudget = maybeEnforceStorageBudget;
    window.listWorkspaceCacheScopes = listWorkspaceCacheScopes;
    window.WB_MAX_WS_SCOPES = WB_MAX_WS_SCOPES;
    window.WB_EVICT_USAGE_FRACTION = WB_EVICT_USAGE_FRACTION;
    window.WB_WS_SCOPED_PREFIXES = WB_WS_SCOPED_PREFIXES;
}

export {
    isQuotaExceeded, lsSafeSet, lsRead, isStorageQuotaHot, _noteQuotaExceeded, runStorageBudget,
    formatStorageBudget, noteWorkspaceScopeUsed, clearWorkspaceLocalCaches,
    clearWorkspaceCacheScopes, gcOrphanedWorkspaceScopes, maybeEnforceStorageBudget,
    listWorkspaceCacheScopes, WB_MAX_WS_SCOPES, WB_EVICT_USAGE_FRACTION,
    WB_WS_SCOPED_PREFIXES, WB_WS_SCOPES_KEY
};
