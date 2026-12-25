import './session_controls.js';

// --- abortGeneration.js ---
// discard: true = the run's output is being thrown away (inline edit, /clear). Invalidates the run so its
// in-flight tool calls drop their boxes silently instead of rendering an "Aborted" error into the chat.
function abortGeneration({ toast = null, showResumeUI = true, sessionId, discard = false } = {}) {
    const sid = sessionId || state.activeSessionId;
    const gen = getGenState(sid);
    if (discard) {
        gen.runSeq = (gen.runSeq || 0) + 1;
        clearSessionControls(sid);
    }
    const wasRunning = !!(gen.activeController || gen.isRunning);
    const wasCompressing = !!gen.compressionInFlight;

    cancelPendingUIForSession(sid);
    abortToolRunsForSession(sid);
    cancelPendingPermissionsForSession(sid, 'Cancelled - generation stopped');
    window.subagentsCore?.abortSubagentsForSession?.(sid, 'Generation stopped');

    gen.retryCancelled = true;
    // Unblock any loop parked in a pause gate so Stop settles immediately.
    if (typeof window.releasePauseWaiters === 'function') window.releasePauseWaiters(gen);
    if (gen.retryTimeout) {
        clearTimeout(gen.retryTimeout);
        gen.retryTimeout = null;
    }
    clearRetryStatus(sid);

    if (gen.activeController) {
        gen.activeController.abort();
        gen.activeController = null;
    }

    stopSpinner(sid);
    gen.isRunning = false;
    // Do not clear a newer compression's flag when an old request is aborted.
    if (wasCompressing) {
        gen.compressionController = null;
        gen.compressionInFlight = false;
    }
    if (sid === state.activeSessionId) { updatePromptSendButton(); updateGenGlow(); }

    if (gen.thinkingTimerInterval) {
        clearInterval(gen.thinkingTimerInterval);
        gen.thinkingTimerInterval = null;
    }
    if (sid === state.activeSessionId) removeAllSkipThinkingButtons();

    if (gen.pendingToolDiv) {
        gen.pendingToolDiv.remove();
        gen.pendingToolDiv = null;
    }

    if (showResumeUI && wasRunning && !wasCompressing) {
        gen.genFinishReason = 'abort';
        if (!gen.genEndTime) gen.genEndTime = performance.now();
        renderGenStats(sid);
        // Persist the stats row (stop reason, token speed, Continue button) into
        // the session's chatHTML so it survives a page reload.
        if (sid === state.activeSessionId) {
            gen.hasNewContent = true;
            saveSession(sid);
        }
    }

    if (toast) showToast(toast, 'info');
    if (sid === state.activeSessionId) focusPrompt();

    // Internal edit/clear/deletion paths use discard; they intentionally clear
    // pending controls instead of leaving a manual-stop gate behind.
    if (!discard) {
        // Manual Stop is cancellation-only. Keep every pending item visible and
        // suppress automatic draining until the user explicitly chooses Send queued.
        gen.suppressQueuedDrain = true;
        // An idle session has no run that could later consume these requests.
        // Defer all of them, including items stamped with a discarded runSeq.
        deferSteerRequestsToQueue(sid, (wasRunning || wasCompressing) ? gen.runSeq : null);
    }
    if (sid === state.activeSessionId) {
        renderQueuedPromptBanner();
        updatePromptSendButton();
    }

    if (typeof window.remoteLeaseBusyMaybeChanged === 'function') {
        window.remoteLeaseBusyMaybeChanged();
    }
}

// --- AST_EXPORTS_START ---
window.abortGeneration = abortGeneration;
// --- AST_EXPORTS_END ---

// Higher-level hard correction: cancel first, then send the composer contents
// as a new turn. The low-level abort primitive remains cancellation-only.
async function stopAndCorrect() {
    const sid = state.activeSessionId;
    const gen = getGenState(sid);
    const previousRunSettledPromise = gen.runSettledPromise;
    const previousCompressionSettledPromise = gen.compressionSettledPromise;
    const correction = input.value.trim();
    const refs = state.attachedReferences.slice();
    if (!correction && !refs.length) {
        abortGeneration({ toast: 'Generation stopped' });
        return;
    }
    const startingRevisionAfterCapture = state.composerRevision || 0;
    abortGeneration({ sessionId: sid, toast: 'Stopping; sending correction next' });
    gen.suppressQueuedDrain = true;
    if (previousRunSettledPromise) await previousRunSettledPromise;
    if (previousCompressionSettledPromise) await previousCompressionSettledPromise;
    if (state.activeSessionId !== sid) return;
    if (isSessionRunning(sid)) {
        showToast('A new run started while stopping; the correction was not sent', 'info');
        return;
    }
    // Never overwrite text/attachments typed while cancellation was settling.
    if ((state.composerRevision || 0) !== startingRevisionAfterCapture) {
        showToast('Correction was not sent because the composer changed while stopping', 'info');
        return;
    }
    input.value = correction;
    state.attachedReferences = refs;
    renderAttachmentChips();
    resizePrompt();
    // Do not release the manual-stop drain gate: existing queued items remain
    // visible and are not silently sent ahead of this explicit correction.
    getGenState(sid).suppressQueuedDrain = true;
    await submitPrompt({ deliveryMode: 'queue', preserveQueuedDrainSuppression: true });
}

// --- AST_EXPORTS_START ---
window.stopAndCorrect = stopAndCorrect;
// --- AST_EXPORTS_END ---

// --- attachReference.js ---
function attachReference(refObj) {
    if (refObj.type === 'image' || refObj.type === 'paste' || refObj.type === 'pdf') {
        attachmentIdCounter++;
        refObj.attachmentId = `att_${Date.now().toString(36)}_${attachmentIdCounter}`;
        state.attachmentStore[refObj.attachmentId] = refObj;
    }
    state.attachedReferences.push(refObj);
    state.composerRevision = (state.composerRevision || 0) + 1;
    renderAttachmentChips();
    focusPrompt();
}

// --- AST_EXPORTS_START ---
window.attachReference = attachReference;
// --- AST_EXPORTS_END ---

// --- beginInlineEdit.js ---
function beginInlineEdit(msgId) {
    const wrap = document.querySelector(`[data-msg-id="${msgId}"]`);
    if (!wrap || wrap.classList.contains('editing')) return;
    const rawPrompt = wrap.getAttribute('data-raw');
    if (rawPrompt === null) return;

    const decodedPrompt = rawPrompt;
    const promptRow = wrap.querySelector('.chat-prompt-row');
    const actionsRow = wrap.querySelector('.prompt-actions');
    if (!promptRow || !actionsRow) return;

    wrap.classList.add('editing');
    wrap.dataset.originalRowHtml = promptRow.innerHTML;
    wrap.dataset.originalActionsHtml = actionsRow.innerHTML;

    state.preEditAttachedReferences = state.attachedReferences;
    const attachmentsRaw = wrap.getAttribute('data-attachments');
    let restoredAttachments = [];
    if (attachmentsRaw) {
        try {
            restoredAttachments = JSON.parse(attachmentsRaw) || [];
        } catch (e) {
            restoredAttachments = [];
        }
    }
    state.attachedReferences = restoredAttachments;
    for (const ref of restoredAttachments) {
        if (ref && (ref.type === 'image' || ref.type === 'paste' || ref.type === 'pdf')) {
            if (!state.attachmentStore[ref.attachmentId]) {
                state.attachmentStore[ref.attachmentId] = ref;
            }
        }
    }
    renderAttachmentChips();

    promptRow.innerHTML = '';

    const bubble = document.createElement('div');
    bubble.className = 'chat-bubble';
    bubble.setAttribute('data-value', decodedPrompt);

    const textarea = document.createElement('textarea');
    textarea.className = 'inline-edit-textarea';
    textarea.value = decodedPrompt;
    textarea.rows = 1;
    textarea.cols = 1;

    textarea.addEventListener('input', () => {
        bubble.setAttribute('data-value', textarea.value);
    });
    bubble.appendChild(textarea);
    promptRow.appendChild(bubble);

    actionsRow.innerHTML = `
        <button class="btn-prompt-action cancel icon-btn" title="Cancel edit"><span class="icon" style="font-size:13px;">close</span></button>
        <button class="btn-prompt-action save icon-btn" title="Save and regenerate"><span class="icon" style="font-size:13px;">check</span></button>
    `;
    actionsRow.style.opacity = '1';

    actionsRow.querySelector('.save').addEventListener('click', () => showEditConfirmModal(msgId));
    actionsRow.querySelector('.cancel').addEventListener('click', () => cancelInlineEdit(msgId));
    textarea.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            showEditConfirmModal(msgId);
        } else if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            cancelInlineEdit(msgId);
        }
    });

    textarea.focus();
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
}

