// Transient per-session composer controls. This module is intentionally not
// persisted with session records: queued text and steering requests live only
// for the current page session and must never leak into provider messages.
let sessionControlSequence = 0;

function sessionControlState() {
    if (!state.queuedPrompts || Array.isArray(state.queuedPrompts)) state.queuedPrompts = {};
    if (!state.steerRequests || Array.isArray(state.steerRequests)) state.steerRequests = {};
    if (!state.promptDeliveryMode || Array.isArray(state.promptDeliveryMode)) state.promptDeliveryMode = {};
    return state;
}

function syncSteerRunState(sessionId, gen = null) {
    const currentGen = gen || (typeof getGenState === 'function' ? getGenState(sessionId) : null);
    if (!currentGen) return;
    const requests = getSteerRequests(sessionId).filter(item => !item.cancelled);
    currentGen.steerQueue = requests;
    currentGen.steerRequested = requests.length > 0;
    currentGen.steerRunSeq = currentGen.runSeq || 0;
}

function normalizeQueuedPromptValue(value) {
    if (Array.isArray(value)) return value;
    if (!value) return [];
    // Compatibility with the original single-slot queue.
    return [{ ...value, text: value.text != null ? value.text : (value.val || ''), id: value.id || `queue_legacy_${++sessionControlSequence}`, sessionId: value.sessionId || null, deliveryMode: 'queue' }];
}

function getQueuedPrompts(sessionId) {
    const s = sessionControlState();
    s.queuedPrompts[sessionId] = normalizeQueuedPromptValue(s.queuedPrompts[sessionId]);
    return s.queuedPrompts[sessionId];
}

function getSteerRequests(sessionId) {
    const s = sessionControlState();
    if (!Array.isArray(s.steerRequests[sessionId])) s.steerRequests[sessionId] = [];
    return s.steerRequests[sessionId];
}

function makeSessionControlItem(sessionId, text, attachedReferences, deliveryMode, runSeq = null, mode = null) {
    const sequence = ++sessionControlSequence;
    return {
        id: `control_${Date.now().toString(36)}_${sequence.toString(36)}`,
        sessionId,
        text: String(text || ''),
        attachedReferences: Array.isArray(attachedReferences) ? attachedReferences.slice() : [],
        createdSeq: sequence,
        deliveryMode,
        runSeq,
        mode: mode || state.mode
    };
}

function enqueueQueuedPrompt(sessionId, text, attachedReferences, deliveryMode = 'queue') {
    const item = makeSessionControlItem(sessionId, text, attachedReferences, deliveryMode, null, state.mode);
    getQueuedPrompts(sessionId).push(item);
    return item;
}

function peekQueuedPrompt(sessionId) {
    return getQueuedPrompts(sessionId)[0] || null;
}

function dequeueQueuedPrompt(sessionId) {
    const queue = getQueuedPrompts(sessionId);
    const item = queue.shift() || null;
    if (!queue.length) delete sessionControlState().queuedPrompts[sessionId];
    return item;
}

function cancelQueuedPrompt(sessionId, itemId) {
    const queue = getQueuedPrompts(sessionId);
    const index = queue.findIndex(item => item.id === itemId);
    if (index < 0) return null;
    const [item] = queue.splice(index, 1);
    item.cancelled = true;
    if (!queue.length) delete sessionControlState().queuedPrompts[sessionId];
    return item;
}

function cancelSteerRequest(sessionId, itemId) {
    const requests = getSteerRequests(sessionId);
    const index = requests.findIndex(item => item.id === itemId);
    if (index < 0) return null;
    const [item] = requests.splice(index, 1);
    item.cancelled = true;
    const gen = typeof getGenState === 'function' ? getGenState(sessionId) : null;
    syncSteerRunState(sessionId, gen);
    return item;
}

function prependQueuedPrompts(sessionId, items) {
    if (!Array.isArray(items) || !items.length) return;
    const queue = getQueuedPrompts(sessionId);
    const existing = new Set(queue.map(item => item.id));
    const pending = items.filter(item => {
        if (!item || item.cancelled || existing.has(item.id)) return false;
        existing.add(item.id);
        return true;
    });
    queue.unshift(...pending);
}

