// --- _isInsideToolModelPicker.js ---
function _isInsideToolModelPicker(path) {
    return !!(_toolModelPicker.el && (path.includes(_toolModelPicker.el) || path.includes(_toolModelPicker.overlay)));
}

// --- AST_EXPORTS_START ---
window._isInsideToolModelPicker = _isInsideToolModelPicker;
// --- AST_EXPORTS_END ---

// --- _permSwitchBtn.js ---
// Kit markup: .s-segment[data-s-value] inside .s-segmented[data-tool].
function _permSwitchBtn(target) {
    const btn = target && target.closest ? target.closest('.s-segment[data-s-value]') : null;
    return (btn && btn.closest('.s-segmented[data-tool]') && toolsListEl.contains(btn)) ? btn : null;
}

// --- AST_EXPORTS_START ---
window._permSwitchBtn = _permSwitchBtn;
// --- AST_EXPORTS_END ---

// --- _tmpEnsure.js ---
function _tmpEnsure() {
    if (_toolModelPicker.el) return;
    const overlay = document.createElement('div');
    overlay.id = 'tool-model-overlay';
    const dd = document.createElement('div');
    dd.id = 'tool-model-dropdown';
    dd.innerHTML = `<div id="tool-model-search-wrap">
            <input type="text" id="tool-model-search" placeholder="Filter models..." autocomplete="off" />
            <button type="button" id="tool-model-config-btn" title="Edit .agent/models.json"><span class="icon">settings</span></button>
        </div>
        <div id="tool-model-list"></div>`;
    document.body.appendChild(overlay);
    document.body.appendChild(dd);
    const P = _toolModelPicker;
    P.overlay = overlay; P.el = dd;
    P.search = dd.querySelector('#tool-model-search');
    P.list = dd.querySelector('#tool-model-list');
    overlay.addEventListener('click', closeToolModelPicker);
    dd.querySelector('#tool-model-config-btn').addEventListener('click', (e) => {
        e.stopPropagation();
        closeToolModelPicker();
        openModelsModal();
    });
    P.search.addEventListener('input', (e) => { P.filter = e.target.value; P.idx = 0; _tmpRender(); });
    P.search.addEventListener('keydown', (e) => {
        const entries = _tmpEntries();
        if (e.key === 'ArrowDown') { e.preventDefault(); P.idx = Math.min(P.idx + 1, entries.length - 1); _tmpRender(); }
        else if (e.key === 'ArrowUp') { e.preventDefault(); P.idx = Math.max(P.idx - 1, 0); _tmpRender(); }
        else if (e.key === 'Enter') { e.preventDefault(); const en = entries[P.idx]; if (en) _tmpPick(en); }
        else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeToolModelPicker(); }
    });
}

// --- AST_EXPORTS_START ---
window._tmpEnsure = _tmpEnsure;
// --- AST_EXPORTS_END ---

// --- _tmpEntries.js ---
function _tmpEntries() {
    const P = _toolModelPicker;
    const f = (P.filter || '').toLowerCase();
    const list = getAllModelEntries().filter(e => (!P.types || P.types.includes(e.type)) && (!f || (e.displayName || e.name).toLowerCase().includes(f) || e.providerName.toLowerCase().includes(f)));
    if (P.allowDefault) {
        const defLabel = P.defaultLabel || 'Active chat model (default)';
        const defSub = P.defaultSubLabel || 'inherit';
        if (!f || defLabel.toLowerCase().includes(f) || defSub.toLowerCase().includes(f) || 'default'.includes(f)) {
            return [{ uuid: '', name: defLabel, displayName: defLabel, providerName: defSub, isDefaultOption: true }, ...list];
        }
    }
    return list;
}

// --- AST_EXPORTS_START ---
window._tmpEntries = _tmpEntries;
// --- AST_EXPORTS_END ---