// --- AST_EXPORTS_START ---
window.beginInlineEdit = beginInlineEdit;
// --- AST_EXPORTS_END ---

// --- cancelInlineEdit.js ---
function cancelInlineEdit(msgId) {
    const wrap = document.querySelector(`[data-msg-id="${msgId}"]`);
    if (!wrap || !wrap.classList.contains('editing')) return;
    const promptRow = wrap.querySelector('.chat-prompt-row');
    const actionsRow = wrap.querySelector('.prompt-actions');
    if (promptRow && wrap.dataset.originalRowHtml !== undefined) promptRow.innerHTML = wrap.dataset.originalRowHtml;
    if (actionsRow && wrap.dataset.originalActionsHtml !== undefined) actionsRow.innerHTML = wrap.dataset.originalActionsHtml;
    actionsRow.style.opacity = '';
    wrap.classList.remove('editing');
    delete wrap.dataset.originalRowHtml;
    delete wrap.dataset.originalActionsHtml;

    state.attachedReferences = state.preEditAttachedReferences || [];
    state.preEditAttachedReferences = null;
    renderAttachmentChips();
}

// --- AST_EXPORTS_START ---
window.cancelInlineEdit = cancelInlineEdit;
// --- AST_EXPORTS_END ---

// --- cancelPendingUIForSession.js ---
function cancelPendingUIForSession(sid) {
    const mine = pendingUIQueue.filter(r => r.sessionId === sid);
    mine.forEach(r => { try { r.finish(null, true); } catch (_) {} });
}

// --- AST_EXPORTS_START ---
window.cancelPendingUIForSession = cancelPendingUIForSession;
// --- AST_EXPORTS_END ---

// --- checkAutocomplete.js ---
function checkAutocomplete() {
    const cursor = input.selectionStart;
    const val = input.value;
    const textBefore = val.slice(0, cursor);

    if (textBefore.startsWith('/')) {
        const query = textBefore.toLowerCase();
        acMatches = SLASH_COMMANDS.filter(c => c.cmd.toLowerCase().startsWith(query)).map(c => ({
            type: 'command',
            value: c.cmd,
            title: c.cmd,
            desc: c.desc
        }));

        if (typeof window.getSkillsAutocompleteMatches === 'function') {
            const skillMatches = window.getSkillsAutocompleteMatches(query);
            acMatches = [...acMatches, ...skillMatches];
        }

        if (acMatches.length > 0) {
            acSelectedIdx = 0;
            renderAutocomplete();
            acPopup.style.display = 'block';
            return;
        }
    }

    const atMatch = textBefore.match(/@([^\s]*)$/);
    if (atMatch && Object.keys(registry.meta).length > 0) {
        const query = atMatch[1].toLowerCase();
        const matchedFiles = Object.keys(registry.meta).filter(f => registry.meta[f]?.kind === 'file' && f.toLowerCase().includes(query) && !shouldHideFromTools(f)).slice(0, 8);
        if (matchedFiles.length > 0) {
            acMatches = matchedFiles.map(f => ({
                type: 'file',
                value: f,
                title: '@' + f,
                desc: 'attach file reference'
            }));
            acSelectedIdx = 0;
            renderAutocomplete();
            acPopup.style.display = 'block';
            return;
        }
    }

    acPopup.style.display = 'none';
}

// --- AST_EXPORTS_START ---
window.checkAutocomplete = checkAutocomplete;
// --- AST_EXPORTS_END ---

// --- clearSessionAttachments.js ---
// Removes every materialized attachment file from the virtual filesystem
// (and any saved snapshot for the given/current session, in memory and -
// unless the session record itself is being deleted separately - in
// IndexedDB). Used when a session is actually being wiped (/clear, collapsing
// the last remaining session, deleting the active session) - as opposed to
// switching away, where attachments should be preserved and swapped back in
// later (see snapshotSessionAttachments/restoreSessionAttachments).
function clearSessionAttachments(sessionId, opts = {}) {
    let removedAny = false;
    Object.keys(registry.meta).forEach(fp => {
        if (isAttachmentPath(fp) && fp !== ATTACHMENTS_DIR) {
            delete registry.meta[fp];
            delete registry.files[fp];
            removedAny = true;
        }
    });
    delete registry.meta[ATTACHMENTS_DIR];
    const sid = sessionId || state.activeSessionId;
    if (state.sessions[sid]) {
        delete state.sessions[sid]._attachments;
        delete state.sessions[sid].attachments;
    }
    if (opts.purgeDB !== false) {
        patchSessionRecordInDB(getWorkspaceSessionKey(), sid, { attachments: null }).catch(() => {});
    }
    if (removedAny) renderExplorerTree();
}

// --- AST_EXPORTS_START ---
window.clearSessionAttachments = clearSessionAttachments;
// --- AST_EXPORTS_END ---

// --- commitEditFromModal.js ---
async function commitEditFromModal(revert) {
    const msgId = _pendingEditMsgId;
    if (!msgId) return;

    const wrap = document.querySelector(`[data-msg-id="${msgId}"]`);
    if (!wrap || !wrap.classList.contains('editing')) {
        _pendingEditMsgId = null;
        _pendingEditText = null;
        return;
    }

    const newText = _pendingEditText;
    const doRevert = revert;

    // Clear pending state
    _pendingEditMsgId = null;
    _pendingEditText = null;
    _pendingEditRevert = false;
    _pendingEditRevertIds = [];
    msgEditModalOverlay.classList.remove('visible');

    // Unconditional: a waiting show_options card / tool worker must never outlive the edit.
    abortGeneration({ showResumeUI: false, discard: true });

    const editSid = state.activeSessionId;
    const rawForRevert = wrap.getAttribute('data-raw') || '';

    // Single shared entry point: trims this message + everything after it
    // from state/session/DOM, and (if requested) reverts the file changes
    // those messages made.
    const result = truncateFromMessage(editSid, msgId, {
        revert: doRevert,
        revertLabel: rawForRevert
    });

    if (result && result.cutIndex === 0) {
        state.sessions[editSid]._titleGenerated = false;
        state.sessions[editSid].title = 'Untitled Session';
        updateSessionPillLabel();
    }

    state.preEditAttachedReferences = null;

    if (doRevert && result && result.removedIds.length) {
        await window.revertToBeforePrompt(result.removedIds, rawForRevert, { skipConfirm: true });
    }

    input.value = newText;
    resizePrompt();
    submitPrompt();
}

// --- AST_EXPORTS_START ---
window.commitEditFromModal = commitEditFromModal;
// --- AST_EXPORTS_END ---

// --- commitMsgDelete.js ---
async function commitMsgDelete(msgId, revert) {
    hideMsgDeleteModal();

    const wrap = document.querySelector(`[data-msg-id="${msgId}"]`);
    const raw = wrap ? wrap.getAttribute('data-raw') : '';

    // Single shared entry point: trims this message + everything after it
    // from state/session/DOM, and (if requested) reverts the file changes
    // those messages made.
    const result = truncateFromMessage(state.activeSessionId, msgId, {
        revert,
        revertLabel: raw
    });

    if (revert && result && result.removedIds.length) {
        await window.revertToBeforePrompt(result.removedIds, raw, { skipConfirm: true });
    }

    updateTokenStatus(state.lastTokenUsage);
    state.sessions[state.activeSessionId].chatHTML = serializeTermHTML();
    updateWelcomeVisibility();
}

// --- AST_EXPORTS_START ---
window.commitMsgDelete = commitMsgDelete;
// --- AST_EXPORTS_END ---

