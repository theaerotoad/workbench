// storage_status.js - Discreet header pill showing storage nature + browser storage usage.
//
// The pill icon reports attachment: 'cloud' when a server.py is present
// (getServerInfo), 'computer' when freestanding (static build / opened
// locally). These read clearly apart at 14px, unlike dns/storage, which
// both render as stacked horizontal bars. LocalStorage pressure (ok / warn / hot, driven by the same
// WB_EVICT_USAGE_FRACTION threshold as eviction plus isStorageQuotaHot())
// is shown as a color on the icon and the pill text, not as a separate
// dot. The workspace backend (local / WebDAV / virtual) and server
// persistence (RemoteStore.caps.persistence) are reported in the popover;
// caps === null means UNKNOWN (remoteInit has not resolved yet), never
// "off". This module never writes to localStorage and never throws into
// boot or header rendering: every external read is typeof-guarded and
// every async gather is fail-soft, rendering a neutral "—" state instead.

const STORAGE_STATUS_POLL_MS = 30000;
const STORAGE_STATUS_DEFAULT_THRESHOLD = 0.75;

let _bound = false;
let _open = false;
let _pollTimer = null;
let _lastBudget = null;
let _lastState = null;

/* --- Pure state computation (no DOM, no I/O) ---------------------------- */

function storageBackendOf(rootHandle) {
    if (!rootHandle) return 'none';
    if (rootHandle.isVirtual) return 'virtual';
    if (rootHandle.isWebDAV) return 'webdav';
    return 'local';
}

function storageAttachmentIcon(server) {
    return server ? 'cloud' : 'computer';
}

function storageBackendLine(backend, rootHandle) {
    const name = rootHandle && (rootHandle.displayName || rootHandle.name) ? ` (${rootHandle.displayName || rootHandle.name})` : '';
    if (backend === 'webdav') return `Workspace: WebDAV (server)${name}`;
    if (backend === 'virtual') return `Workspace: Virtual (browser only)${name}`;
    if (backend === 'local') return `Workspace: Local folder${name}`;
    return 'No workspace open';
}

function storageServerLine(serverInfo) {
    return serverInfo ? 'Server: connected (server.py)' : 'Server: not detected (static build or unreachable)';
}

function storagePersistenceLine(caps) {
    if (!caps) return 'Server persistence: checking…';
    return caps.persistence === true ? 'Server persistence: on (--data-dir)' : 'Server persistence: off (browser only)';
}

function storagePressureOf(budget, isHot, threshold) {
    if (isHot) return 'hot';
    if (budget && typeof budget.ratio === 'number' && budget.ratio >= threshold) return 'warn';
    return 'ok';
}

/* Derive the full render state from already-gathered signals. */
function computeStorageStatus(signals) {
    const s = signals || {};
    const backend = storageBackendOf(s.rootHandle);
    const threshold = (typeof s.threshold === 'number' && s.threshold > 0) ? s.threshold : STORAGE_STATUS_DEFAULT_THRESHOLD;
    const pressure = storagePressureOf(s.budget, !!s.isHot, threshold);
    const server = !!s.serverInfo;
    return {
        backend,
        server,
        icon: storageAttachmentIcon(server),
        persistence: !s.caps ? 'unknown' : (s.caps.persistence === true ? 'persisted' : 'not-persisted'),
        pressure,
        budget: s.budget || null
    };
}

function fmtStorageBytes(bytes) {
    if (typeof bytes !== 'number' || !isFinite(bytes)) return '?';
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    return `${Math.round(bytes / 1024)} KB`;
}

function storagePillText(state) {
    const b = state && state.budget;
    if (!b || typeof b.total !== 'number') return '—';
    return `${fmtStorageBytes(b.total)} · ${Math.round((b.ratio || 0) * 100)}%`;
}

function storagePressureClass(state) {
    const p = state && state.pressure;
    if (p === 'hot') return 'storage-status-hot';
    if (p === 'warn') return 'storage-status-warn';
    return 'storage-status-ok';
}

/* --- DOM rendering ------------------------------------------------------ */

function _els() {
    return {
        pill: document.getElementById('btn-storage-status'),
        icon: document.getElementById('storage-status-icon'),
        text: document.getElementById('storage-status-text'),
        overlay: document.getElementById('storage-status-popover-overlay'),
        popover: document.getElementById('storage-status-popover'),
        lines: document.getElementById('storage-status-lines'),
        origin: document.getElementById('storage-status-origin'),
        scopes: document.getElementById('storage-status-scopes')
    };
}

