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
        }
    });
    if (typeof window.renderQueuedPromptBanner === 'function') window.renderQueuedPromptBanner();
    if (typeof window.updatePromptSendButton === 'function') window.updatePromptSendButton();
}

// Validate the complete transcript suffix. Every assistant tool call must have
// exactly one result before any later user/steering record.
function isSafeSteeringBoundary(messages) {
    if (!Array.isArray(messages)) return false;
    const pending = new Map();
    for (const message of messages) {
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
    if (!isSafeSteeringBoundary(messages)) return false;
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
    clearSessionControls,
    clearAllSessionControls,
    isSafeSteeringBoundary,
    appendSteeringRecords,
    getQueuedPrompts,
    getSteerRequests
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
    clearSessionControls,
    clearAllSessionControls,
    isSafeSteeringBoundary,
    appendSteeringRecords,
    // Native ES modules do not share top-level bindings. These two functions
    // are called by prompt_modes.js through the existing window convention.
    getQueuedPrompts,
    getSteerRequests
});
// --- AST_EXPORTS_END ---