// --- handleAttachFile.js ---
async function handleAttachFile(file) {
    const ext = (file.name.match(/\.([a-zA-Z0-9]+)$/)?.[1] || '').toLowerCase();
    const isImage = file.type && file.type.startsWith('image/');
    try {
        if (isImage) {
            if (!currentModelHasVision()) {
                showToast(`Cannot attach ${file.name || 'image'}: the selected model does not support vision`, 'error');
                return;
            }
            const dataUrl = await toPngDataUrl(file);
            pastedImageCounter++;
            attachReference({
                type: 'image',
                name: file.name || `attached-image-${pastedImageCounter}.${ext || 'png'}`,
                dataUrl,
                mimeType: 'image/png'
            });
        } else if (ext === 'pdf') {
            // PDF: store as a Blob so the in-tab viewer and view_pdf tool can open
            // it without corruption.
            if (file.size > 64 * 1024 * 1024) {
                showToast(`Cannot attach ${file.name}: exceeds the 64 MB PDF limit`, 'error');
                return;
            }
            pastedTextCounter++;
            attachReference({
                type: 'pdf',
                name: file.name || `attached-pdf-${pastedTextCounter}.pdf`,
                blob: file,
                size: file.size
            });
        } else if (file.type && (/^audio\//i.test(file.type) || /^video\//i.test(file.type)
            || ((typeof window.mediaViewer !== 'undefined' && window.mediaViewer)
                && (window.mediaViewer.isAudioPath(file.name) || window.mediaViewer.isVideoPath(file.name))))) {
            // Audio/video: store as a Blob so the in-tab media player can open
            // it. The model cannot perceive its content.
            if (file.size > 512 * 1024 * 1024) {
                showToast(`Cannot attach ${file.name}: exceeds the 512 MB media limit`, 'error');
                return;
            }
            pastedTextCounter++;
            attachReference({
                type: 'media',
                name: file.name || `attached-media-${pastedTextCounter}.${ext || 'bin'}`,
                blob: file,
                size: file.size,
                mime: file.type || ''
            });
        } else {
            // No extension whitelist: decide from the file's bytes, so any text file
            // (.c, .sql, Dockerfile, extensionless, unknown formats) can be attached.
            const sniffed = await readFileTextSniffed(file);
            if (sniffed.binary) {
                showToast(`Cannot attach ${file.name || 'file'}: it looks like a binary file, not text`, 'error');
                return;
            }
            const text = sniffed.text;

            pastedTextCounter++;
            attachReference({
                type: 'paste',
                name: file.name || `attached-text-${pastedTextCounter}.txt`,
                content: text,
                lineCount: text.split('\n').length
            });
        }
    } catch (err) {
        showToast(`Could not read file: ${err.message}`, 'error');
    }
}

// --- AST_EXPORTS_START ---
window.handleAttachFile = handleAttachFile;
// --- AST_EXPORTS_END ---

// --- hideMsgDeleteModal.js ---
function hideMsgDeleteModal() {
    msgDeleteModalOverlay.classList.remove('visible');
    _pendingDeleteMsgId = null;
}

// --- AST_EXPORTS_START ---
window.hideMsgDeleteModal = hideMsgDeleteModal;
// --- AST_EXPORTS_END ---

// --- hideMsgEditModal.js ---
function hideMsgEditModal() {
    msgEditModalOverlay.classList.remove('visible');
    _pendingEditMsgId = null;
    _pendingEditText = null;
    _pendingEditRevert = false;
    _pendingEditRevertIds = [];
}

// --- AST_EXPORTS_START ---
window.hideMsgEditModal = hideMsgEditModal;
// --- AST_EXPORTS_END ---

// --- materializeAttachment.js ---
function materializeAttachment(ref) {
    if (ref.materializedPath && registry.meta[ref.materializedPath] !== undefined) {
        return ref.materializedPath;
    }

    const rawName = (ref.name || 'attachment').split('/').pop().split('\\').pop();
    let base = rawName.replace(/[^a-zA-Z0-9._-]/g, '_') || 'attachment';
    let candidate = `${ATTACHMENTS_DIR}/${base}`;
    let n = 1;
    while (registry.meta[candidate] !== undefined) {
        const dotIdx = base.lastIndexOf('.');
        const stem = dotIdx > 0 ? base.slice(0, dotIdx) : base;
        const ext = dotIdx > 0 ? base.slice(dotIdx) : '';
        candidate = `${ATTACHMENTS_DIR}/${stem}_${n}${ext}`;
        n++;
    }

    const isPdf = ref.type === 'pdf';
    const isMedia = ref.type === 'media';
    const isBlobAtt = isPdf || isMedia;
    const content = isBlobAtt ? ref.blob
        : (ref.type === 'image' ? ref.dataUrl : (ref.content || ''));
    registry.files[candidate] = content;
    registry.meta[ATTACHMENTS_DIR] = { kind: 'directory' };
    registry.meta[candidate] = {
        kind: 'file',
        size: isBlobAtt ? (ref.size || (ref.blob ? ref.blob.size : 0))
            : (ref.type === 'image' ? dataUrlByteSize(content) : content.length),
        isBinary: isBlobAtt || ref.type === 'image',
        virtual: true,
        readOnly: true,
        attachment: true
    };

    ref.materializedPath = candidate;
    renderExplorerTree();
    return candidate;
}

// --- AST_EXPORTS_START ---
window.materializeAttachment = materializeAttachment;
// --- AST_EXPORTS_END ---

// --- reapDeadPendingUI.js ---
// A waiting card whose tool run is gone (aborted, timed out, crashed, finished) can never be answered: drop it.
function reapDeadPendingUI() {
    const live = new Set(toolWorkerPending.values());
    pendingUIQueue.filter(r => !r.entry || !live.has(r.entry))
        .forEach(r => { try { r.finish(null, true); } catch (_) {} });
}

// --- AST_EXPORTS_START ---
window.reapDeadPendingUI = reapDeadPendingUI;
// --- AST_EXPORTS_END ---

// --- registerAttachmentsVirtualFiles.js ---
function registerAttachmentsVirtualFiles() {
    const paths = Object.keys(registry.files).filter(isAttachmentPath);
    if (!paths.length) return;
    registry.meta[ATTACHMENTS_DIR] = { kind: 'directory' };
    paths.forEach(fp => {
        const content = registry.files[fp] || '';
        const isImg = isImageFilePath(fp);
        registry.meta[fp] = {
            kind: 'file',
            size: isImg ? dataUrlByteSize(content) : content.length,
            isBinary: isImg,
            virtual: true,
            readOnly: true,
            attachment: true
        };
    });
}

// --- AST_EXPORTS_START ---
window.registerAttachmentsVirtualFiles = registerAttachmentsVirtualFiles;
// --- AST_EXPORTS_END ---

// --- remountPendingUIForSession.js ---
function remountPendingUIForSession(sid) {
    pendingUIQueue.filter(r => r.sessionId === sid).forEach(r => { try { r.mount(); } catch (_) {} });
}

// --- AST_EXPORTS_START ---
window.remountPendingUIForSession = remountPendingUIForSession;
// --- AST_EXPORTS_END ---

// --- removeAllSkipThinkingButtons.js ---
function removeAllSkipThinkingButtons() {
    getGenState(state.activeSessionId).isThinkingNow = false;
    document.querySelectorAll('.btn-skip-thinking').forEach(b => b.remove());
}

// --- AST_EXPORTS_START ---
window.removeAllSkipThinkingButtons = removeAllSkipThinkingButtons;
// --- AST_EXPORTS_END ---

// --- removeContinueButtons.js ---
function removeContinueButtons() {
    const buttons = Array.from(document.querySelectorAll('.gen-continue-btn'));
    if (buttons.length > 1) {
        buttons.slice(0, -1).forEach(b => b.remove());
    }
}

// --- AST_EXPORTS_START ---
window.removeContinueButtons = removeContinueButtons;
// --- AST_EXPORTS_END ---

// --- removeReference.js ---
function removeReference(idx) {
    state.attachedReferences.splice(idx, 1);
    state.composerRevision = (state.composerRevision || 0) + 1;
    renderAttachmentChips();
    focusPrompt();
}

// --- AST_EXPORTS_START ---
window.removeReference = removeReference;
// --- AST_EXPORTS_END ---

