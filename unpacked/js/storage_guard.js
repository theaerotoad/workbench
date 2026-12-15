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

/* --- Recency index ----------------------------------------------------- */

function _loadScopeIndex() {
    try {
        const parsed = JSON.parse(localStorage.getItem(WB_WS_SCOPES_KEY) || '{}');
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch (e) {}
    return {};
}

/* Record that `wsKey` was just used, and pick up any scope present in
   localStorage that the index has never seen (first sighting stamps it now, so a
   scope is never an eviction candidate on the very load we discover it). */
function _touchWorkspaceScopes() {
    const idx = _loadScopeIndex();
    const now = Date.now();
    const active = _activeWorkspaceKey();
    let changed = false;
    if (active && !idx[active]) { idx[active] = now; changed = true; }
    for (const k of _lsKeys()) {
        const sc = _scopeOfKey(k);
        if (sc && idx[sc] === undefined) { idx[sc] = now; changed = true; }
    }
    if (changed) _rawSet(WB_WS_SCOPES_KEY, JSON.stringify(idx));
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

/* For keys that must not be treated as synced settings (sync_*, internal state). */
function _rawSet(key, value) {
    try {
        const orig = Storage && Storage.prototype && Storage.prototype._wbOrigSet
            ? Storage.prototype._wbOrigSet : null;
        if (orig) orig.call(window.localStorage, key, value);
        else window.localStorage.setItem(key, value);
        return true;
    } catch (e) {
        if (isQuotaExceeded(e)) _noteQuotaExceeded(key, e);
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

    _budgetCache = { at: Date.now(), total, entries, scopes, quota, usage, ratio, active: _activeWorkspaceKey() };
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

function formatStorageBudget(b) {
    if (!b) return 'Browser storage is full.';
    const parts = [];
    parts.push(b.quota
        ? `browser storage at ${Math.round((b.ratio || 0) * 100)}% of ${_fmtMB(b.quota)}`
        : `browser storage is full (${_fmtMB(b.total)} used)`);
    if (b.scopes && b.scopes.length) {
        const top = b.scopes[0];
        parts.push(`largest holder: '${_scopeLabel(top.scope)}' (${_fmtMB(top.bytes)} of tool/viewer/config caches)`);
    } else if (b.entries && b.entries.length) {
        parts.push(`largest key: ${b.entries[0].key} (${_fmtMB(b.entries[0].bytes)})`);
    }
    return parts.join('; ');
}

/* --- Eviction ---------------------------------------------------------- */

function _scopeIndexOrder(idx, activeKey) {
    // Oldest first, active always last (evicted last, i.e. effectively never).
    return Object.keys(idx)
        .filter((sc) => sc && sc !== activeKey)
        .sort((a, b) => (idx[a] || 0) - (idx[b] || 0));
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
    const idx = _loadScopeIndex();
    if (idx[wsKey] !== undefined) {
        delete idx[wsKey];
        _rawSet(WB_WS_SCOPES_KEY, JSON.stringify(idx));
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

/* Remove caches for workspaces no longer in the catalog. */
async function gcOrphanedWorkspaceScopes() {
    const live = _liveScopes();
    const idx = _touchWorkspaceScopes();
    const active = _activeWorkspaceKey();
    const orphans = Object.keys(idx).filter((sc) => sc && sc !== active && !live.has(sc));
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

/* Silent eviction entry point, called after boot (see _bootHook below).
   Order: orphans first, then least-recently-used live scopes, stopping as soon
   as usage is back under WB_EVICT_USAGE_FRACTION (75%).

   Guarded: with server persistence off we do NOT auto-evict, because for a WebDAV
   workspace running with webdav-sync-agent off, the browser copy can be the only
   place a *modified built-in tool's source* survives. Without a server we fall
   back to reporting + the manual Clear-Data control. */
async function maybeEnforceStorageBudget(opts = {}) {
    const force = !!opts.force;
    let b = await runStorageBudget({ force: true });
    if (!force && (b.ratio || 0) < WB_EVICT_USAGE_FRACTION) {
        _touchWorkspaceScopes();
        return { evicted: [], skipped: 'under-threshold', budget: b };
    }

    const persistence = !!(window.RemoteStore && window.RemoteStore.caps && window.RemoteStore.caps.persistence);
    if (!persistence) {
        console.warn(`[storage] ${formatStorageBudget(b)} — no server persistence configured, so automatic eviction is disabled. Use Settings > Clear Data to reclaim space.`);
        return { evicted: [], skipped: 'no-server-backstop', budget: b };
    }

    _touchWorkspaceScopes();
    const evicted = [];

    // 1. Orphans: not in the catalog, so nothing can reach them by name.
    const live = _liveScopes();
    const idx0 = _loadScopeIndex();
    for (const sc of Object.keys(idx0).filter((s) => s && s !== b.active && !live.has(s))) {
        const r = await clearWorkspaceLocalCaches(sc);
        if (r.removed) evicted.push({ scope: sc, bytes: r.bytes, reason: 'orphan' });
        b = await runStorageBudget({ force: true });
        if ((b.ratio || 0) < WB_EVICT_USAGE_FRACTION) return { evicted, budget: b };
    }

    // 2. Live scopes, strictly least-recently-used first.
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
    let resident = Object.keys(_loadScopeIndex()).filter((sc) => sc).length;
    for (const sc of _scopeIndexOrder(_loadScopeIndex(), b.active)) {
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

/* Stamped when a workspace is opened / switched, so recency survives reloads. */
function noteWorkspaceScopeUsed(wsKey) {
    try {
        const key = wsKey || _activeWorkspaceKey();
        if (!key) return;
        const idx = _loadScopeIndex();
        idx[key] = Date.now();
        _rawSet(WB_WS_SCOPES_KEY, JSON.stringify(idx));
    } catch (e) {}
}

function _bootHook() {
    try {
        _touchWorkspaceScopes();
        // Give hydration a beat so the budget reflects hydrated settings, then
        // enforce. Never awaited by boot; failures are strictly non-fatal.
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