// --- _tmpPick.js ---
function _tmpPick(entry) {
    const P = _toolModelPicker;
    const id = entry.isDefaultOption ? '' : entry.uuid;
    const cb = P.onPick;
    closeToolModelPicker();
    if (cb) cb(id, entry.isDefaultOption ? null : entry);
}

// --- AST_EXPORTS_START ---
window._tmpPick = _tmpPick;
// --- AST_EXPORTS_END ---

// --- _tmpRender.js ---
function _tmpRender() {
    const P = _toolModelPicker;
    const entries = _tmpEntries();
    if (!entries.length) {
        P.list.innerHTML = `<div class="msd-empty">No models found${P.filter ? ' for filter' : ''}</div>`;
        return;
    }
    P.idx = Math.min(P.idx, entries.length - 1);
    const curEntry = P.current ? findModelEntryById(P.current) : null;
    P.list.innerHTML = entries.map((e, i) => {
        const isCurrent = e.isDefaultOption ? !P.current : (!!curEntry && curEntry.uuid === e.uuid);
        const classes = ['msd-item'];
        if (i === P.idx) classes.push('highlighted');
        if (isCurrent) classes.push('current');
        return `<div class="${classes.join(' ')}" data-idx="${i}" title="${escapeHTML(e.name)} — ${escapeHTML(e.providerName)}">
            <span class="msd-item-name">${escapeHTML(e.displayName || e.name)}${isCurrent ? ' ✓' : ''}${e.vision ? ' <span class="icon msd-vision-icon" title="Supports vision (image input)">visibility</span>' : ''}</span>
            <span class="msd-item-provider">${escapeHTML(e.providerName)}</span>
        </div>`;
    }).join('');
    P.list.querySelectorAll('.msd-item').forEach(el => {
        el.addEventListener('click', () => {
            const en = entries[Number(el.getAttribute('data-idx'))];
            if (en) _tmpPick(en);
        });
    });
}

// --- AST_EXPORTS_START ---
window._tmpRender = _tmpRender;
// --- AST_EXPORTS_END ---

// --- applyGroupPermission.js ---
function applyGroupPermission(panel, val) {
    const switches = Array.from(panel.querySelectorAll('.s-segmented[data-tool]'));
    switches.forEach(sw => {
        setToolPermission(sw.getAttribute('data-tool'), val);
        sw.querySelectorAll('.s-segment').forEach(b => {
            b.classList.toggle('s-segment--active', b.dataset.sValue === val);
        });
    });
}

// --- AST_EXPORTS_START ---
window.applyGroupPermission = applyGroupPermission;
// --- AST_EXPORTS_END ---

// --- checkPermission.js ---
let _nextPermReqId = 1;
let _activePermReqId = null;