// --- renderAttachmentChips.js ---
function renderAttachmentChips() {
    promptAttachments.innerHTML = '';
    state.attachedReferences.forEach((ref, idx) => {
        const chip = document.createElement('div');
        chip.className = 'prompt-chip';
        if (ref.type === 'snippet') {
            const lineCount = ref.endLine - ref.startLine + 1;
            chip.innerHTML = `
                <span class="icon" style="font-size:12px; color:var(--primary);">code</span>
                <span>@${escapeHTML(ref.filepath)}:${ref.startLine}-${ref.endLine} (${lineCount} lines)</span>
                <span class="prompt-chip-remove icon">close</span>
            `;
        } else if (ref.type === 'image') {
            chip.classList.add('attachment-image');
            chip.title = 'Click to preview in a tab';
            chip.innerHTML = `
                <img class="prompt-chip-thumb" src="${ref.dataUrl}" alt="${escapeHTML(ref.name)}">
                <span>${escapeHTML(ref.name)}</span>
                <span class="prompt-chip-remove icon">close</span>
            `;
            chip.addEventListener('click', (e) => {
                if (e.target.closest('.prompt-chip-remove')) return;
                window.openAttachmentTab(ref.attachmentId);
            });
        } else if (ref.type === 'paste') {
            chip.classList.add('attachment-paste');
            chip.title = 'Click to preview in a tab';
            chip.innerHTML = `
                <span class="icon" style="font-size:12px; color:var(--yellow);">description</span>
                <span>${escapeHTML(ref.name)} (${ref.lineCount} lines)</span>
                <span class="prompt-chip-remove icon">close</span>
            `;
            chip.addEventListener('click', (e) => {
                if (e.target.closest('.prompt-chip-remove')) return;
                window.openAttachmentTab(ref.attachmentId);
            });
        } else if (ref.type === 'pdf') {
            chip.classList.add('attachment-pdf');
            chip.title = 'Click to open in a tab';
            chip.innerHTML = `
                <span class="icon" style="font-size:12px; color:var(--red, #f85149);">picture_as_pdf</span>
                <span>${escapeHTML(ref.name)}</span>
                <span class="prompt-chip-remove icon">close</span>
            `;
            chip.addEventListener('click', (e) => {
                if (e.target.closest('.prompt-chip-remove')) return;
                window.openAttachmentTab(ref.attachmentId);
            });
        } else if (ref.type === 'media') {
            const isVid = !!(ref.mime && ref.mime.startsWith('video'));
            chip.classList.add('attachment-media');
            chip.title = 'Click to open in a tab';
            chip.innerHTML = `
                <span class="icon" style="font-size:12px; color:${isVid ? 'var(--primary, #39c5cf)' : 'var(--purple, #a855f7)'};">${isVid ? 'movie' : 'music_note'}</span>
                <span>${escapeHTML(ref.name)}</span>
                <span class="prompt-chip-remove icon">close</span>
            `;
            chip.addEventListener('click', (e) => {
                if (e.target.closest('.prompt-chip-remove')) return;
                window.openAttachmentTab(ref.attachmentId);
            });
        } else {
            chip.innerHTML = `
                <span class="icon" style="font-size:12px; color:var(--primary);">description</span>
                <span>@${escapeHTML(ref.filepath)}</span>
                <span class="prompt-chip-remove icon">close</span>
            `;
        }
        chip.querySelector('.prompt-chip-remove').addEventListener('click', (e) => {
            e.stopPropagation();
            removeReference(idx);
        });
        promptAttachments.appendChild(chip);
    });
}

// --- AST_EXPORTS_START ---
window.renderAttachmentChips = renderAttachmentChips;
// --- AST_EXPORTS_END ---

// --- renderAutocomplete.js ---
function renderAutocomplete() {
    acPopup.innerHTML = '';
    acMatches.forEach((item, idx) => {
        const row = document.createElement('div');
        row.className = `ac-item ${idx === acSelectedIdx ? 'selected' : ''}`;
        row.innerHTML = `
            <span class="ac-item-title">${escapeHTML(item.title)}</span>
            <span class="ac-item-desc">${escapeHTML(item.desc)}</span>
        `;
        row.addEventListener('mousedown', (e) => {
            e.preventDefault();
            selectAutocompleteItem(item);
        });
        acPopup.appendChild(row);
    });
    const selectedRow = acPopup.querySelector('.ac-item.selected');
    if (selectedRow) selectedRow.scrollIntoView({ block: 'nearest' });
}

// --- AST_EXPORTS_START ---
window.renderAutocomplete = renderAutocomplete;
// --- AST_EXPORTS_END ---

// --- restoreSessionAttachments.js ---
// Restores a session's previously-snapshotted attachments (if any) into the
// live registry, so tools/explorer see the same attachment files the session
// had when it was last active. Prefers the in-memory snapshot (fast, same
// page load); falls back to whatever was persisted to IndexedDB (survives a
// reload) when there is no in-memory snapshot yet.
function restoreSessionAttachments(sessionId) {
    const sid = sessionId || state.activeSessionId;
    const session = state.sessions[sid];
    const saved = session && (session._attachments || session.attachments);
    if (!saved || !saved.files) return;
    registry.meta[ATTACHMENTS_DIR] = { kind: 'directory' };
    Object.keys(saved.files).forEach(fp => {
        registry.files[fp] = saved.files[fp];
        registry.meta[fp] = saved.meta[fp];
    });
    if (session) session._attachments = saved;
}

// --- AST_EXPORTS_START ---
window.restoreSessionAttachments = restoreSessionAttachments;
// --- AST_EXPORTS_END ---

// --- repairToolBlocks.js ---
function repairToolBlocks(msgs) {
    const out = [];
    let i = 0;
    while (i < msgs.length) {
        const m = msgs[i];
        if (!m || m.role !== 'assistant' || !Array.isArray(m.tool_calls) || !m.tool_calls.length) {
            out.push(m);
            i++;
            continue;
        }

        out.push(m);
        const ids = m.tool_calls.map(tc => tc.id);
        let j = i + 1;
        while (j < msgs.length) {
            const next = msgs[j];
            const isMatchingTool = next && next.role === 'tool' && ids.includes(next.tool_call_id);
            if (!isMatchingTool && (!next || next.role !== 'user')) break;
            j++;
        }

        let lastTool = -1;
        for (let k = i + 1; k < j; k++) {
            if (msgs[k] && msgs[k].role === 'tool') lastTool = k;
        }
        const end = lastTool >= 0 ? lastTool + 1 : i + 1;
        const tools = [];
        const deferred = [];
        const seenIds = new Set();
        for (let k = i + 1; k < end; k++) {
            const item = msgs[k];
            if (item.role === 'tool') {
                if (!seenIds.has(item.tool_call_id)) {
                    seenIds.add(item.tool_call_id);
                    tools.push({ ...item });
                }
            } else if (item.role === 'user') {
                deferred.push(item);
            }
        }
        out.push(...tools);
        for (const tc of m.tool_calls) {
            if (!seenIds.has(tc.id)) {
                out.push({
                    role: 'tool',
                    tool_call_id: tc.id,
                    name: tc.function?.name,
                    content: 'ERROR: Tool call was not executed (run aborted).'
                });
            }
        }
        if (deferred.length) {
            if (deferred.length === 1) {
                out.push({ ...deferred[0] });
            } else {
                const parts = [];
                for (const user of deferred) {
                    if (Array.isArray(user.content)) parts.push(...user.content.map(part => ({ ...part })));
                    else parts.push({ type: 'text', text: user.content == null ? '' : String(user.content) });
                }
                const textOnly = parts.every(part => part.type === 'text');
                out.push({
                    ...deferred[0],
                    content: textOnly ? parts.map(part => part.text).join('\\n') : parts
                });
            }
        }
        i = end;
    }
    return out;
}

// --- AST_EXPORTS_START ---
window.repairToolBlocks = repairToolBlocks;
// --- AST_EXPORTS_END ---

// --- sanitizeMessages.js ---
function sanitizeMessages(msgs) {
    const sanitizeToolCalls = (tcs) => tcs.map(tc => {
        let safeArgs = tc && tc.function ? tc.function.arguments : '{}';
        if (typeof safeArgs !== 'string') {
            try { safeArgs = JSON.stringify(safeArgs ?? {}); } catch (_) { safeArgs = '{}'; }
        } else {
            try { JSON.parse(safeArgs); } catch (_) { safeArgs = '{}'; }
        }
        return {
            id: tc && tc.id,
            type: (tc && tc.type) || 'function',
            function: {
                name: tc && tc.function ? tc.function.name : undefined,
                arguments: safeArgs
            }
        };
    });

    const toSafeMessage = (m) => {
        const safeM = {
            role: m.role,
            content: Array.isArray(m.content)
                ? m.content.map(part => (part && typeof part === 'object') ? { ...part } : part)
                : (m.content === undefined ? '' : m.content)
        };
        if (m.name !== undefined) safeM.name = m.name;
        if (m.tool_call_id !== undefined) safeM.tool_call_id = m.tool_call_id;
        if (Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
            safeM.tool_calls = sanitizeToolCalls(m.tool_calls);
        }
        return safeM;
    };

    const mergeUserContent = (a, b) => {
        if (!Array.isArray(a) && !Array.isArray(b)) {
            const sa = a == null ? '' : String(a);
            const sb = b == null ? '' : String(b);
            if (!sa) return sb;
            if (!sb) return sa;
            return `${sa}\n\n${sb}`;
        }
        const parts = [];
        const pushVal = (val) => {
            if (Array.isArray(val)) {
                for (const part of val) {
                    if (part && typeof part === 'object') parts.push({ ...part });
                }
            } else {
                const s = val == null ? '' : String(val);
                if (s) parts.push({ type: 'text', text: s });
            }
        };
        pushVal(a);
        pushVal(b);
        if (!parts.length) return '';
        return parts.every(p => p.type === 'text')
            ? parts.map(p => p.text).join('\n\n')
            : parts;
    };

    const mergeConsecutiveUsers = (list) => {
        const merged = [];
        for (const item of list) {
            if (!item) continue;
            if (merged.length > 0 && merged[merged.length - 1].role === 'user' && item.role === 'user') {
                merged[merged.length - 1].content = mergeUserContent(merged[merged.length - 1].content, item.content);
                continue;
            }
            merged.push(item);
        }
        return merged;
    };

    let clean = [];
    // NOTE: the merges below operate on the fresh `safeM` copies, never on the
    // caller's records, so each original keeps its own `ts`/`_meta`. When two
    // records collapse into one request message, the merged copy inherits the
    // FIRST record's identity — which is why per-message stamps read from the
    // original messages[] array rather than from a sanitized copy.
    for (let i = 0; i < msgs.length; i++) {
        const m = msgs[i];
        if (!m) continue;

        const safeM = toSafeMessage(m);

        if (clean.length > 0) {
            const prev = clean[clean.length - 1];
            if (prev.role === 'assistant' && safeM.role === 'assistant') {
                prev.content = (prev.content ? prev.content + "\n" : "") + (safeM.content || "");
                if (safeM.tool_calls) {
                    prev.tool_calls = prev.tool_calls ? [...prev.tool_calls, ...safeM.tool_calls] : safeM.tool_calls;
                }
                continue;
            }
            if (prev.role === 'user' && safeM.role === 'user') {
                prev.content = mergeUserContent(prev.content, safeM.content);
                continue;
            }
        }

        clean.push(safeM);
    }
    while (clean.length > 0 && clean[clean.length - 1].role === 'assistant') {
        clean.pop();
    }
    clean = repairToolBlocks(clean);
    clean = mergeConsecutiveUsers(clean);
    return clean;
}