// Opt-in gate for the steer/queue controls (Settings > Workspace >
// "Enable LLM steering and message queuing", default off). Off = plain
// composer: no lane buttons, no tray, no modal, and the primary button
// becomes the stop button while running.
function isSteerQueueEnabled() {
    try {
        return typeof AppConfig !== 'undefined' && AppConfig.get('steer-queue-enabled', 'false') === 'true';
    } catch (_) { return false; }
}
function setPromptDeliveryMode(sessionId, mode) {
    sessionControlState().promptDeliveryMode[sessionId] = mode === 'steer' ? 'steer' : 'queue';
    if (sessionId === state.activeSessionId && typeof window.updatePromptSendButton === 'function') {
        window.updatePromptSendButton();
    }
    return sessionControlState().promptDeliveryMode[sessionId];
}

function getPromptDeliveryMode(sessionId) {
    return sessionControlState().promptDeliveryMode[sessionId] === 'steer' ? 'steer' : 'queue';
}

function resolveComposerDelivery({ running, requestedMode, selectedMode }) {
    if (!running) return 'send';
    // Off: never queue or steer, regardless of the selected lane.
    if (!isSteerQueueEnabled()) return 'send';
    const mode = requestedMode === 'steer' || requestedMode === 'queue' ? requestedMode : selectedMode;
    return mode === 'steer' ? 'steer' : 'queue';
}

function enqueueSteerRequest(sessionId, text, attachedReferences) {
    const gen = typeof getGenState === 'function' ? getGenState(sessionId) : null;
    if (!gen || !gen.isRunning) return null;
    const item = makeSessionControlItem(sessionId, text, attachedReferences, 'steer', gen.runSeq || 0, state.mode);
    getSteerRequests(sessionId).push(item);
    if (gen) {
        gen.steerQueue = getSteerRequests(sessionId);
        gen.steerRequested = true;
        gen.steerSequence = (gen.steerSequence || 0) + 1;
        gen.steerRunSeq = gen.runSeq;
    }
    return item;
}

function consumeSteerRequestsForRun(sessionId, runSeq) {
    const gen = typeof getGenState === 'function' ? getGenState(sessionId) : null;
    if (!gen || gen.runSeq !== runSeq) return [];
    const requests = getSteerRequests(sessionId);
    const matching = requests.filter(item => item.runSeq === runSeq && !item.cancelled);
    if (!matching.length) {
        syncSteerRunState(sessionId, gen);
        return [];
    }
    // Only this run may consume its own requests. A late event from an older
    // run remains pending and is handled by cleanup rather than being dropped.
    sessionControlState().steerRequests[sessionId] = requests.filter(item => item.runSeq !== runSeq);
    syncSteerRunState(sessionId, gen);
    gen.steerSequence = (gen.steerSequence || 0) + 1;
    return matching;
}

function prependSteerRequests(sessionId, items) {
    if (!Array.isArray(items) || !items.length) return;
    const requests = getSteerRequests(sessionId);
    const existing = new Set(requests.map(item => item.id));
    const activeItems = items.filter(item => {
        if (!item || item.cancelled || existing.has(item.id)) return false;
        existing.add(item.id);
        return true;
    });
    requests.unshift(...activeItems);
    syncSteerRunState(sessionId);
}

function deferSteerRequestsToQueue(sessionId, runSeq = null) {
    const requests = getSteerRequests(sessionId);
    // At cleanup, every request still pending belongs to the session's last
    // active run. Do not strand requests whose runSeq was superseded.
    const activeRequests = requests.filter(item => !item.cancelled);
    const deferred = (runSeq == null
        ? activeRequests.slice()
        : activeRequests.filter(item => Number(item.runSeq || 0) <= Number(runSeq || 0))
    );
    sessionControlState().steerRequests[sessionId] = requests.filter(item => !item.cancelled && !deferred.includes(item));
    deferred.forEach(item => {
        item.deliveryMode = 'queue';
        getQueuedPrompts(sessionId).push(item);
    });
    syncSteerRunState(sessionId);
    if (!getSteerRequests(sessionId).some(item => !item.cancelled)) delete sessionControlState().steerRequests[sessionId];
    return deferred;
}