async function checkPermission(toolName, actionDesc, sessionId, opts = {}) {
    const tool = toolRegistry[toolName];
    let level = tool ? (tool.permission || 'ask') : 'ask';
    if (typeof window.getWorkspaceToolsConfig === 'function') {
        const cfg = window.getWorkspaceToolsConfig();
        if (cfg && cfg.permissions && cfg.permissions[toolName]) {
            level = cfg.permissions[toolName];
        }
    }
    if (level === 'never') {
        return { allowed: false, error: `Tool '${toolName}' is disabled in permissions (never).` };
    }
    if (level === 'always') {
        return { allowed: true };
    }

    // Subagent toolsets are read-only by construction. Under 'auto' we skip the per-call
    // prompt instead of interrupting for every read. The `never` level above still wins
    // and the default 'ask' mode behaves exactly as before.
    //
    // Delegate to isEligibleForSubagent rather than getToolIOKind so this cannot approve
    // anything the engine would not have put in the toolset: the IO classifier alone
    // ignores `interactive` and does not scan for git/model/write APIs in the source.
    if (opts && opts.subagentId && level === 'ask'
        && typeof window.subagentsCore?.isEligibleForSubagent === 'function'
        && window.subagentsCore.getPermissionMode?.() === 'auto'
        && window.subagentsCore.isEligibleForSubagent(toolName)) {
        return { allowed: true };
    }

    const sid = sessionId || state.activeSessionId;
    const reqId = _nextPermReqId++;
    const subagentId = (opts && opts.subagentId) ? String(opts.subagentId) : null;
    const subagentLabel = (opts && opts.subagentLabel) ? String(opts.subagentLabel) : null;
    const timeoutMs = (opts && typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0)
        ? opts.timeoutMs
        : 0;

    const result = await new Promise(resolve => {
        const req = {
            reqId,
            sessionId: sid,
            toolName,
            actionDesc,
            subagentId,
            subagentLabel,
            timeoutId: null,
            resolve
        };
        if (timeoutMs > 0) {
            req.timeoutId = setTimeout(() => {
                const idx = permQueue.findIndex(r => r.reqId === reqId);
                if (idx === -1) return;
                const [expired] = permQueue.splice(idx, 1);
                if (_activePermReqId === reqId) _activePermReqId = null;
                if (expired && expired.resolve) {
                    expired.resolve({
                        approved: false,
                        timedOut: true,
                        reason: 'Permission prompt timed out (no user response)'
                    });
                }
                refreshPermBanner();
            }, timeoutMs);
        }
        permQueue.push(req);
        refreshPermBanner();
    });

    const approved = result.approved;
    if (approved) return { allowed: true, error: null };
    if (result.timedOut) {
        return { allowed: false, timedOut: true, error: result.reason || 'Permission prompt timed out (no user response)' };
    }
    return { allowed: false, error: result.reason ? `Permission denied by user. Reason: ${result.reason}` : "Permission denied by user." };
}

function cancelPendingPermissionsForSession(sid, reason = 'Cancelled - generation stopped') {
    const targetSid = sid || state.activeSessionId;
    const removed = [];
    for (let i = permQueue.length - 1; i >= 0; i--) {
        if (permQueue[i].sessionId === targetSid) {
            const [req] = permQueue.splice(i, 1);
            if (req.timeoutId) { clearTimeout(req.timeoutId); req.timeoutId = null; }
            if (req.reqId === _activePermReqId) _activePermReqId = null;
            removed.push(req);
        }
    }
    if (!removed.length) return 0;
    removed.reverse().forEach(req => {
        if (req && req.resolve) req.resolve({ approved: false, reason });
    });
    if (targetSid === state.activeSessionId && typeof permRejectReason !== 'undefined' && permRejectReason) {
        permRejectReason.value = '';
    }
    refreshPermBanner();
    return removed.length;
}

function cancelPendingPermissionsForSubagent(subagentId, reason = 'Subagent cancelled') {
    if (!subagentId) return 0;
    const removed = [];
    for (let i = permQueue.length - 1; i >= 0; i--) {
        if (permQueue[i].subagentId === subagentId) {
            const [req] = permQueue.splice(i, 1);
            if (req.timeoutId) { clearTimeout(req.timeoutId); req.timeoutId = null; }
            if (req.reqId === _activePermReqId) _activePermReqId = null;
            removed.push(req);
        }
    }
    if (!removed.length) return 0;
    removed.reverse().forEach(req => {
        if (req && req.resolve) req.resolve({ approved: false, reason });
    });
    refreshPermBanner();
    return removed.length;
}

function getPendingBackgroundPermissions() {
    const activeSid = state.activeSessionId;
    return permQueue
        .filter(r => r.sessionId !== activeSid)
        .map(r => ({
            reqId: r.reqId,
            sessionId: r.sessionId,
            toolName: r.toolName,
            actionDesc: r.actionDesc,
            subagentId: r.subagentId || null,
            subagentLabel: r.subagentLabel || null
        }));
}

// --- AST_EXPORTS_START ---
window.checkPermission = checkPermission;
window.cancelPendingPermissionsForSession = cancelPendingPermissionsForSession;
window.cancelPendingPermissionsForSubagent = cancelPendingPermissionsForSubagent;
window.getPendingBackgroundPermissions = getPendingBackgroundPermissions;
// --- AST_EXPORTS_END ---

