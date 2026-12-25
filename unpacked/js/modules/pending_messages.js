// Pending Messages modal: manage steering and queued items for the active
// session, and pause/resume the main run while resolving them. All mutations
// go through session_controls.js; this module only renders and binds events.
// Closing the modal never resumes or clears anything.
import './session_controls.js';

let _editingItemId = null;
let _clearConfirmPending = false;
let _lastFocusedElement = null;
// True when opening the modal paused the run, so closing can surface the
// paused state (without auto-resuming) exactly once.
let _pausedByModal = false;

function _esc(value) {
    if (typeof escapeHTML === 'function') return escapeHTML(String(value ?? ''));
    return String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function _relativeTime(item) {
    // createdSeq is a monotonic counter, not a timestamp; show a coarse
    // "just now" / "Ns ago" only when a wall-clock stamp is present.
    if (typeof item.createdAt === 'number') {
        const secs = Math.max(0, Math.round((Date.now() - item.createdAt) / 1000));
        return secs < 5 ? 'Just now' : `${secs}s ago`;
    }
    return '';
}

function _renderSection(lane, title, note, icon, items, otherLaneLabel) {
    if (!items.length) {
        return `<div class="pm-section"><div class="pm-section-header"><span class="pm-section-title ${lane}"><span class="icon" style="font-size:13px;">${icon}</span>${title} <span class="pm-section-count">${items.length}</span></div><span class="pm-section-note">${note}</span></div><div class="pm-empty">No ${lane === 'steer' ? 'steering' : 'queued'} messages.</div></div>`;
    }
    const rows = items.map((item, idx) => {
        const editing = _editingItemId === item.id;
        const body = editing
            ? `<textarea class="pm-edit-input" data-pm-edit="${_esc(item.id)}">${_esc(item.text)}</textarea>`
            : `<div class="pm-row-text">${_esc(item.text)}</div>`;
        const meta = editing
            ? `<span class="pm-meta-actions"><button type="button" data-pm-action="edit-save" data-pm-id="${_esc(item.id)}" data-pm-lane="${lane}">Save</button><button type="button" data-pm-action="edit-cancel" data-pm-id="${_esc(item.id)}">Cancel</button></span>`
            : `<span>${_relativeTime(item)}</span><button type="button" data-pm-action="move" data-pm-id="${_esc(item.id)}" data-pm-lane="${lane}">${otherLaneLabel}</button><button type="button" data-pm-action="edit" data-pm-id="${_esc(item.id)}" data-pm-lane="${lane}">Edit</button>`;
        return `<div class="pm-row" data-pm-row="${_esc(item.id)}">
            <span class="pm-row-index">${idx + 1}.</span>
            <div class="pm-row-main">${body}<div class="pm-row-meta">${meta}</div></div>
            <span class="pm-row-controls">
                <button type="button" data-pm-action="up" data-pm-id="${_esc(item.id)}" data-pm-lane="${lane}" title="Move up" aria-label="Move up"><span class="icon" style="font-size:14px;">arrow_upward</span></button>
                <button type="button" data-pm-action="down" data-pm-id="${_esc(item.id)}" data-pm-lane="${lane}" title="Move down" aria-label="Move down"><span class="icon" style="font-size:14px;">arrow_downward</span></button>
                <button type="button" data-pm-action="delete" data-pm-id="${_esc(item.id)}" data-pm-lane="${lane}" title="Remove" aria-label="Remove"><span class="icon" style="font-size:14px;">close</span></button>
            </span>
        </div>`;
    }).join('');
    return `<div class="pm-section"><div class="pm-section-header"><span class="pm-section-title ${lane}"><span class="icon" style="font-size:13px;">${icon}</span>${title} <span class="pm-section-count">${items.length}</span></div><span class="pm-section-note">${note}</span></div>${rows}</div>`;
}

function _renderModal() {
    const overlay = document.getElementById('pending-modal-overlay');
    if (!overlay) return;
    const sessionId = state.activeSessionId;
    const steering = (typeof getSteerRequests === 'function' ? getSteerRequests(sessionId) : []).filter(i => !i.cancelled);
    const queued = (typeof getQueuedPrompts === 'function' ? getQueuedPrompts(sessionId) : []).filter(i => !i.cancelled);
    const running = typeof isSessionRunning === 'function' ? isSessionRunning(sessionId) : false;
    const paused = typeof isRunPaused === 'function' ? isRunPaused(sessionId) : false;
    const body = document.getElementById('pending-modal-body');
    const countEl = document.getElementById('pending-modal-count');
    const pauseBtn = document.getElementById('btn-modal-pause');
    const statusChip = document.getElementById('pending-modal-status');
    const pausedStrip = document.getElementById('pending-modal-paused-strip');
    const doneBtn = document.getElementById('btn-modal-done');
    if (countEl) countEl.textContent = `(${steering.length + queued.length})`;
    if (statusChip) {
        statusChip.textContent = paused ? 'Paused' : running ? 'Running' : 'Idle';
        statusChip.className = `pm-status-chip${paused ? ' paused' : running ? ' running' : ''}`;
    }
    if (pauseBtn) {
        pauseBtn.disabled = !running;
        pauseBtn.innerHTML = paused
            ? '<span class="icon" style="font-size:13px;">play_arrow</span> Resume'
            : '<span class="icon" style="font-size:13px;">pause</span> Pause';
        pauseBtn.setAttribute('aria-pressed', String(paused));
    }
    if (pausedStrip) pausedStrip.style.display = paused ? '' : 'none';
    if (doneBtn) {
        doneBtn.textContent = paused ? 'Resume & Done' : 'Done';
        doneBtn.dataset.pmResumeFirst = paused ? '1' : '';
    }
    if (body) {
        body.innerHTML = _renderSection('steer', 'Steering', 'Injected at the next safe step', 'near_me', steering, 'Move to Queue')
            + _renderSection('queue', 'Queued', 'Runs after current response finishes', 'timer', queued, 'Move to Steering');
    }
}

function _refresh() {
    _renderModal();
    if (typeof window.renderPendingTray === 'function') window.renderPendingTray();
    if (typeof window.updatePromptSendButton === 'function') window.updatePromptSendButton();
}

function _addQuick(lane) {
    const input = document.getElementById('pending-modal-add-input');
    if (!input) return;
    const text = input.value.trim();
    if (!text) return;
    const sessionId = state.activeSessionId;
    if (lane === 'steer') {
        const item = typeof enqueueSteerRequest === 'function' ? enqueueSteerRequest(sessionId, text, []) : null;
        if (!item) {
            if (typeof window.showToast === 'function') window.showToast('No active model run; steering was queued instead', 'info');
            if (typeof queuePrompt === 'function') queuePrompt(sessionId, text, []);
        }
    } else if (typeof queuePrompt === 'function') {
        queuePrompt(sessionId, text, []);
    }
    input.value = '';
    input.focus();
    _refresh();
}

function openPendingMessagesModal() {
    const overlay = document.getElementById('pending-modal-overlay');
    if (!overlay) return;
    // Steer/queue off: the modal is unreachable via the UI (tray hidden),
    // but never open it programmatically when the feature is disabled.
    if (typeof isSteerQueueEnabled === 'function' && !isSteerQueueEnabled()) return;
    // Pause by default when managing pending messages: the user is editing
    // what should happen next, so the run waits at the next gate. Closing
    // the modal does not auto-resume; the header button / tray Resume do.
    const sessionId = state.activeSessionId;
    _pausedByModal = false;
    if (typeof isSessionRunning === 'function' && isSessionRunning(sessionId)
        && typeof setRunPaused === 'function' && typeof isRunPaused === 'function'
        && !isRunPaused(sessionId)) {
        setRunPaused(sessionId, true);
        _pausedByModal = true;
    }
    _lastFocusedElement = document.activeElement;
    _editingItemId = null;
    _clearConfirmPending = false;
    _renderModal();
    overlay.style.display = 'flex';
    const input = document.getElementById('pending-modal-add-input');
    if (input) input.focus();
}

function closePendingMessagesModal() {
    const overlay = document.getElementById('pending-modal-overlay');
    if (overlay) overlay.style.display = 'none';
    _editingItemId = null;
    _clearConfirmPending = false;
    if (_pausedByModal) {
        _pausedByModal = false;
        // Closing does not auto-resume (deliberate), but the paused state
        // must be visible: refresh the tray so its Resume button shows and
        // tell the user once.
        if (typeof isRunPaused === 'function' && isRunPaused(state.activeSessionId)
            && typeof window.renderPendingTray === 'function') {
            window.renderPendingTray();
        }
        if (typeof window.showToast === 'function') {
            window.showToast('Run paused while managing pending messages — Resume from the tray', 'info');
        }
    }
    if (_lastFocusedElement && typeof _lastFocusedElement.focus === 'function') _lastFocusedElement.focus();
    else if (typeof window.focusPrompt === 'function') window.focusPrompt();
}

function _bindModal() {
    const overlay = document.getElementById('pending-modal-overlay');
    if (!overlay || overlay.dataset.bound) return;
    overlay.dataset.bound = '1';
    overlay.addEventListener('mousedown', e => { if (e.target === overlay) closePendingMessagesModal(); });
    overlay.addEventListener('keydown', e => {
        if (e.key === 'Escape') { e.preventDefault(); closePendingMessagesModal(); }
    });
    const closeBtn = document.getElementById('btn-modal-close');
    if (closeBtn) closeBtn.addEventListener('click', closePendingMessagesModal);
    const pauseBtn = document.getElementById('btn-modal-pause');
    if (pauseBtn) pauseBtn.addEventListener('click', () => {
        const sessionId = state.activeSessionId;
        const resuming = typeof isRunPaused === 'function' && isRunPaused(sessionId);
        if (typeof setRunPaused === 'function') setRunPaused(sessionId, !resuming);
        if (resuming) _pausedByModal = false;
        _refresh();
    });
    const doneBtn = document.getElementById('btn-modal-done');
    if (doneBtn) doneBtn.addEventListener('click', () => {
        if (doneBtn.dataset.pmResumeFirst && typeof setRunPaused === 'function') setRunPaused(state.activeSessionId, false);
        _pausedByModal = false;
        closePendingMessagesModal();
    });
    const addSteer = document.getElementById('btn-modal-add-steer');
    const addQueue = document.getElementById('btn-modal-add-queue');
    if (addSteer) addSteer.addEventListener('click', () => _addQuick('steer'));
    if (addQueue) addQueue.addEventListener('click', () => _addQuick('queue'));
    const addInput = document.getElementById('pending-modal-add-input');
    if (addInput) addInput.addEventListener('keydown', e => {
        if (e.key === 'Enter' && !e.altKey) { e.preventDefault(); _addQuick('steer'); }
        else if (e.key === 'Enter' && e.altKey) { e.preventDefault(); _addQuick('queue'); }
    });
    const clearBtn = document.getElementById('btn-modal-clear-all');
    if (clearBtn) clearBtn.addEventListener('click', () => {
        if (!_clearConfirmPending) {
            _clearConfirmPending = true;
            clearBtn.textContent = 'Confirm clear all';
            setTimeout(() => { _clearConfirmPending = false; const b = document.getElementById('btn-modal-clear-all'); if (b) b.textContent = 'Clear all'; }, 3000);
            return;
        }
        if (typeof clearAllPending === 'function') clearAllPending(state.activeSessionId);
        _clearConfirmPending = false;
        clearBtn.textContent = 'Clear all';
        _refresh();
    });
    const body = document.getElementById('pending-modal-body');
    if (body) body.addEventListener('click', e => {
        const btn = e.target.closest('[data-pm-action]');
        if (!btn) return;
        const action = btn.dataset.pmAction;
        const id = btn.dataset.pmId;
        const lane = btn.dataset.pmLane;
        const sessionId = state.activeSessionId;
        if (action === 'delete') {
            if (lane === 'steer' && typeof cancelSteerRequest === 'function') cancelSteerRequest(sessionId, id);
            else if (typeof cancelQueuedPrompt === 'function') cancelQueuedPrompt(sessionId, id);
        } else if (action === 'up') {
            if (lane === 'steer' && typeof reorderSteerRequest === 'function') reorderSteerRequest(sessionId, id, -1);
            else if (typeof reorderQueuedPrompt === 'function') reorderQueuedPrompt(sessionId, id, -1);
        } else if (action === 'down') {
            if (lane === 'steer' && typeof reorderSteerRequest === 'function') reorderSteerRequest(sessionId, id, 1);
            else if (typeof reorderQueuedPrompt === 'function') reorderQueuedPrompt(sessionId, id, 1);
        } else if (action === 'move') {
            if (lane === 'steer') {
                if (typeof moveSteerToQueue === 'function') moveSteerToQueue(sessionId, id);
            } else {
                const moved = typeof moveQueueToSteer === 'function' ? moveQueueToSteer(sessionId, id) : null;
                if (!moved && typeof window.showToast === 'function') window.showToast('No active model run; item stays queued', 'info');
            }
        } else if (action === 'edit') {
            _editingItemId = id;
        } else if (action === 'edit-cancel') {
            _editingItemId = null;
        } else if (action === 'edit-save') {
            const ta = body.querySelector(`[data-pm-edit="${CSS.escape(id)}"]`);
            if (ta && typeof editPendingItem === 'function') editPendingItem(sessionId, lane, id, ta.value);
            _editingItemId = null;
        }
        _refresh();
    });
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', _bindModal);
else _bindModal();

// --- AST_EXPORTS_START ---
window.openPendingMessagesModal = openPendingMessagesModal;
window.closePendingMessagesModal = closePendingMessagesModal;
// --- AST_EXPORTS_END ---