function _setLine(container, label, value) {
    const row = document.createElement('div');
    row.className = 'storage-status-line';
    const k = document.createElement('span');
    k.className = 'storage-status-line-key';
    k.textContent = label;
    const v = document.createElement('span');
    v.className = 'storage-status-line-value';
    v.textContent = value;
    row.appendChild(k);
    row.appendChild(v);
    container.appendChild(row);
}

function _renderPopover(els, state) {
    if (!els.popover || !els.lines) return;
    const b = state.budget;
    els.lines.textContent = '';
    _setLine(els.lines, 'Workspace', storageBackendLine(state.backend, window.rootHandle || null).replace(/^Workspace: /, ''));
    _setLine(els.lines, 'Server', storageServerLine(state.server ? {} : null).replace(/^Server: /, ''));
    _setLine(els.lines, 'Persistence', storagePersistenceLine(window.RemoteStore ? window.RemoteStore.caps : null).replace(/^Server persistence: /, ''));

    if (b && typeof window.formatStorageBudget === 'function') {
        try { _setLine(els.lines, 'Storage', window.formatStorageBudget(b)); } catch (e) {}
    } else if (b) {
        _setLine(els.lines, 'Storage', `local storage ${Math.round((b.ratio || 0) * 100)}% full (${fmtStorageBytes(b.total)})`);
    } else {
        _setLine(els.lines, 'Storage', 'Measuring…');
    }

    if (els.origin) {
        if (b && typeof b.usage === 'number' && typeof b.quota === 'number') {
            els.origin.textContent = `Origin storage (IndexedDB included): ${fmtStorageBytes(b.usage)} of ${fmtStorageBytes(b.quota)}`;
            els.origin.style.display = '';
        } else {
            els.origin.style.display = 'none';
        }
    }
    if (els.scopes) {
        els.scopes.textContent = '';
        const scopes = (b && Array.isArray(b.scopes)) ? b.scopes.slice(0, 3) : [];
        if (scopes.length) {
            const head = document.createElement('div');
            head.className = 'storage-status-scopes-head';
            head.textContent = 'Top workspace caches';
            els.scopes.appendChild(head);
            scopes.forEach((sc) => {
                const row = document.createElement('div');
                row.className = 'storage-status-scope';
                const label = (sc && sc.scope) ? String(sc.scope) : 'workspace';
                row.textContent = `${label} — ${fmtStorageBytes(sc && sc.bytes)}`;
                els.scopes.appendChild(row);
            });
            els.scopes.style.display = '';
        } else {
            els.scopes.style.display = 'none';
        }
    }
}

function _render(state) {
    const els = _els();
    if (!els.pill) return;
    if (els.icon) els.icon.textContent = state.icon;
    if (els.text) els.text.textContent = storagePillText(state);
    els.pill.className = 'storage-status-pill ' + storagePressureClass(state);
    els.pill.classList.toggle('is-hot', state.pressure === 'hot');
    els.pill.classList.toggle('is-warn', state.pressure === 'warn');
    els.pill.title = `Storage: ${storageBackendLine(state.backend, window.rootHandle || null)} · ${storagePillText(state)}`;
    els.pill.setAttribute('aria-expanded', _open ? 'true' : 'false');
    if (_open) _renderPopover(els, state);
}

/* --- Gathering (fail-soft) ---------------------------------------------- */

async function _gather() {
    let budget = null;
    try {
        if (typeof window.runStorageBudget === 'function') budget = await window.runStorageBudget();
    } catch (e) { budget = null; }
    let serverInfo = null;
    try {
        if (typeof window.getServerInfo === 'function') serverInfo = await window.getServerInfo();
    } catch (e) { serverInfo = null; }
    let isHot = false;
    try { isHot = typeof window.isStorageQuotaHot === 'function' ? !!window.isStorageQuotaHot() : false; } catch (e) {}
    const threshold = (typeof window.WB_EVICT_USAGE_FRACTION === 'number') ? window.WB_EVICT_USAGE_FRACTION : STORAGE_STATUS_DEFAULT_THRESHOLD;
    const caps = (window.RemoteStore && typeof window.RemoteStore === 'object') ? window.RemoteStore.caps : null;
    return { budget, serverInfo, isHot, threshold, caps, rootHandle: window.rootHandle || null };
}