// --- closePerm.js ---
function closePerm(val, reason = '') {
    let idx = _activePermReqId != null ? permQueue.findIndex(r => r.reqId === _activePermReqId) : -1;
    if (idx === -1) idx = permQueue.findIndex(r => r.sessionId === state.activeSessionId);
    if (idx === -1 && permQueue.length > 0) idx = 0;
    const req = idx >= 0 ? permQueue.splice(idx, 1)[0] : null;
    _activePermReqId = null;
    if (req && req.timeoutId) {
        clearTimeout(req.timeoutId);
        req.timeoutId = null;
    }
    permBanner.style.display = 'none';
    updateGenGlow();
    if (req && req.resolve) req.resolve({ approved: val, reason });
    currentPendingTool = null;
    permRejectReason.value = '';
    focusPrompt();
    refreshPermBanner();
}

// --- AST_EXPORTS_START ---
window.closePerm = closePerm;
// --- AST_EXPORTS_END ---

// --- closeToolModelPicker.js ---
function closeToolModelPicker() {
    const P = _toolModelPicker;
    if (!P.el) return;
    P.visible = false;
    if (P.anchor) P.anchor.classList.remove('open');
    P.anchor = null;
    P.el.style.display = 'none';
    P.overlay.style.display = 'none';
}

// --- AST_EXPORTS_START ---
window.closeToolModelPicker = closeToolModelPicker;
// --- AST_EXPORTS_END ---

// --- loadToolLockState.js ---
function loadToolLockState() {
    if (typeof window.getWorkspaceToolsConfig === 'function') {
        const cfg = window.getWorkspaceToolsConfig();
        if (cfg && cfg.locks && typeof cfg.locks === 'object') {
            return { ...cfg.locks };
        }
    }
    try {
        const wsKey = typeof window.getWorkspaceToolsKey === 'function' ? window.getWorkspaceToolsKey() : null;
        const lsKey = wsKey ? `tool_lock_state_${wsKey}` : 'tool_lock_state';
        const stored = JSON.parse(localStorage.getItem(lsKey) || (wsKey ? 'null' : (localStorage.getItem('tool_lock_state') || '{}')));
        return (stored && typeof stored === 'object' && !Array.isArray(stored)) ? stored : {};
    } catch(e) { return {}; }
}

// --- AST_EXPORTS_START ---
window.loadToolLockState = loadToolLockState;
// --- AST_EXPORTS_END ---

// --- loadToolPermState.js ---
function loadToolPermState() {
    if (typeof window.getWorkspaceToolsConfig === 'function') {
        const cfg = window.getWorkspaceToolsConfig();
        if (cfg && cfg.permissions && typeof cfg.permissions === 'object') {
            return { ...cfg.permissions };
        }
    }
    try {
        const wsKey = typeof window.getWorkspaceToolsKey === 'function' ? window.getWorkspaceToolsKey() : null;
        const lsKey = wsKey ? `tool_perm_state_${wsKey}` : 'tool_perm_state';
        const stored = JSON.parse(localStorage.getItem(lsKey) || (wsKey ? 'null' : (localStorage.getItem('tool_perm_state') || '{}')));
        return (stored && typeof stored === 'object' && !Array.isArray(stored)) ? stored : {};
    } catch(e) { return {}; }
}

// --- AST_EXPORTS_START ---
window.loadToolPermState = loadToolPermState;
// --- AST_EXPORTS_END ---