// --- AST_EXPORTS_START ---
window.sanitizeMessages = sanitizeMessages;
// --- AST_EXPORTS_END ---

// --- selectAutocompleteItem.js ---
function selectAutocompleteItem(item) {
    if (item.type === 'command' || item.type === 'skill') {
        input.value = item.value.endsWith(' ') ? item.value : item.value + ' ';
        acPopup.style.display = 'none';
        resizePrompt();
        input.focus();
    } else if (item.type === 'file') {
        const cursor = input.selectionStart;
        const textBefore = input.value.slice(0, cursor);
        const textAfter = input.value.slice(cursor);
        const atIndex = textBefore.lastIndexOf('@');

        input.value = textBefore.slice(0, atIndex) + textAfter;
        input.selectionStart = input.selectionEnd = atIndex;

        acPopup.style.display = 'none';
        resizePrompt();
        attachReference({ type: 'file', filepath: item.value });
    }
}

// --- AST_EXPORTS_START ---
window.selectAutocompleteItem = selectAutocompleteItem;
// --- AST_EXPORTS_END ---

// --- serializeLiveAttachments.js ---
// Serializes the currently-live .agent/attachments/* entries into a plain
// object suitable for IndexedDB storage (and for the in-memory session-switch
// snapshot, which uses the same shape).
function serializeLiveAttachments() {
    const files = {};
    const meta = {};
    let any = false;
    Object.keys(registry.meta).forEach(fp => {
        if (isAttachmentPath(fp) && fp !== ATTACHMENTS_DIR) {
            meta[fp] = registry.meta[fp];
            files[fp] = registry.files[fp];
            any = true;
        }
    });
    return any ? { files, meta } : null;
}

// --- AST_EXPORTS_START ---
window.serializeLiveAttachments = serializeLiveAttachments;
// --- AST_EXPORTS_END ---

// --- showEditConfirmModal.js ---
function showEditConfirmModal(msgId) {
    const wrap = document.querySelector(`[data-msg-id="${msgId}"]`);
    if (!wrap || !wrap.classList.contains('editing')) return;
    const textarea = wrap.querySelector('.inline-edit-textarea');
    if (!textarea) return;
    const newText = textarea.value.trim();
    if (!newText) return;

    // Every message from this one onward will be trimmed; check whether any
    // of them left file changes behind, so we know whether to offer "revert".
    const candidateIds = collectIdsFromMessage(state.activeSessionId, msgId);
    const hasEdits = messageHasFileEdits(candidateIds);

    _pendingEditMsgId = msgId;
    _pendingEditRevert = false;
    _pendingEditRevertIds = hasEdits ? candidateIds : [];
    _pendingEditText = newText;

    if (hasEdits) {
        msgEditModalOverlay.classList.add('visible');
    } else {
        // No file changes to revert — commit the edit directly.
        commitEditFromModal(false);
    }
}

// --- AST_EXPORTS_START ---
window.showEditConfirmModal = showEditConfirmModal;
// --- AST_EXPORTS_END ---

// --- snapshotSessionAttachments.js ---
// Moves the currently-live .agent/attachments/* entries out of the registry
// and stores them on the (outgoing) session record, so they can be swapped
// back in immediately if the user returns to this session later in the same
// page load. Persistence across a reload is handled separately by saveSession
// writing the same shape into IndexedDB (see the `attachments` field there).
function snapshotSessionAttachments(sessionId) {
    const sid = sessionId || state.activeSessionId;
    const session = state.sessions[sid];
    const saved = serializeLiveAttachments();
    Object.keys(registry.meta).forEach(fp => {
        if (isAttachmentPath(fp)) delete registry.meta[fp];
    });
    Object.keys(registry.files).forEach(fp => {
        if (isAttachmentPath(fp)) delete registry.files[fp];
    });
    if (session) {
        if (saved) session._attachments = saved;
        else delete session._attachments;
    }
}

// --- AST_EXPORTS_START ---
window.snapshotSessionAttachments = snapshotSessionAttachments;
// --- AST_EXPORTS_END ---

// --- stripImagesFromMessages.js ---
// Returns a copy of msgs with image parts replaced by text placeholders for text-only models; stored history is untouched.
function stripImagesFromMessages(msgs) {
    // Rewrite the "image provided above" note so it doesn't claim an image that was stripped.
    const staleClaim = /(\[Image attached: [^\]]*?\.) The full image is provided directly above as visual input;[^\]]*\]/g;
    const rewrite = (text) => typeof text === 'string'
        ? text.replace(staleClaim, '$1 The selected model cannot view images, so the image was NOT sent to it; do not describe or guess its contents.]')
        : text;
    return msgs.map(m => {
        if (!m) return m;
        if (typeof m.content === 'string') {
            const r = rewrite(m.content);
            return r === m.content ? m : { ...m, content: r };
        }
        if (!Array.isArray(m.content)) return m;
        if (!m.content.some(part => part && part.type === 'image_url')) return m;
        const parts = m.content.map(part => (part && part.type === 'image_url')
            ? { type: 'text', text: '[image omitted: the selected model does not support vision]' }
            : (part && part.type === 'text' ? { ...part, text: rewrite(part.text) } : part));
        // Collapse to a plain string when only text remains: the most widely compatible shape.
        const text = parts.map(part => (part && part.type === 'text') ? part.text : '').filter(Boolean).join('\n');
        return { ...m, content: text };
    });
}

// --- limitImagesInMessages.js ---
function limitImagesInMessages(msgs, keep, { exact = false } = {}) {
    const all = [];
    msgs.forEach((m, mi) => (Array.isArray(m?.content) ? m.content : []).forEach((p, pi) => {
        if (p?.type === 'image_url') all.push({ mi, pi });
    }));
    const k = Math.max(0, Number(keep) || 0);
    const step = Math.max(1, Math.ceil(k / 2));
    const drop = all.length <= k ? 0 : exact ? all.length - k : (Math.floor((all.length - k) / step) + 1) * step;
    if (!drop) return msgs;
    let seen = 0;
    return msgs.map((m, mi) => {
        if (!Array.isArray(m?.content)) return m;
        let prior = 'earlier image';
        const parts = m.content.map((p, pi) => {
            if (p?.type === 'text' && p.text) prior = p.text;
            if (p?.type !== 'image_url') return p;
            const index = seen++;
            return index < drop ? { type: 'text', text: `[image no longer in context: ${prior}. Call preview_image again if you need to see it.]` } : p;
        });
        const changed = parts.some((p, i) => p !== m.content[i]);
        if (!changed) return m;
        return { ...m, content: parts.every(p => p?.type === 'text') ? parts.map(p => p.text).join('\\n') : parts };
    });
}

// --- AST_EXPORTS_START ---
window.stripImagesFromMessages = stripImagesFromMessages;
window.limitImagesInMessages = limitImagesInMessages;
// --- AST_EXPORTS_END ---