// --- Pending Messages modal mutations (Phase 2) ---
// moveSteerToQueue: append to the FIFO queue, dropping the steer runSeq stamp.
function moveSteerToQueue(sessionId, itemId) {
    const requests = getSteerRequests(sessionId);
    const index = requests.findIndex(item => item.id === itemId && !item.cancelled);
    if (index < 0) return null;
    const [item] = requests.splice(index, 1);
    item.deliveryMode = 'queue';
    item.runSeq = null;
    getQueuedPrompts(sessionId).push(item);
    syncSteerRunState(sessionId);
    if (!getSteerRequests(sessionId).some(i => !i.cancelled)) delete sessionControlState().steerRequests[sessionId];
    return item;
}

// moveQueueToSteer: re-stamp through the enqueue internals so the item is
// bound to the currently running run; refuses (returns null) when idle.
function moveQueueToSteer(sessionId, itemId) {
    const queue = getQueuedPrompts(sessionId);
    const index = queue.findIndex(item => item.id === itemId && !item.cancelled);
    if (index < 0) return null;
    const gen = typeof getGenState === 'function' ? getGenState(sessionId) : null;
    if (!gen || !gen.isRunning) return null;
    const [item] = queue.splice(index, 1);
    item.deliveryMode = 'steer';
    item.runSeq = gen.runSeq || 0;
    getSteerRequests(sessionId).push(item);
    gen.steerQueue = getSteerRequests(sessionId);
    gen.steerRequested = true;
    gen.steerSequence = (gen.steerSequence || 0) + 1;
    gen.steerRunSeq = gen.runSeq;
    if (!queue.length) delete sessionControlState().queuedPrompts[sessionId];
    return item;
}

function _reorderPendingList(list, itemId, delta) {
    const index = list.findIndex(item => item.id === itemId && !item.cancelled);
    const target = index + delta;
    if (index < 0 || target < 0 || target >= list.length) return null;
    const [item] = list.splice(index, 1);
    list.splice(target, 0, item);
    return item;
}
function reorderQueuedPrompt(sessionId, itemId, delta) {
    return _reorderPendingList(getQueuedPrompts(sessionId), itemId, delta);
}
function reorderSteerRequest(sessionId, itemId, delta) {
    const item = _reorderPendingList(getSteerRequests(sessionId), itemId, delta);
    if (item) syncSteerRunState(sessionId);
    return item;
}

function editPendingItem(sessionId, lane, itemId, newText) {
    const text = String(newText || '').trim();
    if (!text) return null;
    const list = lane === 'steer' ? getSteerRequests(sessionId) : getQueuedPrompts(sessionId);
    const item = list.find(i => i.id === itemId && !i.cancelled);
    if (!item) return null;
    item.text = text;
    return item;
}

function clearAllPending(sessionId) {
    const s = sessionControlState();
    getQueuedPrompts(sessionId).forEach(item => { item.cancelled = true; });
    getSteerRequests(sessionId).forEach(item => { item.cancelled = true; });
    delete s.queuedPrompts[sessionId];
    delete s.steerRequests[sessionId];
    syncSteerRunState(sessionId);
    return true;
}

// --- Pause gating (Phase 3) ---
// Pause halts the main runTask loop before the next LLM request and before
// the next tool batch; an in-flight tool call is never interrupted, so
// tool-call/result pairing stays intact. Subagents keep running (they are
// independent tasks). Pause does NOT set suppressQueuedDrain: queued turns
// still drain on a natural run end; Stop remains the only drain-suppressor.
function _genFor(sessionId) {
    return typeof getGenState === 'function' ? getGenState(sessionId) : null;
}
function isRunPaused(sessionId) { return !!_genFor(sessionId)?.paused; }
function setRunPaused(sessionId, paused) {
    const gen = _genFor(sessionId);
    if (!gen) return false;
    gen.paused = !!paused;
    if (!paused && Array.isArray(gen.pauseWaiters)) {
        const waiters = gen.pauseWaiters;
        gen.pauseWaiters = [];
        waiters.forEach(resolve => resolve(true));
    }
    if (typeof window.renderPendingTray === 'function' && sessionId === state.activeSessionId) {
        window.renderPendingTray();
    }
    return gen.paused;
}
// Resolves true on resume, false when the wait should be abandoned
// (superseded / run no longer running). Poll-free waiter list: the stored
// entries are the promise resolvers themselves, invoked with an accepted flag.
function waitWhilePaused(runGen) {
    if (!runGen || !runGen.paused) return Promise.resolve(true);
    return new Promise(resolve => {
        if (!Array.isArray(runGen.pauseWaiters)) runGen.pauseWaiters = [];
        runGen.pauseWaiters.push(resolve);
        // Re-check synchronously in case a resume raced the registration.
        if (!runGen.paused) {
            const idx = runGen.pauseWaiters.indexOf(resolve);
            if (idx >= 0) runGen.pauseWaiters.splice(idx, 1);
            resolve(true);
        }
    });
}
function releasePauseWaiters(runGen) {
    if (!runGen) return;
    runGen.paused = false;
    if (Array.isArray(runGen.pauseWaiters)) {
        const waiters = runGen.pauseWaiters;
        runGen.pauseWaiters = [];
        waiters.forEach(resolve => resolve(false));
    }
}