// --- openToolModelPicker.js ---
function openToolModelPicker(anchor, currentId, onPick, opts = {}) {
    _tmpEnsure();
    const P = _toolModelPicker;
    if (P.visible) closeToolModelPicker();
    P.visible = true;
    P.anchor = anchor;
    P.current = currentId || '';
    P.onPick = onPick;
    P.filter = '';
    P.allowDefault = !!(opts && opts.allowDefault);
    P.defaultLabel = (opts && opts.defaultLabel) || 'Active chat model (default)';
    P.defaultSubLabel = (opts && opts.defaultSubLabel) || 'inherit';
    P.types = Array.isArray(opts && opts.types) ? opts.types : null;
    const entries = _tmpEntries();
    const curEntry = P.current ? findModelEntryById(P.current) : null;
    const ci = curEntry
        ? entries.findIndex(e => !e.isDefaultOption && e.uuid === curEntry.uuid)
        : (P.allowDefault ? 0 : -1);
    P.idx = ci >= 0 ? ci : 0;
    anchor.classList.add('open');
    P.overlay.style.display = 'block';
    P.el.style.display = 'flex';
    P.search.value = '';
    _tmpRender();
    // Position under the button (or above if there is more room there), kept inside the viewport.
    const r = anchor.getBoundingClientRect();
    const w = Math.min(360, window.innerWidth - 16);
    P.el.style.width = w + 'px';
    P.el.style.left = Math.max(8, Math.min(r.right - w, window.innerWidth - w - 8)) + 'px';
    const below = window.innerHeight - r.bottom, above = r.top;
    if (below >= 260 || below >= above) {
        P.el.style.top = (r.bottom + 6) + 'px'; P.el.style.bottom = 'auto';
        P.el.style.maxHeight = Math.max(160, Math.min(360, below - 14)) + 'px';
    } else {
        P.el.style.bottom = (window.innerHeight - r.top + 6) + 'px'; P.el.style.top = 'auto';
        P.el.style.maxHeight = Math.max(160, Math.min(360, above - 14)) + 'px';
    }
    setTimeout(() => P.search.focus(), 0);
}

// --- AST_EXPORTS_START ---
window.openToolModelPicker = openToolModelPicker;
// --- AST_EXPORTS_END ---

// --- refreshGroupPermPreview.js ---
function refreshGroupPermPreview() {
    toolsListEl.querySelectorAll('.s-segment.group-preview').forEach(b => b.classList.remove('group-preview'));
    if (!_permCtrlDown || !_permHoverBtn || !_permHoverBtn.isConnected) return;
    const panel = _permHoverBtn.closest('.tool-section-panel');
    if (!panel) return;
    const val = _permHoverBtn.dataset.sValue;
    panel.querySelectorAll('.s-segmented[data-tool] .s-segment[data-s-value="' + val + '"]').forEach(b => b.classList.add('group-preview'));
}

// --- AST_EXPORTS_START ---
window.refreshGroupPermPreview = refreshGroupPermPreview;
// --- AST_EXPORTS_END ---

// --- refreshPermBanner.js ---
function refreshPermBanner() {
    const next = permQueue.find(r => r.sessionId === state.activeSessionId);
    if (!next) {
        _activePermReqId = null;
        permBanner.style.display = 'none';
        currentPendingTool = null;
        updateGenGlow();
        window.subagentsUI?.updateStatusBarPill?.();
        return;
    }
    _activePermReqId = next.reqId;
    currentPendingTool = next.toolName;
    if (next.subagentLabel) {
        permMsg.innerHTML = `<span class="perm-subagent-badge">Subagent: ${escapeHTML(next.subagentLabel)}</span> Action requires approval: ${escapeHTML(next.actionDesc)}`;
    } else {
        permMsg.textContent = `Action requires approval: ${next.actionDesc}`;
    }
    permBanner.style.display = 'flex';
    updateGenGlow();
    window.subagentsUI?.updateStatusBarPill?.();
}

// --- AST_EXPORTS_START ---
window.refreshPermBanner = refreshPermBanner;
// --- AST_EXPORTS_END ---