async function refreshStorageStatus(opts) {
    try {
        if (_open && !(opts && opts.force)) return; // never re-measure while popover is open unless Refresh
        const signals = await _gather();
        _lastBudget = signals.budget;
        _lastState = computeStorageStatus(signals);
        _render(_lastState);
    } catch (e) {
        try {
            _lastState = computeStorageStatus({ rootHandle: window.rootHandle || null });
            _render(_lastState);
        } catch (ignored) {}
    }
}

function hideStorageStatusPopover() {
    _open = false;
    const els = _els();
    if (els.overlay) els.overlay.style.display = 'none';
    if (els.pill) {
        els.pill.classList.remove('active');
        els.pill.setAttribute('aria-expanded', 'false');
    }
}

function showStorageStatusPopover() {
    const els = _els();
    if (!els.overlay) return;
    _open = true;
    if (_lastState) _render(_lastState);
    els.overlay.style.display = 'block';
    if (els.pill) els.pill.classList.add('active');
}

function toggleStorageStatusPopover() {
    if (_open) { hideStorageStatusPopover(); return; }
    showStorageStatusPopover();
    // Re-measure so the popover shows current figures (cached unless stale).
    refreshStorageStatus({ force: false });
}

function _onDocumentClick(e) {
    if (!_open) return;
    const els = _els();
    if (els.overlay && e.target === els.overlay) { hideStorageStatusPopover(); return; }
    if (els.popover && els.popover.contains(e.target)) return;
    if (els.pill && els.pill.contains(e.target)) return;
    hideStorageStatusPopover();
}

function _onKeyDown(e) {
    if (e.key === 'Escape' && _open) { e.preventDefault(); hideStorageStatusPopover(); }
}

function _bind() {
    if (_bound) return;
    const els = _els();
    if (!els.pill) return; // fixture/template not present yet; retry on next kickoff
    _bound = true;
    els.pill.addEventListener('click', (e) => { e.stopPropagation(); toggleStorageStatusPopover(); });
    const refreshBtn = document.getElementById('btn-storage-refresh');
    if (refreshBtn) refreshBtn.addEventListener('click', (e) => { e.stopPropagation(); refreshStorageStatus({ force: true }); });
    const clearBtn = document.getElementById('btn-storage-clear');
    if (clearBtn) clearBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        hideStorageStatusPopover();
        if (typeof window.openSettingsModal === 'function') {
            window.openSettingsModal('data', { focusClearData: true });
            const card = document.getElementById('danger-zone-footer');
            if (card) card.scrollIntoView({ block: 'start' });
            const first = document.getElementById('cleardata-opt-checkpoints');
            if (first) first.focus();
        }
    });
    document.addEventListener('click', _onDocumentClick);
    document.addEventListener('keydown', _onKeyDown);
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden) refreshStorageStatus();
    });
    window.addEventListener('storage', () => refreshStorageStatus());
    if (!_pollTimer) _pollTimer = setInterval(() => refreshStorageStatus(), STORAGE_STATUS_POLL_MS);
}

function _kickoff() {
    _bind();
    refreshStorageStatus();
    try {
        if (window.remoteReady && typeof window.remoteReady.then === 'function') {
            window.remoteReady.then(() => refreshStorageStatus()).catch(() => {});
        }
    } catch (e) {}
}

// Kick off as soon as the module evaluates, mirroring server_info.js:111-117.
if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', _kickoff, { once: true });
    } else {
        _kickoff();
    }
}

// --- AST_EXPORTS_START ---
window.refreshStorageStatus = refreshStorageStatus;
window.toggleStorageStatusPopover = toggleStorageStatusPopover;
window.hideStorageStatusPopover = hideStorageStatusPopover;
window.computeStorageStatus = computeStorageStatus;
window.storagePillText = storagePillText;
window.storagePressureClass = storagePressureClass;
window.storageAttachmentIcon = storageAttachmentIcon;
window.storageBackendLine = storageBackendLine;
window.storageServerLine = storageServerLine;
window.storagePersistenceLine = storagePersistenceLine;
// --- AST_EXPORTS_END ---