function hasPendingControlInput(sessionId) {
    return getQueuedPrompts(sessionId).some(item => !item.cancelled)
        || getSteerRequests(sessionId).some(item => !item.cancelled);
}

function clearSessionControls(sessionId) {
    const s = sessionControlState();
    getQueuedPrompts(sessionId).forEach(item => { item.cancelled = true; });
    getSteerRequests(sessionId).forEach(item => { item.cancelled = true; });
    delete s.queuedPrompts[sessionId];
    delete s.steerRequests[sessionId];
    delete s.promptDeliveryMode[sessionId];
    const gen = typeof getGenState === 'function' ? getGenState(sessionId) : null;
    if (gen) {
        gen.controlEpoch = (gen.controlEpoch || 0) + 1;
        gen.steerQueue = [];
        gen.steerRequested = false;
        gen.steerRunSeq = 0;
        gen.suppressQueuedDrain = false;
        releasePauseWaiters(gen);
    }
    if (sessionId === state.activeSessionId && typeof window.renderQueuedPromptBanner === 'function') {
        window.renderQueuedPromptBanner();
        if (typeof window.updatePromptSendButton === 'function') window.updatePromptSendButton();
    }
}

function clearAllSessionControls() {
    const s = sessionControlState();
    Object.values(s.queuedPrompts || {}).forEach(value => {
        (Array.isArray(value) ? value : [value]).filter(Boolean).forEach(item => { item.cancelled = true; });
    });
    Object.values(s.steerRequests || {}).forEach(value => {
        (Array.isArray(value) ? value : [value]).filter(Boolean).forEach(item => { item.cancelled = true; });
    });
    s.queuedPrompts = {};
    s.steerRequests = {};
    s.promptDeliveryMode = {};
    Object.keys(state.sessions || {}).forEach(sessionId => {
        const gen = state.sessions[sessionId]?._gen;
        if (gen) {
            gen.controlEpoch = (gen.controlEpoch || 0) + 1;
            gen.steerQueue = [];
            gen.steerRequested = false;
            gen.steerRunSeq = 0;
            gen.suppressQueuedDrain = false;
            releasePauseWaiters(gen);
        }
    });
    if (typeof window.renderQueuedPromptBanner === 'function') window.renderQueuedPromptBanner();
    if (typeof window.updatePromptSendButton === 'function') window.updatePromptSendButton();
}

// Validate the transcript suffix since the last non-tool-block message.
// Only the currently-open assistant tool-call block must be fully paired
// (exactly one result per call). Historical blocks are not validated:
// prompt compression rewrites the transcript (summary + recent slice) and
// may legitimately cut a historical block, which must not poison steering
// for the rest of the session.
function isSafeSteeringBoundary(messages) {
    if (!Array.isArray(messages)) return false;
    let start = 0;
    for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i];
        if (!m) continue;
        if (m.role === 'tool' || (m.role === 'assistant' && Array.isArray(m.tool_calls))) continue;
        start = i + 1;
        break;
    }
    const pending = new Map();
    for (const message of messages.slice(start)) {
        if (!message) continue;
        if (message.role === 'assistant' && Array.isArray(message.tool_calls)) {
            if (pending.size && [...pending.values()].some(count => count !== 1)) return false;
            pending.clear();
            for (const call of message.tool_calls) {
                if (!call || !call.id) return false;
                if (pending.has(call.id)) return false;
                pending.set(call.id, 0);
            }
        } else if (message.role === 'tool') {
            if (!message.tool_call_id || !pending.has(message.tool_call_id)) return false;
            pending.set(message.tool_call_id, pending.get(message.tool_call_id) + 1);
        } else if ((message.role === 'user' || message.role === 'assistant') && pending.size) {
            if ([...pending.values()].some(count => count !== 1)) return false;
            pending.clear();
        }
    }
    return [...pending.values()].every(count => count === 1);
}