// --- saveToolLockState.js ---
function saveToolLockState(state) {
    const wsKey = typeof window.getWorkspaceToolsKey === 'function' ? window.getWorkspaceToolsKey() : null;
    const lsKey = wsKey ? `tool_lock_state_${wsKey}` : 'tool_lock_state';
    try { window.lsSafeSet(lsKey, JSON.stringify(state)); } catch(e) {}
    if (!wsKey) {
        try { window.lsSafeSet('tool_lock_state', JSON.stringify(state)); } catch(e) {}
    }
    if (typeof window.getWorkspaceToolsConfig === 'function' && typeof window.saveWorkspaceToolsState === 'function') {
        const cfg = window.getWorkspaceToolsConfig();
        cfg.locks = { ...(cfg.locks || {}), ...(state || {}) };
        window.saveWorkspaceToolsState(wsKey, cfg);
    }
}

// --- AST_EXPORTS_START ---
window.saveToolLockState = saveToolLockState;
// --- AST_EXPORTS_END ---

// --- saveToolPermState.js ---
function saveToolPermState(state) {
    const wsKey = typeof window.getWorkspaceToolsKey === 'function' ? window.getWorkspaceToolsKey() : null;
    const lsKey = wsKey ? `tool_perm_state_${wsKey}` : 'tool_perm_state';
    try { window.lsSafeSet(lsKey, JSON.stringify(state)); } catch(e) {}
    if (!wsKey) {
        try { window.lsSafeSet('tool_perm_state', JSON.stringify(state)); } catch(e) {}
    }
    if (typeof window.getWorkspaceToolsConfig === 'function' && typeof window.saveWorkspaceToolsState === 'function') {
        const cfg = window.getWorkspaceToolsConfig();
        cfg.permissions = { ...(cfg.permissions || {}), ...(state || {}) };
        window.saveWorkspaceToolsState(wsKey, cfg);
    }
}

// --- AST_EXPORTS_START ---
window.saveToolPermState = saveToolPermState;
// --- AST_EXPORTS_END ---

// --- setToolLocked.js ---
function setToolLocked(name, locked) {
    const tool = toolRegistry[name];
    if (!tool) return;
    tool.locked = locked;
    const lockState = loadToolLockState();
    lockState[name] = locked;
    saveToolLockState(lockState);
}

// --- AST_EXPORTS_START ---
window.setToolLocked = setToolLocked;
// --- AST_EXPORTS_END ---

// --- setToolModelBtnLabel.js ---
// Button label: model name + provider, like the prompt bar's picker.
function setToolModelBtnLabel(btn, id, opts = {}) {
    const nameEl = btn.querySelector('.msb-name'), provEl = btn.querySelector('.msb-provider');
    const str = String(id || '');
    const entry = findModelEntryById(str);
    if (entry) {
        nameEl.textContent = entry.displayName || entry.name;
        provEl.textContent = entry.providerName;
        btn.title = `${entry.name} — ${entry.providerName}`;
    } else if (str) {
        nameEl.textContent = 'Missing model';
        provEl.textContent = '(not in models.json)';
        btn.title = 'The selected model no longer exists in models.json. Pick another one.';
    } else {
        nameEl.textContent = (opts && opts.emptyLabel) || 'Select model';
        provEl.textContent = (opts && opts.emptyProvider) || '';
        btn.title = (opts && opts.emptyTitle) || 'Pick a model from .agent/models.json';
    }
}

// --- AST_EXPORTS_START ---
window.setToolModelBtnLabel = setToolModelBtnLabel;
// --- AST_EXPORTS_END ---

// --- setToolPermission.js ---
function setToolPermission(name, val) {
    const tool = toolRegistry[name];
    if (!tool) return;
    tool.permission = val;
    const permState = loadToolPermState();
    permState[name] = val;
    saveToolPermState(permState);
    // Keep the name in the tools list in sync right away (rows aren't re-rendered on a permission change).
    if (typeof toolsListEl !== 'undefined' && toolsListEl) {
        const nameEl = toolsListEl.querySelector('.ct-item-name[data-open-tool="' + CSS.escape(name) + '"]');
        if (nameEl) nameEl.classList.toggle('faint', isToolNameFaint(tool));
    }
}

// --- AST_EXPORTS_START ---
window.setToolPermission = setToolPermission;
// --- AST_EXPORTS_END ---