// Build the provider payload and attachment HTML from an explicit snapshot.
// Pending queue/steer items use this instead of reading the live composer.
function withAttachmentRegistry(sessionId, callback) {
    if (sessionId === state.activeSessionId) return callback();
    const savedFiles = registry.files;
    const savedMeta = registry.meta;
    const session = state.sessions[sessionId];
    const snapshot = session?._attachments || session?.attachments;
    registry.files = { ...(snapshot?.files || {}) };
    registry.meta = { ...(snapshot?.meta || {}) };
    if (!registry.meta[ATTACHMENTS_DIR]) registry.meta[ATTACHMENTS_DIR] = { kind: 'directory' };
    try {
        const result = callback();
        if (session) {
            const files = {};
            const meta = {};
            Object.keys(registry.files).forEach(path => {
                if (!isAttachmentPath(path)) return;
                files[path] = registry.files[path];
                if (registry.meta[path]) meta[path] = registry.meta[path];
            });
            session._attachments = Object.keys(files).length ? { files, meta } : null;
        }
        return result;
    } finally {
        registry.files = savedFiles;
        registry.meta = savedMeta;
    }
}

function buildPromptPayload(val, attachedReferences, activeSkillPrefix = '', promptTextForLLM = val, hasVision = currentModelHasVision()) {
    const refs = Array.isArray(attachedReferences) ? attachedReferences : [];
    let fullPromptForLLM = '';
    let chatAttachmentsHTML = '';
    if (refs.length > 0) {
        fullPromptForLLM += 'Context References:\n';
        for (const ref of refs) {
            if (ref.type === 'snippet') {
                fullPromptForLLM += `File: ${ref.filepath} (lines ${ref.startLine}-${ref.endLine}):\n\`\`\`\n${ref.code}\n\`\`\`\n\n`;
                const lineCount = ref.endLine - ref.startLine + 1;
                chatAttachmentsHTML += `<div class="prompt-chip"><span class="icon" style="font-size:12px; color:var(--primary);">code</span><span>@${escapeHTML(ref.filepath)}:${ref.startLine}-${ref.endLine} (${lineCount} lines)</span></div>`;
            } else if (ref.type === 'image') {
                const attPath = materializeAttachment(ref);
                fullPromptForLLM += hasVision
                    ? `[Image attached: ${attPath}. The full image is provided directly above as visual input; use the preview_image tool with x/y/width/height on this path to zoom into a specific region if needed.]\n\n`
                    : `[Image attached: ${attPath}. The selected model cannot view images, so the image was NOT sent to it; do not describe or guess its contents.]\n\n`;
                chatAttachmentsHTML += `<div class="chat-attachment-image" title="Click to preview: ${escapeHTML(ref.name)}" data-attachment-id="${ref.attachmentId}"><img src="${ref.dataUrl}" alt="${escapeHTML(ref.name)}"></div>`;
            } else if (ref.type === 'paste') {
                const attPath = materializeAttachment(ref);
                fullPromptForLLM += `Pasted text attached: ${attPath} (${ref.lineCount} lines). Use the read tool to fetch its content if needed.\n\n`;
                chatAttachmentsHTML += `<div class="prompt-chip attachment-paste" title="Click to preview" data-attachment-id="${ref.attachmentId}"><span class="icon" style="font-size:12px; color:var(--yellow);">description</span><span>${escapeHTML(ref.name)} (${ref.lineCount} lines)</span></div>`;
            } else if (ref.type === 'pdf') {
                const attPath = materializeAttachment(ref);
                fullPromptForLLM += `PDF attached: ${attPath} (${ref.size != null ? (Math.round(ref.size / 1024)) + ' KB' : 'unknown size'}). Use the view_pdf tool to read its text, metadata, or rendered pages.\n\n`;
                chatAttachmentsHTML += `<div class="prompt-chip attachment-pdf" title="Click to open in a tab" data-attachment-id="${ref.attachmentId}"><span class="icon" style="font-size:12px; color:var(--red, #f85149);">picture_as_pdf</span><span>${escapeHTML(ref.name)}</span></div>`;
            } else if (ref.type === 'media') {
                const attPath = materializeAttachment(ref);
                const isVid = !!(ref.mime && ref.mime.startsWith('video'));
                fullPromptForLLM += `${isVid ? 'Video' : 'Audio'} attached: ${attPath} (${ref.size != null ? Math.round(ref.size / 1024) + ' KB' : 'unknown size'}). I cannot perceive its content; treat it as an opaque binary.\n\n`;
                chatAttachmentsHTML += `<div class="prompt-chip attachment-media" title="Click to open in a tab" data-attachment-id="${ref.attachmentId}"><span class="icon" style="font-size:12px; color:${isVid ? 'var(--primary, #39c5cf)' : 'var(--purple, #a855f7)'};">${isVid ? 'movie' : 'music_note'}</span><span>${escapeHTML(ref.name)}</span></div>`;
            } else {
                fullPromptForLLM += `File reference: ${ref.filepath} (use the read tool to fetch its content if needed)\n\n`;
                chatAttachmentsHTML += `<div class="prompt-chip"><span class="icon" style="font-size:12px; color:var(--primary);">description</span><span>@${escapeHTML(ref.filepath)}</span></div>`;
            }
        }
        fullPromptForLLM += `User Prompt:\n${activeSkillPrefix}${promptTextForLLM || '(Referenced files/code above)'}`;
    } else {
        fullPromptForLLM = activeSkillPrefix + (promptTextForLLM || val);
    }
    const attachedImageUrls = hasVision
        ? refs.filter(ref => ref.type === 'image').map(ref => ref.dataUrl)
        : [];
    return { fullPromptForLLM, chatAttachmentsHTML, attachedImageUrls };
}

// Materialize a pending item without recursively calling submitPrompt(). The
// caller decides whether this is a normal queued turn or a boundary injection.
function materializePendingPrompt(item, { sessionId = state.activeSessionId, steered = false } = {}) {
    const val = String(item.text || '').trim();
    const refs = Array.isArray(item.attachedReferences) ? item.attachedReferences : [];
    const hasVision = typeof getCurrentModelInfo === 'function'
        ? !!getCurrentModelInfo(sessionId).vision
        : currentModelHasVision();
    const payload = withAttachmentRegistry(sessionId, () => buildPromptPayload(val, refs, '', val, hasVision));
    const msgId = genMessageId();
    const submitTs = Date.now();
    const sessionMode = item.mode || state.mode;
    const modeCfg = MODE_CONFIG[sessionMode] || MODE_CONFIG.code;
    const safeMode = escapeHTML(sessionMode);
    const modeBadgeHTML = `<span class="mode-chat-chip ${safeMode}"><span class="icon" style="font-size:12px;">${modeCfg.icon}</span><span>${safeMode}</span></span>`;
    const rawPrompt = escapeHTML(val || '(Referenced items)');
    const attachmentsSnapshot = escapeHTML(JSON.stringify(refs.map(r => {
        if (!r || (r.type !== 'pdf' && r.type !== 'image' && r.type !== 'paste')) return r;
        const { blob, dataUrl, ...rest } = r;
        return rest;
    })));
    const userStampHTML = typeof window.buildMsgStampHTML === 'function'
        ? window.buildMsgStampHTML({ role: 'user', tstart: submitTs }) : '';
    const steerBadge = steered ? '<span class="steer-badge">Steered</span>' : '';
    const html = `<div class="chat-attachments">${payload.chatAttachmentsHTML}</div><div class="chat-prompt-wrap msg-stamped${steered ? ' steered-prompt' : ''}" data-msg-id="${msgId}" data-msg-ts="${submitTs}" data-raw="${rawPrompt}" data-attachments="${attachmentsSnapshot}" data-delivery-mode="${steered ? 'steer' : 'queue'}"><div class="mode-divider">${modeBadgeHTML}${steerBadge}</div><div class="chat-prompt-row"><div class="chat-bubble"><div class="md-content" style="display:inline-block; vertical-align:top;">${normalizeBlockHTML(formatMarkdownSnippet(val || '(Referenced items)'))}</div></div></div><div class="prompt-actions">${userStampHTML}<button class="btn-prompt-action copy" title="Copy prompt" onclick="window.copyPrompt('${msgId}')"><span class="icon" style="font-size:13px;">content_copy</span></button><button class="btn-prompt-action del" title="Delete message" onclick="window.deletePrompt('${msgId}')"><span class="icon" style="font-size:13px;">delete</span></button></div></div>`;
    return { ...payload, msgId, submitTs, val, refs, html };
}