function appendSteeringRecords(messages, records, expectedRunSeq = null) {
    if (!Array.isArray(messages) || !Array.isArray(records) || !records.length) return false;
    if (records.some(record => !record || record.cancelled)) return false;
    if (!isSafeSteeringBoundary(messages)) {
        console.warn('appendSteeringRecords: unsafe steering boundary (open tool block not fully paired); refusing injection');
        return false;
    }
    const sessionId = records[0]?.sessionId || state.activeSessionId;
    const currentRunSeq = typeof getGenState === 'function' ? getGenState(sessionId)?.runSeq : null;
    const runSeq = expectedRunSeq != null ? expectedRunSeq : currentRunSeq;
    if (runSeq != null && records.some(record => record.runSeq != null && Number(record.runSeq) !== Number(runSeq))) return false;
    // Provider history gets clean copies. In particular, preparedPrompt holds
    // HTML, attachment payloads, and other render-only data and must never be
    // persisted with the transcript or sent to the model.
    const cleanRecords = records.map(record => ({
        id: record.id,
        role: 'user',
        content: record.content,
        ts: record.ts,
        deliveryMode: 'steer'
    }));
    messages.push(...cleanRecords);
    return true;
}

// Exported for the standalone browser harness and for modules loaded by the
// existing window-based source convention.
// --- AST_EXPORTS_START ---
window.sessionControls = {
    enqueueQueuedPrompt,
    peekQueuedPrompt,
    dequeueQueuedPrompt,
    cancelQueuedPrompt,
    cancelSteerRequest,
    prependQueuedPrompts,
    setPromptDeliveryMode,
    getPromptDeliveryMode,
    resolveComposerDelivery,
    enqueueSteerRequest,
    consumeSteerRequestsForRun,
    prependSteerRequests,
    deferSteerRequestsToQueue,
    hasPendingControlInput,
    isSteerQueueEnabled,
    clearSessionControls,
    clearAllSessionControls,
    isSafeSteeringBoundary,
    appendSteeringRecords,
    getQueuedPrompts,
    getSteerRequests,
    moveSteerToQueue,
    moveQueueToSteer,
    reorderQueuedPrompt,
    reorderSteerRequest,
    editPendingItem,
    clearAllPending,
    isRunPaused,
    setRunPaused,
    waitWhilePaused,
    releasePauseWaiters
};
Object.assign(window, {
    enqueueQueuedPrompt,
    peekQueuedPrompt,
    dequeueQueuedPrompt,
    cancelQueuedPrompt,
    cancelSteerRequest,
    prependQueuedPrompts,
    setPromptDeliveryMode,
    getPromptDeliveryMode,
    resolveComposerDelivery,
    enqueueSteerRequest,
    consumeSteerRequestsForRun,
    prependSteerRequests,
    deferSteerRequestsToQueue,
    hasPendingControlInput,
    isSteerQueueEnabled,
    clearSessionControls,
    clearAllSessionControls,
    isSafeSteeringBoundary,
    appendSteeringRecords,
    // Native ES modules do not share top-level bindings. These two functions
    // are called by prompt_modes.js through the existing window convention.
    getQueuedPrompts,
    getSteerRequests,
    moveSteerToQueue,
    moveQueueToSteer,
    reorderQueuedPrompt,
    reorderSteerRequest,
    editPendingItem,
    clearAllPending,
    isRunPaused,
    setRunPaused,
    waitWhilePaused,
    releasePauseWaiters
});
// --- AST_EXPORTS_END ---