// --- submitPrompt.js ---
async function submitPrompt(options = {}) {
        const requestedMode = typeof options === 'string' ? options : options && options.deliveryMode;
        const deliveryMode = resolveComposerDelivery({
            running: isSessionRunning(state.activeSessionId),
            requestedMode,
            selectedMode: getPromptDeliveryMode(state.activeSessionId)
        });
        // Commands run instantly, even mid-generation; only real prompts get queued.
        if (isSessionRunning(state.activeSessionId) && !isSlashCommand(input.value)) {
            const val = input.value.trim();
            const hasAttachments = state.attachedReferences.length > 0;
            if (!val && !hasAttachments) {
                showToast(deliveryMode === 'steer'
                    ? 'Type guidance to steer at the next safe step'
                    : 'Type a follow-up to queue after the current task', 'info');
                return;
            }
            if (deliveryMode === 'steer') {
                const gen = getGenState(state.activeSessionId);
                const item = enqueueSteerRequest(state.activeSessionId, val, state.attachedReferences);
                if (!item) {
                    queuePrompt(state.activeSessionId, val, state.attachedReferences);
                    showToast('No active model run; guidance was queued for the next turn', 'info');
                }
            } else {
                queuePrompt(state.activeSessionId, val, state.attachedReferences);
            }
            input.value = '';
            resizePrompt();
            state.attachedReferences = [];
            renderAttachmentChips();
            renderQueuedPromptBanner();
            updatePromptSendButton();
            return;
        }

        const val = input.value.trim();
        const hasAttachments = state.attachedReferences.length > 0;

        if (!val && !hasAttachments) return;

        input.value = "";
        resizePrompt();

        // Ensure the terminal view is scrolled to the bottom before any action
        state.userScrolledUp = false;
        term.scrollTop = term.scrollHeight;

        if (val) {
            state.promptHistory.unshift(val);
            try {
                window.lsSafeSet('prompt-history', JSON.stringify(state.promptHistory.slice(0, 50)));
            } catch (e) {
                console.warn('Failed to save prompt history:', e);
            }
            state.historyIdx = -1;
            state.promptDirty = false;
        }

        let activeSkillPrefix = "";
        let promptTextForLLM = val;

        if (val.startsWith('/')) {
            const parts = val.split(' ');
            const cmd = parts[0].toLowerCase();

            if (cmd.startsWith('/skill:') || cmd === '/skill') {
                const skillName = cmd.startsWith('/skill:')
                    ? cmd.slice(7).trim().toLowerCase()
                    : (parts[1] || '').trim().toLowerCase();
                const restOfPrompt = cmd.startsWith('/skill:')
                    ? val.slice(parts[0].length).trim()
                    : parts.slice(2).join(' ').trim();

                const skill = typeof window.getSkillByName === 'function'
                    ? window.getSkillByName(skillName)
                    : window.state?.skills?.[skillName];

                if (!skill) {
                    const available = Object.keys(window.state?.skills || {});
                    const availMsg = available.length ? ` Available skills: ${available.join(', ')}` : ' No skills found in .agent/skills/.';
                    showToast(`Skill "${skillName || ''}" not found.${availMsg}`, 'error');
                    focusPrompt();
                    return;
                }

                if (!restOfPrompt && state.attachedReferences.length === 0) {
                    print(`<div><span class="icon" style="color:var(--green); font-size:15px; vertical-align:middle; margin-right:4px;">auto_awesome</span><b>Skill:</b> <code class="cyan">${escapeHTML(skill.name)}</code><div class="dim" style="font-size:12px; margin-top:2px;">${escapeHTML(skill.description)}</div><div style="font-size:11.5px; margin-top:4px; opacity:0.8;">Ready. Ask your question using <code>/skill:${escapeHTML(skill.name)} &lt;request&gt;</code>.</div></div>`, "log-entry");
                    input.value = `/skill:${skill.name} `;
                    resizePrompt();
                    focusPrompt();
                    return;
                }

                activeSkillPrefix = `[Active Skill: ${skill.name}]\n<skill_instructions>\n${skill.body}\n</skill_instructions>\n\n`;
                promptTextForLLM = restOfPrompt || val;
            }

            const matchingCommand = SLASH_COMMANDS.find(c => c.cmd === cmd);

            if (matchingCommand && MODE_CONFIG[cmd.slice(1)]) {
                const newMode = cmd.slice(1);
                setMode(newMode);
                showToast(`Switched to ${MODE_CONFIG[newMode].name} mode`, 'info');
                focusPrompt();
                return;
            }

            if (cmd === '/execute-plan') {
                if (isSessionRunning(state.activeSessionId)) {
                    showToast('Cannot execute plan while generating — use Stop first', 'error');
                    focusPrompt();
                    return;
                }
                await window.executePlan();
                focusPrompt();
                return;
            }

            if (cmd === '/continue') {
                if (isSessionRunning(state.activeSessionId)) {
                    showToast('Already generating — use Stop first', 'error');
                    focusPrompt();
                    return;
                }
                await window.continueTask();
                focusPrompt();
                return;
            }

            if (cmd === '/restore') {
                await window.restoreAllModifiedFiles();
                focusPrompt();
                return;
            }

            if (cmd === '/compact') {
                if (isSessionRunning(state.activeSessionId)) {
                    showToast('Cannot compact while generating', 'error');
                    focusPrompt();
                    return;
                }
                await compressContext(state.activeSessionId, { silent: false, manual: true });
                focusPrompt();
                return;
            }

            if (cmd === '/clear') {
                // A queued prompt belongs to the chat being wiped: drop it instead of letting abort restore it to the input.
                clearSessionControls(state.activeSessionId);
                // Unconditional: cancels pending UI cards, the tool worker and permission prompts,
                // and invalidates the run so late tool results can't repaint the cleared chat.
                abortGeneration({ showResumeUI: false, discard: true });
                window.subagentsCore?.clearSubagentsForSession?.(state.activeSessionId, 'Session cleared');
                state.messages = [];
                state.modifiedFiles.clear();
                state.linesAdded = 0;
                state.linesRemoved = 0;
                state.lastTokenUsage = null;
                getGenState(state.activeSessionId).postCompressTokenOverride = null;
                updateTokenStatus(null);
                term.innerHTML = '';
                resetScrollState();
                state.sessions[state.activeSessionId]._titleGenerated = false;
                state.sessions[state.activeSessionId].title = 'Untitled Session';
                updateSessionPillLabel();

                registry.originalFiles = {};
                registry.opsLog = {};
                registry.compressionHistory = [];
                clearSessionAttachments();

                renderChangesPanel();
                updateStatusInfo();
                state.checkpointModalFile = null;
                state.checkpointModalMode = 'all';
                graphBreadcrumb.classList.remove('visible');
                graphPanelLabel.style.display = '';
                renderAllPromptGroups();
                await persistCheckpoint();
                await saveActiveSession(true);
                focusPrompt();
                updateWelcomeVisibility();
                return;
            }

            if (cmd === '/new') {
                createNewSession();
                focusPrompt();
                return;
            }

            if (cmd === '/session') {
                showSessionPopover();
                return;
            }

            if (cmd === '/help') {
                print(`<div><span class="magenta bold">Code Agent Commands:</span><br>
- <span class="yellow">/plan</span> — Switch to Plan mode (creates ${PLAN_FILE})<br>
- <span class="cyan">/ask</span> — Switch to Ask mode (read-only queries)<br>
- <span class="magenta">/code</span> — Switch to Code mode (full code edits)<br>
- <span class="green">/execute-plan</span> — Execute ${PLAN_FILE} in Code mode<br>
- <span class="cyan">/continue</span> — Resume autonomous execution if paused<br>
- <span class="cyan">/compact</span> — Compress conversation history to free up context<br>
- <span class="cyan">/new</span> — Create a fresh session<br>
- <span class="cyan">/session</span> — Open top session menu<br>
- <span class="cyan">/clear</span> — Reset session (clears messages, chat, modified files)<br>
- <span class="cyan">/restore</span> — Discard all modified files to original baseline<br>

- <span class="cyan">/skill:&lt;name&gt;</span> — Invoke skill from .agent/skills/&lt;name&gt;/SKILL.md<br>

- <span class="cyan">Ctrl+S</span> / <span class="cyan">Ctrl+Shift+S</span> — Save / Save As (editor)<br>
- <span class="cyan">g c</span> / <span class="cyan">g w</span> — Open sessions / workspaces switcher (when not typing)<br>
- <span class="cyan">@&lt;file&gt;</span> — Reference file context in prompt<br>
- <span class="cyan">Ctrl/Cmd+Enter</span> — Send when idle; Queue follow-up or Steer at next safe point while running</div>`, "dim");
                focusPrompt();
                return;
            }
        }

        // A new explicit model turn is a fresh decision about pending work.
        // Slash commands above intentionally leave existing queue state alone.
        // Stop + correction is the exception: older queued items remain gated.
        if (!options.preserveQueuedDrainSuppression) {
            getGenState(state.activeSessionId).suppressQueuedDrain = false;
        }
        const payload = buildPromptPayload(val, state.attachedReferences, activeSkillPrefix, promptTextForLLM);
        let fullPromptForLLM = payload.fullPromptForLLM;
        const chatAttachmentsHTML = payload.chatAttachmentsHTML;
        const attachedImageUrls = payload.attachedImageUrls;

        const modeCfg = MODE_CONFIG[state.mode];
        const modeBadgeHTML = `
            <span class="mode-chat-chip ${state.mode}">
                <span class="icon" style="font-size:12px;">${modeCfg.icon}</span>
                <span>${state.mode}</span>
            </span>
        `;

        // One id identifies this user turn everywhere: the DOM node, the
        // `messages` array entry, and any file-change blame it produces.
        const msgId = genMessageId();
        const rawPrompt = escapeHTML(val || "(Referenced items)");
        const attachmentsSnapshot = escapeHTML(JSON.stringify(state.attachedReferences.map((r) => {
            // Blob / File payloads aren't JSON-serializable; they live in
            // registry.files under the materialized path, so drop them from the snapshot.
            if (r && r.type === 'pdf') {
                const { blob, ...rest } = r;
                return rest;
            }
            return r;
        })));
        // Wall-clock submit time, shared by the DOM card and the messages[]
        // record (passed to runTask as opts.submitTs) so both agree exactly.
        const submitTs = Date.now();
        const userStampHTML = (typeof window.buildMsgStampHTML === 'function')
            ? window.buildMsgStampHTML({ role: 'user', tstart: submitTs }) : '';
        print(`<div class="chat-attachments">${chatAttachmentsHTML}</div><div class="chat-prompt-wrap msg-stamped" data-msg-id="${msgId}" data-msg-ts="${submitTs}" data-raw="${rawPrompt}" data-attachments="${attachmentsSnapshot}"><div class="mode-divider">${modeBadgeHTML}</div><div class="chat-prompt-row"><div class="chat-bubble"><div class="md-content" style="display:inline-block; vertical-align:top;">${normalizeBlockHTML(formatMarkdownSnippet(val || "(Referenced items)"))}</div></div></div><div class="prompt-actions">${userStampHTML}<button class="btn-prompt-action edit" title="Edit and regenerate" onclick="window.editPrompt('${msgId}')"><span class="icon" style="font-size:13px;">edit</span></button><button class="btn-prompt-action copy" title="Copy prompt" onclick="window.copyPrompt('${msgId}')"><span class="icon" style="font-size:13px;">content_copy</span></button><button class="btn-prompt-action del" title="Delete message" onclick="window.deletePrompt('${msgId}')"><span class="icon" style="font-size:13px;">delete</span></button></div></div>`);

        const promptForTitle = val || (state.attachedReferences.length ? (state.attachedReferences[0].name || 'Attachment') : '');

        state.attachedReferences = [];
        renderAttachmentChips();

        if (!rootHandle && Object.keys(registry.meta).length === 0) {
            print("Tip: Open a workspace folder to enable file editing and context indexing.", "yellow");
        }

        removeContinueButtons();

        const runSessionId = state.activeSessionId;
        const pendingSubs = window.subagentsCore?.peekPendingCompletions?.(runSessionId) || [];
        let runTaskOpts = {};
        if (pendingSubs.length > 0) {
            const subBlock = window.subagentsCore.formatSubagentCompletions(pendingSubs, { forUserPrompt: true });
            fullPromptForLLM = `${subBlock}\n\n${fullPromptForLLM}`;
            runTaskOpts = {
                onUserCommitted: () => window.subagentsCore?.commitPendingCompletions?.(runSessionId, pendingSubs.map(i => i.id))
            };
        }
        if (typeof maybeUpdateSessionTitleFromPrompt === 'function' && promptForTitle) {
            maybeUpdateSessionTitleFromPrompt(promptForTitle, runSessionId);
        }
        // Set after the opts reassignment above so it always survives.
        runTaskOpts.submitTs = submitTs;
        if (options && options.preserveQueuedDrainSuppression) {
            runTaskOpts.preserveQueuedDrainSuppression = true;
        }
        await runTask(fullPromptForLLM, msgId, attachedImageUrls, runSessionId, runTaskOpts);
        if (runSessionId === state.activeSessionId) focusPrompt();
}

// --- AST_EXPORTS_START ---
window.materializePendingPrompt = materializePendingPrompt;
window.buildPromptPayload = buildPromptPayload;
window.submitPrompt = submitPrompt;
// --- AST_EXPORTS_END ---

// --- saveCodeArtifact.js ---
async function saveCodeArtifact(btn) {
    const codeBox = btn.closest('.code-box');
    if (!codeBox) return;
    const codeEl = codeBox.querySelector('pre code');
    if (!codeEl) return;
    
    const langBadge = codeBox.querySelector('.tool-badge');
    let ext = 'txt';
    if (langBadge && langBadge.textContent && langBadge.textContent !== 'code') {
        const rawLang = langBadge.textContent.trim().split(' ')[0].toLowerCase();
        const extMap = {
            'python': 'py', 'javascript': 'js', 'typescript': 'ts',
            'markdown': 'md', 'bash': 'sh', 'shell': 'sh', 'yaml': 'yml',
            'ruby': 'rb', 'rust': 'rs', 'c++': 'cpp', 'csharp': 'cs', 'c#': 'cs',
            'mermaid': 'mmd'
        };
        ext = extMap[rawLang] || rawLang;
    }
    
    const text = codeEl.textContent;
    const filename = await window.promptDialog("Enter filename to save snippet:", `snippet.${ext}`);
    if (!filename) return;
    
    const res = await window.fs.write(filename, text);
    if (res.error) {
        window.showToast(res.error, 'error');
    } else {
        window.showToast(`Saved ${filename}`, 'success');
    }
}

// --- AST_EXPORTS_START ---
window.saveCodeArtifact = saveCodeArtifact;
// --- AST_EXPORTS_END ---

// --- extractMessageArtifact.js ---
async function extractMessageArtifact(btn) {
    const wrap = btn.closest('[data-raw-msg]');
    if (!wrap) return;
    const rawMsg = wrap.getAttribute('data-raw-msg');
    
    const instructions = await window.promptDialog("How should this be saved? (e.g. 'Save as a markdown doc in docs folder')");
    if (!instructions) return;
    
    const msgId = genMessageId();
    const displayPrompt = `Extract artifact: ${instructions}`;
    const modeCfg = MODE_CONFIG[state.mode];
    const modeBadgeHTML = `
        <span class="mode-chat-chip ${state.mode}">
            <span class="icon" style="font-size:12px;">${modeCfg.icon}</span>
            <span>${state.mode}</span>
        </span>
    `;
    
    const artifactTs = Date.now();
    const artifactStampHTML = (typeof window.buildMsgStampHTML === 'function')
        ? window.buildMsgStampHTML({ role: 'user', tstart: artifactTs }) : '';
    print(`<div class="chat-prompt-wrap msg-stamped" data-msg-id="${msgId}" data-msg-ts="${artifactTs}" data-raw="${escapeHTML(displayPrompt)}"><div class="mode-divider">${modeBadgeHTML}</div><div class="chat-prompt-row"><div class="chat-bubble"><div class="md-content" style="display:inline-block; vertical-align:top;">${normalizeBlockHTML(formatMarkdownSnippet(displayPrompt))}</div></div></div><div class="prompt-actions">${artifactStampHTML}<button class="btn-prompt-action copy" title="Copy prompt" onclick="window.copyPrompt('${msgId}')"><span class="icon" style="font-size:13px;">content_copy</span></button><button class="btn-prompt-action del" title="Delete message" onclick="window.deletePrompt('${msgId}')"><span class="icon" style="font-size:13px;">delete</span></button></div></div>`);
    
    const fullPromptForLLM = `[System Context: The user wants to extract an artifact based on an earlier message. The source message content is provided below.]\n\n<source_message>\n${rawMsg}\n</source_message>\n\nUser Request: ${instructions}\n\nPlease analyze the source message and use the write tool to save the requested artifact.`;
    
    term.scrollTop = term.scrollHeight;
    removeContinueButtons();
    
    const runSessionId = state.activeSessionId;
    await runTask(fullPromptForLLM, msgId, [], runSessionId, { submitTs: artifactTs });
    if (runSessionId === state.activeSessionId) focusPrompt();
}

// --- AST_EXPORTS_START ---
window.extractMessageArtifact = extractMessageArtifact;
// --- AST_EXPORTS_END ---