import '../js/constants.js';
import '../js/state_manager.js';
import '../js/dom.js';
import * as FS from '../js/fs_core.js';
import './modules/fs_utils.js';
import './modules/sessions_core.js';
import './modules/sessions_storage.js';
import './modules/checkpoints_core.js';
import './modules/checkpoints_ui.js';
import './modules/tools_registry.js';
import './modules/tools_permissions.js';
import './modules/settings_kit.js';
import './modules/tools_ui.js';
import './modules/tool_detail_ui.js';
import './modules/workspace_core.js';
import './modules/workspace_explorer.js';
import './modules/workspace_transfer.js';
import './modules/session_controls.js';
import './modules/prompt_modes.js';
import './modules/prompt_compression.js';
import { openSettingsModal, closeSettingsModal } from './modules/settings_modal.js';
import './modules/ui_dialogs.js';
import './modules/ui_layout.js';
import './modules/task_runner.js';
import './modules/chat_render.js';
import './modules/chat_timestamps.js';
import './modules/chat_tool_boxes.js';
import './modules/chat_terminal.js';
import './modules/chat_input.js';
import './modules/chat_models.js';
import './modules/llm_client.js';
import './modules/subagents_core.js';
import './modules/subagents_ui.js';
import './modules/subagent_grants_ui.js';
import './modules/pending_messages.js';

import '../js/models.js';
import '../js/worker.js';
import '../js/github.js';
import '../js/monaco.js';

window.skipCurrentThinking = function(e) {
    if (e) {
        e.preventDefault();
        e.stopPropagation();
    }
    const gen = getGenState(state.activeSessionId);
    if (!gen.isThinkingNow || !gen.activeController) return;
    gen.skipThinkingRequested = true;
    gen.activeController.abort();
};

promptSymbol.addEventListener('click', (e) => {
    e.preventDefault();
    // Steer/queue off + running: the primary button is the stop button
    // (updatePromptSendButton renders it as such); composer text untouched.
    if (isSessionRunning(state.activeSessionId)
        && typeof isSteerQueueEnabled === 'function' && !isSteerQueueEnabled()) {
        abortGeneration({ toast: 'Generation stopped' });
        return;
    }
    // The primary icon always sends according to the selected intent. Stop has
    // its own labeled-by-tooltip icon and never sends composer text.
    submitPrompt({ deliveryMode: getPromptDeliveryMode(state.activeSessionId) });
});

// Footer lane toggle: selecting a lane only sets the per-session delivery
// mode (the send button / Ctrl/Cmd+Enter then submits into it). Clicking a
// lane no longer submits the draft itself.
for (const [btnId, lane] of [['btn-steer', 'steer'], ['btn-queue', 'queue']]) {
    const btn = document.getElementById(btnId);
    if (btn) btn.addEventListener('click', () => {
        // Guard: buttons are hidden when the feature is off, but never act
        // on a stale click if the setting was toggled mid-run.
        if (typeof isSteerQueueEnabled === 'function' && !isSteerQueueEnabled()) return;
        setPromptDeliveryMode(state.activeSessionId, lane);
        focusPrompt();
    });
}
document.getElementById('prompt-stop').addEventListener('click', () => {
    abortGeneration({ toast: 'Generation stopped; queued prompts were not sent' });
});
document.getElementById('prompt-stop-correct').addEventListener('click', () => stopAndCorrect());

modeTabBtns.forEach(btn => {
    btn.addEventListener('click', () => {
        setMode(btn.getAttribute('data-mode'));
        focusPrompt();
    });
});

btnSessionToggle.addEventListener('click', (e) => {
    e.stopPropagation();
    if (typeof hideWorkspacePopover === 'function') hideWorkspacePopover();
    const isShown = sessionsPopoverOverlay.style.display === 'block';
    if (isShown) hideSessionPopover();
    else showSessionPopover();
});

btnCreateSession.addEventListener('click', (e) => {
    e.stopPropagation();
    createNewSession();
});

btnClearAllSessions.addEventListener('click', async (e) => {
    e.stopPropagation();
    const count = (state.sessionIds && state.sessionIds.length) || Object.keys(state.sessions).length;
    if (!await confirmDialog(`Clear all ${count} session${count === 1 ? '' : 's'}? This deletes all chat history and checkpoints and can't be undone.`, { confirmLabel: 'Clear all', danger: true })) return;
    clearAllSessions();
});

if (typeof workspacesPopoverOverlay !== 'undefined' && workspacesPopoverOverlay) {
    workspacesPopoverOverlay.addEventListener('click', (e) => {
        if (e.target === workspacesPopoverOverlay && typeof hideWorkspacePopover === 'function') {
            hideWorkspacePopover();
        }
    });
}

document.addEventListener('click', (e) => {
    if (!e.composedPath().includes(sessionsPopover) && e.target !== btnSessionToggle && !btnSessionToggle.contains(e.target)) {
        hideSessionPopover();
    }
    if (typeof workspacesPopover !== 'undefined' && workspacesPopover &&
        !e.composedPath().includes(workspacesPopover) &&
        e.target !== btnWorkspaceDisplay && (!btnWorkspaceDisplay || !btnWorkspaceDisplay.contains(e.target))) {
        if (typeof hideWorkspacePopover === 'function') hideWorkspacePopover();
    }
});

(function () {
    const attachBtn = document.getElementById('prompt-attach');
    const attachMenu = document.getElementById('attach-menu');
    const attachInput = document.getElementById('prompt-attach-input');
    const attachDocInput = document.getElementById('prompt-attach-doc-input');
    if (!attachBtn || !attachMenu || !attachInput) return;
    const closeMenu = () => { attachMenu.style.display = 'none'; };
    attachBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        attachMenu.style.display = attachMenu.style.display === 'flex' ? 'none' : 'flex';
    });
    document.addEventListener('click', (e) => {
        if (attachMenu.contains(e.target)) return;
        if (e.target === attachBtn || attachBtn.contains(e.target)) return;
        closeMenu();
    });
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') closeMenu();
    });
    const processFiles = async (input) => {
        const files = Array.from(input.files);
        input.value = '';
        closeMenu();
        for (const f of files) {
            await handleAttachFile(f);
        }
    };
    attachInput.addEventListener('change', () => processFiles(attachInput));
    if (attachDocInput) attachDocInput.addEventListener('change', () => processFiles(attachDocInput));
    attachMenu.querySelectorAll('.attach-menu-item').forEach((item) => {
        item.addEventListener('click', (e) => {
            e.stopPropagation();
            const type = item.getAttribute('data-attach-type');
            if (type === 'image') {
                if (!currentModelHasVision()) {
                    showToast('The selected model does not support vision', 'error');
                    closeMenu();
                    return;
                }
                attachInput.click();
            } else {
                attachDocInput.click();
            }
            closeMenu();
        });
    });
})();

// Drag-and-drop files directly onto the bottom dock (status bar + prompt bar).
(function () {
    const dropTarget = document.getElementById('bottom-dock-area');
    if (!dropTarget) return;
    ['dragenter', 'dragover'].forEach(evt => {
        dropTarget.addEventListener(evt, (e) => {
            if (!e.dataTransfer) return;
            if (e.dataTransfer.items && Array.from(e.dataTransfer.items).some(it => it.kind === 'file')) {
                e.preventDefault(); e.stopPropagation();
                dropTarget.classList.add('dropzone-active');
            }
        });
    });
    ['dragleave', 'dragend'].forEach(evt => {
        dropTarget.addEventListener(evt, (e) => {
            e.preventDefault(); e.stopPropagation();
            dropTarget.classList.remove('dropzone-active');
        });
    });
    dropTarget.addEventListener('drop', async (e) => {
        e.preventDefault(); e.stopPropagation();
        dropTarget.classList.remove('dropzone-active');
        const files = e.dataTransfer ? Array.from(e.dataTransfer.files) : [];
        if (!files.length) return;
        for (const f of files) {
            await handleAttachFile(f);
        }
    });
})();

input.addEventListener('paste', async (e) => {
    const items = e.clipboardData && e.clipboardData.items;
    if (!items) return;
    const imageItem = Array.from(items).find(it => it.type && it.type.startsWith('image/'));
    if (imageItem) {
        e.preventDefault();
        if (!currentModelHasVision()) {
            showToast('Cannot paste image: the selected model does not support vision', 'error');
            return;
        }
        const file = imageItem.getAsFile();
        if (!file) return;
        try {
            const dataUrl = await toPngDataUrl(file);
            pastedImageCounter++;
            const ext = (file.type.split('/')[1] || 'png').split('+')[0];
            attachReference({
                type: 'image',
                name: file.name && file.name !== 'image.png' ? file.name : `pasted-image-${pastedImageCounter}.${ext}`,
                dataUrl,
                mimeType: 'image/png'
            });
        } catch (err) {
            showToast(`Could not read pasted image: ${err.message}`, 'error');
        }
        return;
    }
    const text = e.clipboardData.getData('text/plain');
    if (!text) return;
    const lineCount = text.split('\n').length;
    if (lineCount > PASTE_LINE_THRESHOLD) {
        e.preventDefault();
        pastedTextCounter++;
        attachReference({
            type: 'paste',
            name: `pasted-text-${pastedTextCounter}.txt`,
            content: text,
            lineCount
        });
    }
});

term.addEventListener('scroll', () => {
    const prevTop = _lastTermScrollTop;
    _lastTermScrollTop = term.scrollTop;
    if (programmaticScroll) return;
    const atBottom = term.scrollHeight - term.scrollTop - term.clientHeight < 20;
    if (atBottom || !hasScrollableOverflow()) {
        state.userScrolledUp = false;
        if (jumpBtn) jumpBtn.style.display = 'none';
    } else if (term.scrollTop < prevTop - 1) {
        state.userScrolledUp = true;
        ensureJumpBtn().style.display = 'flex';
    } else if (!state.userScrolledUp) {
        scheduleSettleScroll();
    }
});

new MutationObserver((records) => {
    // Collapse-all visibility tracks expand state, independent of scroll:
    // chat HTML restored from a session reload can contain expanded boxes.
    if (collapseAllBtn) updateCollapseAllBtn();
    if (state.userScrolledUp) return;
    for (const r of records) {
        const n = r.target.nodeType === 1 ? r.target : r.target.parentElement;
        if (n && n.closest && n.closest('[data-live-spinner], .running-tool-spinner')) continue;
        scheduleSettleScroll();
        return;
    }
}).observe(term, { childList: true, subtree: true, characterData: true });

term.addEventListener('load', () => smartScroll(), true);
term.addEventListener('wheel', (e) => {
    if (e.deltaY < 0 && hasScrollableOverflow()) {
        state.userScrolledUp = true;
        ensureJumpBtn().style.display = 'flex';
    }
}, { passive: true });

railObserver.observe(term, { childList: true });
term.addEventListener('scroll', updatePromptRail);

// PageUp/PageDown (and Home/End) used to scroll #chat via its native
// scrollbar. With the native bar hidden in favor of the custom rail, focus
// sits in the prompt input (or nowhere focusable) and the keys fall through.
// Listen at document level and scroll #chat directly, but only when focus
// isn't in something that owns these keys (prompt input, Monaco, fields).
// Capture phase so we win before any other handler; Ctrl/Meta/Alt combos
// (Ctrl+PageUp/Down = tab cycling) are left alone.
term.tabIndex = 0;
document.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key !== 'PageDown' && e.key !== 'PageUp' && e.key !== 'End' && e.key !== 'Home') return;
    const ae = document.activeElement;
    if (ae && ae !== document.body && ae !== term && !term.contains(ae)) {
        const tag = ae.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || ae.isContentEditable ||
            ae.closest?.('.monaco-editor, [contenteditable="true"], [contenteditable=""]')) return;
    }
    const page = Math.max(term.clientHeight * 0.9, 1);
    if (e.key === 'PageDown') { e.preventDefault(); term.scrollBy({ top: page }); }
    else if (e.key === 'PageUp') { e.preventDefault(); term.scrollBy({ top: -page }); }
    else if (e.key === 'End') { e.preventDefault(); term.scrollTop = term.scrollHeight; }
    else if (e.key === 'Home') { e.preventDefault(); term.scrollTop = 0; }
}, true);

if (term) {
    _railWrapCount = term.querySelectorAll('.chat-prompt-wrap').length;
    rebuildPromptRailTicks();
    updatePromptRail();
    initPromptRailDrag();
    promptRail.addEventListener('pointerenter', () => setPromptRailHovering(true));
    promptRail.addEventListener('pointerleave', () => setPromptRailHovering(false));
}

document.getElementById('prompt-bar').addEventListener('click', (e) => {
    if (e.target === input) return;
    if (e.target.closest('button, input, textarea, select, a, .attach-menu, .mode-tab-btn, #model-select-btn')) return;
    input.focus();
});

document.getElementById('statusbar').addEventListener('click', () => { input.focus(); });

term.addEventListener('click', (e) => {
    const openSubagentReportBtn = e.target.closest('[data-open-subagent-report-id]');
    if (openSubagentReportBtn) {
        e.preventDefault();
        e.stopPropagation();
        const saId = openSubagentReportBtn.getAttribute('data-open-subagent-report-id');
        if (saId) window.subagentsUI?.openSubagentTab?.(saId, 'report');
        return;
    }
    const openSubagentBtn = e.target.closest('[data-open-subagent-id]');
    if (openSubagentBtn) {
        e.preventDefault();
        e.stopPropagation();
        const saId = openSubagentBtn.getAttribute('data-open-subagent-id');
        if (saId) window.subagentsUI?.openSubagentTab?.(saId, 'thread');
        return;
    }
    const attachedImg = e.target.closest('.chat-attachment-image[data-attachment-id], .tool-preview-image-thumb[data-attachment-id]');
    if (attachedImg) {
        window.openAttachmentTab(attachedImg.getAttribute('data-attachment-id'));
        return;
    }
    const attachedPaste = e.target.closest('.prompt-chip.attachment-paste[data-attachment-id]');
    if (attachedPaste) {
        window.openAttachmentTab(attachedPaste.getAttribute('data-attachment-id'));
        return;
    }
    const skipBtn = e.target.closest('.btn-skip-thinking');
    if (skipBtn) {
        window.skipCurrentThinking(e);
        return;
    }
    const reconnectBtn = e.target.closest('.btn-force-reconnect');
    if (reconnectBtn) {
        e.preventDefault();
        e.stopPropagation();
        const g = getGenState(state.activeSessionId);
        if (g.forceReconnect) g.forceReconnect();
        return;
    }
    const copyBtn = e.target.closest('.btn-copy-code');
    if (copyBtn) {
        const codeBlock = copyBtn.closest('.code-box').querySelector('pre code');
        if (codeBlock) {
            navigator.clipboard.writeText(codeBlock.innerText);
            const icon = copyBtn.querySelector('.icon');
            icon.innerText = 'check';
            icon.style.color = 'var(--green)';
            setTimeout(() => {
                icon.innerText = 'content_copy';
                icon.style.color = '';
            }, 2000);
        }
        return;
    }
    const thoughtHdr = e.target.closest('.thought-header');
    if (thoughtHdr) {
        const thoughtBox = thoughtHdr.closest('.thought-box');
        if (thoughtBox) {
            thoughtBox.classList.toggle('collapsed');
            persistChatHTML(state.activeSessionId);
            updateCollapseAllBtn();
        }
        return;
    }
    const toolHdr = e.target.closest('.tool-box-header');
    if (toolHdr) {
        const toolBox = toolHdr.closest('.tool-box');
        if (toolBox) {
            toolBox.classList.toggle('collapsed');
            persistChatHTML(state.activeSessionId);
            updateCollapseAllBtn();
        }
        e.stopPropagation();
        return;
    }
    const toolGroupHdr = e.target.closest('.tool-group-header');
    if (toolGroupHdr) {
        const toolGroup = toolGroupHdr.closest('.tool-group');
        if (toolGroup) {
            toolGroup.classList.toggle('collapsed');
            persistChatHTML(state.activeSessionId);
            updateCollapseAllBtn();
        }
        return;
    }
    const isTextSelected = window.getSelection().toString().length > 0;
    const isInteractive = e.target.closest('button, input, textarea, details, summary, a, .plan-action-card, .thought-box, .tool-box');
    if (!isTextSelected && !isInteractive) {
        focusPrompt();
    }
});

input.addEventListener('input', () => {
    if (input.value === '') state.promptDirty = false;
    resizePrompt();
    checkAutocomplete();
});

effortSelectBtn.addEventListener('click', () => {
    if (_effortSelectState.visible) closeEffortSelect(); else openEffortSelect();
});
effortSelectOverlay.addEventListener('click', closeEffortSelect);

// "N modified" count in the prompt toolbar opens the sidebar's Modified Files view.
document.getElementById('status-info').addEventListener('click', () => {
    if (window.state?.modifiedFiles?.size) window.openModifiedFilesPanel();
});

document.addEventListener('keydown', (e) => {
    if (!_effortSelectState.visible) return;
    const { options } = getEffortOptions();
    const lastIndex = options.length - 1;
    // Skip disabled (unsupported) entries while navigating.
    const step = (delta) => {
        let idx = _effortSelectState.selectedIdx;
        for (let stepCount = 0; stepCount < options.length; stepCount++) {
            idx = Math.max(0, Math.min(lastIndex, idx + delta));
            if (options[idx] && options[idx].available) break;
        }
        _effortSelectState.selectedIdx = idx;
        renderEffortSelectList();
    };
    if (e.key === 'ArrowDown') {
        e.preventDefault();
        step(1);
    } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        step(-1);
    } else if (e.key === 'Enter') {
        e.preventDefault();
        const opt = options[_effortSelectState.selectedIdx];
        if (opt && opt.available) selectEffort(opt.value);
    } else if (e.key === 'Escape') {
        e.preventDefault();
        closeEffortSelect();
    }
});

// The chat pane can get narrow even on a wide screen (e.g. both sidebars open),
// which @media queries can't see. Toggle a class on the prompt bar when it is
// constrained so the top row can shed secondary details (see .prompt-narrow CSS).
const promptBarEl = document.getElementById('prompt-bar');
if (promptBarEl && typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(() => {
        promptBarEl.classList.toggle('prompt-narrow', promptBarEl.offsetWidth < 950);
    }).observe(promptBarEl);
}

modelSelectBtn.addEventListener('click', () => {
    if (_modelSelectState.visible) closeModelSelect(); else openModelSelect();
});
modelSelectOverlay.addEventListener('click', closeModelSelect);
modelSelectConfigBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    closeModelSelect();
    openModelsModal();
});

mmAddProviderBtn.addEventListener('click', () => {
    MODEL_PROVIDERS.push(mmNewProvider());
    _mmSelectedIdx = MODEL_PROVIDERS.length - 1;
    modelsModalEl.classList.add('mm-detail-open');
    commitModelsChange();
    renderModelsModal('.mm-detail-title-input');
});
modelsModalClose.addEventListener('click', closeModelsModal);
modelsModalOverlay.addEventListener('click', (e) => {
    if (e.target === modelsModalOverlay) closeModelsModal();
});
document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && modelsModalOverlay.style.display === 'flex' && !(_modelPickerState && _modelPickerState.visible)) closeModelsModal();
});

modelSelectSearch.addEventListener('input', (e) => {
    _modelSelectState.filter = e.target.value;
    _modelSelectState.selectedIdx = 0;
    renderModelSelectList();
});

modelSelectSearch.addEventListener('keydown', (e) => {
    const entries = getModelEntriesFiltered();
    if (e.key === 'ArrowDown') {
        e.preventDefault();
        _modelSelectState.selectedIdx = Math.min(_modelSelectState.selectedIdx + 1, entries.length - 1);
        renderModelSelectList();
    } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        _modelSelectState.selectedIdx = Math.max(_modelSelectState.selectedIdx - 1, 0);
        renderModelSelectList();
    } else if (e.key === 'Enter') {
        e.preventDefault();
        const entry = entries[_modelSelectState.selectedIdx];
        if (entry) {
            setSelectedModel(entry.providerName, entry.name);
            closeModelSelect();
        }
    } else if (e.key === 'Escape') {
        e.preventDefault();
        closeModelSelect();
    }
});

modelPickerClose.addEventListener('click', hideModelPicker);
modelPickerOverlay.addEventListener('click', hideModelPicker);
modelPickerSearch.addEventListener('input', (e) => {
    _modelPickerState.filter = e.target.value;
    _modelPickerState.selectedIdx = 0;
    renderModelPickerList();
});
modelPickerSearch.addEventListener('keydown', (e) => {
    const { apiModels, filter, selectedIdx } = _modelPickerState;
    const q = filter.toLowerCase();
    const filtered = apiModels.filter(m => ((m.id || m.name || '').toLowerCase()).includes(q));
    if (e.key === 'ArrowDown') {
        e.preventDefault();
        _modelPickerState.selectedIdx = Math.min(selectedIdx + 1, filtered.length - 1);
        renderModelPickerList();
    } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        _modelPickerState.selectedIdx = Math.max(selectedIdx - 1, 0);
        renderModelPickerList();
    } else if (e.key === 'Enter') {
        e.preventDefault();
        if (filtered[selectedIdx]) {
            selectModelFromPicker(filtered[selectedIdx]);
        }
    } else if (e.key === 'Escape') {
        e.stopPropagation();
        hideModelPicker();
    }
});

if (btnSettingsToggle) {
    btnSettingsToggle.addEventListener('click', (e) => {
        e.stopPropagation();
        hideSessionPopover();
        if (typeof hideWorkspacePopover === 'function') hideWorkspacePopover();
        openSettingsModal('security');
    });
}

if (btnSidebarToggleMobile) {
    btnSidebarToggleMobile.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleMobileSidebar();
    });
}
if (btnSidebarCloseMobile) {
    btnSidebarCloseMobile.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleMobileSidebar(false);
    });
}
if (btnSidebarCloseMobile2) {
    btnSidebarCloseMobile2.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleMobileSidebar(false);
    });
}
if (sidebarOverlay) {
    sidebarOverlay.addEventListener('click', () => {
        toggleMobileSidebar(false);
    });
}
document.addEventListener('click', (e) => {
    if (window.innerWidth <= 768 && sidebarEl.classList.contains('mobile-open')) {
        const clickedInSidebar = e.composedPath().includes(sidebarEl);
        const clickedToggle = e.target === btnSidebarToggleMobile || btnSidebarToggleMobile?.contains(e.target);
        if (!clickedInSidebar && !clickedToggle) {
            toggleMobileSidebar(false);
        }
    }
});
window.addEventListener('resize', () => {
    if (window.innerWidth > 768) {
        toggleMobileSidebar(false);
    }
});

toolsListEl.addEventListener('mouseover', (e) => {
    _permCtrlDown = e.ctrlKey || e.metaKey;
    const btn = _permSwitchBtn(e.target);
    if (btn !== _permHoverBtn) _permHoverBtn = btn;
    refreshGroupPermPreview();
});
toolsListEl.addEventListener('mouseleave', () => {
    _permHoverBtn = null;
    refreshGroupPermPreview();
});
toolsListEl.addEventListener('click', (e) => {
    if (!(e.ctrlKey || e.metaKey)) return;
    const btn = _permSwitchBtn(e.target);
    if (!btn) return;
    const panel = btn.closest('.tool-section-panel');
    if (!panel) return;
    e.stopPropagation();
    e.preventDefault();
    applyGroupPermission(panel, btn.dataset.sValue);
    _permHoverBtn = btn;
    _permCtrlDown = true;
    refreshGroupPermPreview();
}, true);
document.addEventListener('keydown', (e) => {
    if (e.key === 'Control' || e.key === 'Meta') { _permCtrlDown = true; refreshGroupPermPreview(); }
});
document.addEventListener('keyup', (e) => {
    if (e.key === 'Control' || e.key === 'Meta') { _permCtrlDown = e.ctrlKey || e.metaKey; refreshGroupPermPreview(); }
});
window.addEventListener('blur', () => { _permCtrlDown = false; refreshGroupPermPreview(); });

document.getElementById('btn-perm-allow').addEventListener('click', () => closePerm(true));
document.getElementById('btn-perm-deny').addEventListener('click', () => closePerm(false, permRejectReason.value.trim()));
permRejectReason.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') closePerm(false, permRejectReason.value.trim());
    e.stopPropagation();
});
document.getElementById('btn-perm-always').addEventListener('click', () => {
    if (currentPendingTool && toolRegistry[currentPendingTool]) {
        setToolPermission(currentPendingTool, 'always');
        renderToolsList();
    }
    closePerm(true);
});

window.addEventListener('DOMContentLoaded', async () => {
    const appInit = document.getElementById('app-initializer');
    const windowEl = document.getElementById('window');
    const noFolderOverlay = document.getElementById('no-folder-overlay');
    try {
        if (typeof remoteInit === 'function') {
            try { await remoteInit(); } catch (e) { console.error('[remote_store] init failed:', e); }
        }
        // lsRead: localStorage first, then the in-memory server copy retained when
        // localStorage was too full to write during hydration.
        const storedModels = window.lsRead('models_json');
        const parsedStored = storedModels ? JSON.parse(storedModels) : null;
        MODEL_PROVIDERS = isValidProvidersShape(parsedStored) ? parsedStored : seedDefaultModels();
        if (!storedModels || !isValidProvidersShape(parsedStored)) {
            window.lsSafeSet('models_json', JSON.stringify(MODEL_PROVIDERS));
        }
    } catch(e) {
        MODEL_PROVIDERS = seedDefaultModels();
        window.lsSafeSet('models_json', JSON.stringify(MODEL_PROVIDERS));
    }
    if (ensureModelUuids()) window.lsSafeSet('models_json', JSON.stringify(MODEL_PROVIDERS));
    renderModelDropdown();
    registerModelsVirtualFile();
    try {
        const storedPrompts = window.lsRead('mode_prompts_json');
        const parsed = storedPrompts ? JSON.parse(storedPrompts) : null;
        const defaults = seedDefaultModePrompts();
        if (parsed && typeof parsed === 'object') {
            MODE_PROMPTS = { ...defaults };
            for (const k of Object.keys(parsed)) {
                MODE_PROMPTS[k] = parsed[k];
                if (!PROMPT_MODE_ORDER.includes(k)) {
                    PROMPT_MODE_ORDER.push(k);
                    const promptFile = `${PROMPTS_DIR}/${k}.md`;
                    MODE_PROMPT_FILES[k] = promptFile;
                    PROMPT_FILE_MODES[promptFile] = k;
                }
            }
            if (typeof upgradeLegacyModePrompts === 'function' && upgradeLegacyModePrompts(MODE_PROMPTS).length) {
                window.lsSafeSet('mode_prompts_json', JSON.stringify(MODE_PROMPTS));
            }
        } else {
            MODE_PROMPTS = defaults;
        }
        if (!storedPrompts) window.lsSafeSet('mode_prompts_json', JSON.stringify(MODE_PROMPTS));
    } catch(e) {
        MODE_PROMPTS = seedDefaultModePrompts();
    }
    registerPromptsVirtualFile();
    AppConfig.load();
    applyConfigToUI();
    // Restore persisted sidebar width (only when not collapsed and not mobile).
    if (!sidebarEl.classList.contains('collapsed') && window.innerWidth > 768) {
        applySidebarWidth(Number(AppConfig.get('sidebar-width', 314)) || 314);
    }
    registerToolsVirtualFiles();
    registerConfigVirtualFile();
    renderToolsList();
    renderExplorerTree();
    const hist = window.lsRead('prompt-history');
    if (hist) { try { state.promptHistory = JSON.parse(hist); } catch(e) {} }
    document.getElementById('settings-ui-theme').addEventListener('change', e => {
        AppConfig.set('ui-theme', e.target.value);
        applyTheme();
    });
    document.getElementById('settings-thinking-timeout').addEventListener('input', e => AppConfig.set('thinking-timeout', e.target.value));
    document.getElementById('settings-tool-timeout').addEventListener('input', e => AppConfig.set('tool-timeout', e.target.value));
    initDuoSwitch('settings-keep-skipped-thinking', isOn => AppConfig.set('keep-skipped-thinking', isOn ? "true" : "false"));
    initDuoSwitch('settings-glow-enabled', isOn => {
        AppConfig.set('glow-enabled', isOn ? "true" : "false");
        updateGenGlow();
    });
    document.getElementById('shield-agent-switch').addEventListener('click', e => {
        const btn = e.target.closest('[data-agent-val]');
        if (!btn) return;
        const val = btn.dataset.agentVal;
        AppConfig.set('hide-agent-files', val === 'hide' ? 'true' : 'false');
        updateAgentFilesSwitch();
    });
    const btnWindowToggle = document.getElementById('btn-window-toggle');
    if (btnWindowToggle) {
        btnWindowToggle.addEventListener('click', () => {
            const currentMode = AppConfig.get('window-mode', 'floating') === 'maximized' ? 'maximized' : 'floating';
            const nextMode = currentMode === 'maximized' ? 'floating' : 'maximized';
            AppConfig.set('window-mode', nextMode);
            applyWindowMode(nextMode);
            setTimeout(() => {
                window.dispatchEvent(new Event('resize'));
            }, 160);
        });
    }
    const _ctEl = document.getElementById('settings-compress-threshold');
    const _cpEl = document.getElementById('settings-compress-preserve');
    initDuoSwitch('settings-compress-enabled', isOn => AppConfig.set('compress-enabled', isOn ? 'true' : 'false'));
    initDuoSwitch('settings-webdav-sync-agent', isOn => {
        AppConfig.set('webdav-sync-agent', isOn ? 'true' : 'false');
        if (isOn && rootHandle && rootHandle.isWebDAV) syncAgentFilesWithWorkspace();
    });
    if (_ctEl) _ctEl.addEventListener('input', e => AppConfig.set('compress-threshold', e.target.value));
    if (_cpEl) _cpEl.addEventListener('input', e => AppConfig.set('compress-preserve', e.target.value));
    document.getElementById('btn-clear-data').addEventListener('click', () => {
        openClearDataModal();
    });
    const cdOverlay = document.getElementById('cleardata-modal-overlay');
    const cdCheckboxes = {
        checkpoints: document.getElementById('cleardata-opt-checkpoints'),
        sessions: document.getElementById('cleardata-opt-sessions'),
        models: document.getElementById('cleardata-opt-models'),
        customTools: document.getElementById('cleardata-opt-custom-tools'),
        settings: document.getElementById('cleardata-opt-settings'),
        wsCaches: document.getElementById('cleardata-opt-ws-caches')
    };
    document.getElementById('cleardata-modal-close').addEventListener('click', closeClearDataModal);
    document.getElementById('cleardata-cancel').addEventListener('click', closeClearDataModal);
    cdOverlay.addEventListener('click', (e) => {
        if (e.target === cdOverlay) closeClearDataModal();
    });
    document.getElementById('cleardata-select-all').addEventListener('click', () => {
        Object.values(cdCheckboxes).forEach(cb => { cb.checked = true; });
    });
    document.getElementById('cleardata-select-none').addEventListener('click', () => {
        Object.values(cdCheckboxes).forEach(cb => { cb.checked = false; });
    });
    document.getElementById('cleardata-confirm').addEventListener('click', async () => {
        const opts = {
            checkpoints: cdCheckboxes.checkpoints.checked,
            sessions: cdCheckboxes.sessions.checked,
            models: cdCheckboxes.models.checked,
            customTools: cdCheckboxes.customTools.checked,
            settings: cdCheckboxes.settings.checked,
            wsCaches: !!(cdCheckboxes.wsCaches && cdCheckboxes.wsCaches.checked)
        };
        if (!opts.checkpoints && !opts.sessions && !opts.models && !opts.customTools && !opts.settings && !opts.wsCaches) {
            closeClearDataModal();
            return;
        }
        closeClearDataModal();
        await clearSelectedData(opts);
        setTimeout(() => location.reload(), 900);
    });
    renderRecentFoldersList();   // legacy hidden list, still feeds the workspace popover
    renderExplorerTree();
    await loadAllSessions();
    await initMonaco();
    if (monacoEditor && state.currentEditorPath && state.activeTab === state.currentEditorPath) {
        try { await switchTab(state.activeTab); } catch(e) {}
    }
    if (!rootHandle) {
        if (noFolderOverlay) noFolderOverlay.classList.remove('hidden');
        if (btnExitWorkspace) btnExitWorkspace.style.display = 'none';
        if (btnSessionToggle) btnSessionToggle.style.display = 'none';
        // Null-guarded: a missing landing module must never break boot.
        if (typeof window.renderLanding === 'function') { try { window.renderLanding(); } catch (e) {} }
    } else {
        if (noFolderOverlay) noFolderOverlay.classList.add('hidden');
        if (btnExitWorkspace) btnExitWorkspace.style.display = 'flex';
        if (btnSessionToggle) btnSessionToggle.style.display = 'flex';
    }
    let startupMode = 'code';
    try {
        const storedMode = localStorage.getItem('last_mode');
        if (storedMode && MODE_CONFIG[storedMode]) startupMode = storedMode;
    } catch(e) {}
    setMode(startupMode);
    renderTabs();
    resizePrompt();
    focusPrompt();
    windowEl.classList.remove('initializing');
    if (appInit) appInit.classList.add('hidden');
    setTimeout(() => { if (appInit) appInit.style.display = 'none'; }, 350);
    forceScrollToBottomOnLoad();
    // Create the collapse-all button up front so it can appear without the
    // user ever scrolling (e.g. a restored session with expanded boxes).
    ensureCollapseAllBtn();
    updateCollapseAllBtn();
});

window.editPrompt = function(msgId) {
    const wrap = document.querySelector(`[data-msg-id="${msgId}"]`);
    if (!wrap || wrap.classList.contains('editing')) return;
    const rawPrompt = wrap.getAttribute('data-raw');
    if (rawPrompt === null) return;
    beginInlineEdit(msgId);
};

window.copyAssistantMsg = function(btn) {
    const wrap = btn.closest('.log-entry');
    if (!wrap) return;
    const raw = wrap.getAttribute('data-raw-msg');
    if (raw === null) return;
    navigator.clipboard.writeText(raw).then(() => {
        const icon = btn.querySelector('.icon');
        if (icon) {
            icon.innerText = 'check';
            icon.style.color = 'var(--green)';
            setTimeout(() => {
                icon.innerText = 'content_copy';
                icon.style.color = '';
            }, 1500);
        }
    });
};

window.copyPrompt = function(msgId) {
    const el = document.querySelector(`[data-msg-id="${msgId}"]`);
    if (!el) return;
    const rawPrompt = el.getAttribute('data-raw');
    if (rawPrompt === null) return;
    navigator.clipboard.writeText(rawPrompt).then(() => {
        const btn = el.querySelector('.btn-prompt-action.copy .icon');
        if (btn) {
            btn.innerText = 'check';
            btn.style.color = 'var(--green)';
            setTimeout(() => {
                btn.innerText = 'content_copy';
                btn.style.color = '';
            }, 1500);
        }
    });
};

window.deletePrompt = function(msgId) {
    const hasEdits = messageHasFileEdits(collectIdsFromMessage(state.activeSessionId, msgId));
    if (msgDeleteRevertBtn) msgDeleteRevertBtn.style.display = hasEdits ? '' : 'none';
    _pendingDeleteMsgId = msgId;
    msgDeleteModalOverlay.classList.add('visible');
};

msgDeleteOnlyBtn.addEventListener('click', () => {
    if (_pendingDeleteMsgId) commitMsgDelete(_pendingDeleteMsgId, false);
});
msgDeleteRevertBtn.addEventListener('click', async () => {
    if (_pendingDeleteMsgId) {
        msgDeleteRevertBtn.disabled = true;
        try {
            await commitMsgDelete(_pendingDeleteMsgId, true);
        } finally {
            msgDeleteRevertBtn.disabled = false;
        }
    }
});
msgDeleteCancelBtn.addEventListener('click', hideMsgDeleteModal);
msgDeleteModalCloseBtn.addEventListener('click', hideMsgDeleteModal);
msgDeleteModalOverlay.addEventListener('click', (e) => {
    if (e.target === msgDeleteModalOverlay) hideMsgDeleteModal();
});
msgEditOnlyBtn.addEventListener('click', () => commitEditFromModal(false));
msgEditRevertBtn.addEventListener('click', () => commitEditFromModal(true));
msgEditCancelBtn.addEventListener('click', hideMsgEditModal);
msgEditModalCloseBtn.addEventListener('click', hideMsgEditModal);
msgEditModalOverlay.addEventListener('click', (e) => {
    if (e.target === msgEditModalOverlay) hideMsgEditModal();
});

document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
        if (document.getElementById('yesno-modal-overlay').style.display === 'flex') return;
        if (acPopup.style.display === 'block') {
            acPopup.style.display = 'none';
            return;
        }
        if (typeof workspacesPopoverOverlay !== 'undefined' && workspacesPopoverOverlay && workspacesPopoverOverlay.style.display === 'block') {
            if (typeof hideWorkspacePopover === 'function') hideWorkspacePopover();
            return;
        }
        if (sessionsPopoverOverlay.style.display === 'block') {
            hideSessionPopover();
            return;
        }
        if (_toolModelPicker.visible) {
            closeToolModelPicker();
            return;
        }
        const settingsOverlay = document.getElementById('settings-modal-overlay');
        if (settingsOverlay && settingsOverlay.style.display === 'flex') {
            closeSettingsModal();
            return;
        }
        if (contextMenu.style.display === 'block') {
            contextMenu.style.display = 'none';
            return;
        }
        if (viewChanges.style.display !== 'none' && state.checkpointModalMode === 'file' && state.checkpointModalFile) {
            window.showAllCheckpoints();
            return;
        }
        const editingWrap = document.querySelector('.chat-prompt-wrap.editing');
        if (editingWrap) {
            cancelInlineEdit(editingWrap.getAttribute('data-msg-id'));
            focusPrompt();
            return;
        }
    }
});

window.continueTask = async () => {
    removeContinueButtons();
    await runTask("Continue execution with the next required steps until completion.");
};

document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') vfsFlushIfDirty(); });
window.addEventListener('pagehide', vfsFlushIfDirty);
window.addEventListener('beforeunload', (e) => {
    const busy = Object.values(state.sessions).some(s => s._gen && (s._gen.isRunning || s._gen.compressionInFlight));
    if (!busy) return;
    e.preventDefault();
    e.returnValue = '';
});

(function initTriSwitchThumbs() {
    const pending = new Set();
    let raf = 0;
    const LEVELS = ['never', 'ask', 'always', 'off', 'on'];
    function syncThumb(sw) {
        if (!sw.isConnected) return;
        let thumb = sw._triThumb;
        if (!thumb || thumb.parentNode !== sw) {
            thumb = document.createElement('span');
            thumb.className = 'tri-thumb no-anim';
            thumb.setAttribute('aria-hidden', 'true');
            sw.insertBefore(thumb, sw.firstChild);
            sw._triThumb = thumb;
            sw.classList.add('has-thumb');
            if (sizeObserver) sizeObserver.observe(sw);
        }
        const btn = sw.querySelector('.tri-btn.active');
        const br = btn && btn.getBoundingClientRect();
        if (!btn || !br.width) {
            thumb.classList.add('no-anim');
            thumb.style.opacity = '0';
            return;
        }
        const sr = sw.getBoundingClientRect();
        const x = br.left - sr.left - sw.clientLeft;
        const y = br.top - sr.top - sw.clientTop;
        const wasFirst = thumb.classList.contains('no-anim');
        thumb.style.width = br.width + 'px';
        thumb.style.height = br.height + 'px';
        thumb.style.transform = 'translate(' + x + 'px,' + y + 'px)';
        thumb.style.opacity = '1';
        thumb.dataset.level = LEVELS.find(l => btn.classList.contains(l)) || '';
        if (wasFirst) {
            void thumb.offsetWidth;
            thumb.classList.remove('no-anim');
        }
    }
    function queue(sw) {
        pending.add(sw);
        if (!raf) raf = requestAnimationFrame(() => {
            raf = 0;
            const list = Array.from(pending);
            pending.clear();
            list.forEach(syncThumb);
        });
    }
    const sizeObserver = ('ResizeObserver' in window)
        ? new ResizeObserver(entries => entries.forEach(en => queue(en.target)))
        : null;
    new MutationObserver(muts => {
        for (const m of muts) {
            if (m.type === 'attributes') {
                const t = m.target;
                if (!t.classList || !t.classList.contains('tri-btn')) continue;
                const sw = t.closest('.tri-switch');
                if (sw) queue(sw);
            } else {
                if (m.target.closest && m.target.closest('#chat')) continue;
                m.addedNodes.forEach(n => {
                    if (n.nodeType !== 1) return;
                    if (n.matches('.tri-switch')) queue(n);
                    n.querySelectorAll('.tri-switch').forEach(queue);
                });
            }
        }
    }).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'] });
    document.querySelectorAll('.tri-switch').forEach(queue);
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => {
        document.querySelectorAll('.tri-switch').forEach(queue);
    });
})();

(function makeToolApiFresh() {
    const MUTATING_TOOL_APIS = new Set(['writeFile', 'renameFile', 'deleteFile', 'mkdir']);
    ['readFile', 'writeFile', 'readImage', 'readFileBytes', 'renameFile', 'deleteFile', 'mkdir', 'fileExists', 'statFile', 'isBinary'].forEach(name => {
        const orig = TOOL_API_METHODS[name];
        const force = MUTATING_TOOL_APIS.has(name);
        TOOL_API_METHODS[name] = async (toolName, args, ...rest) => {
            const a = args || [];
            // This wrapper is the OUTER one, so it must correct a bash-style "/workspace/..."
            // path before refreshPathMeta() (and before the strip wrapper in constants.js
            // underneath) ever sees it — otherwise meta is refreshed for a phantom nested file.
            // It also records the correction on the run entry (rest[1]): the inner wrapper gets
            // an already-clean path and would otherwise note nothing.
            const slots = window.TOOL_PATH_ARG_SLOTS ? window.TOOL_PATH_ARG_SLOTS[name] : null;
            if (slots && typeof window.normalizeToolPath === 'function') {
                for (const i of slots) {
                    if (typeof a[i] !== 'string') continue;
                    const r = window.normalizeToolPath(a[i]);
                    if (r && r.stripped && r.path) {
                        const from = a[i];
                        a[i] = r.path;
                        if (typeof window.recordToolPathStrip === 'function') window.recordToolPathStrip(rest[1], from, r.path);
                    }
                }
            }
            await refreshPathMeta(a[0], { force });
            if (name === 'renameFile' && a[1]) {
                const resolved = typeof resolveRenamePaths === 'function' ? resolveRenamePaths(a[0], a[1]) : null;
                if (resolved && !resolved.error && resolved.newPath && resolved.newPath !== resolved.oldPath) {
                    await refreshPathMeta(resolved.newPath, { force: true });
                }
            }
            return orig(toolName, a, ...rest);
        };
    });
    const origList = TOOL_API_METHODS.listFiles;
    TOOL_API_METHODS.listFiles = async (...a) => {
        await ensureWorkspaceFresh();
        return origList(...a);
    };
})();

input.addEventListener('input', () => {
    state.composerRevision = (state.composerRevision || 0) + 1;
});

input.addEventListener('keydown', async (e) => {
    if (acPopup.style.display === 'block') {
        if (e.key === 'ArrowDown') {
            e.preventDefault();
            acSelectedIdx = (acSelectedIdx + 1) % acMatches.length;
            renderAutocomplete();
            return;
        } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            acSelectedIdx = (acSelectedIdx - 1 + acMatches.length) % acMatches.length;
            renderAutocomplete();
            return;
        } else if (e.key === 'Tab') {
            e.preventDefault();
            if (acMatches[acSelectedIdx]) selectAutocompleteItem(acMatches[acSelectedIdx]);
            return;
        }
    }
    if (!state.promptDirty && !input.value.includes('\n')) {
        if (e.key === 'ArrowUp') {
            if (state.promptHistory.length) {
                state.historyIdx = Math.min(state.historyIdx + 1, state.promptHistory.length - 1);
                input.value = state.promptHistory[state.historyIdx];
                resizePrompt();
            }
        } else if (e.key === 'ArrowDown') {
            if (state.historyIdx > 0) {
                state.historyIdx--;
                input.value = state.promptHistory[state.historyIdx];
                resizePrompt();
            } else {
                state.historyIdx = -1; input.value = "";
                resizePrompt();
            }
        }
    }
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') {
        state.promptDirty = true;
    }
    if (e.key === 'Enter') {
        if (acPopup.style.display === 'block' && !e.ctrlKey && !e.metaKey) {
            e.preventDefault();
            const chosen = acMatches[acSelectedIdx];
            if (chosen) {
                selectAutocompleteItem(chosen);
            } else {
                acPopup.style.display = 'none';
            }
            return;
        }
        if (e.ctrlKey || e.metaKey) {
            e.preventDefault();
            if (acPopup.style.display === 'block') {
                const chosen = acMatches[acSelectedIdx];
                acPopup.style.display = 'none';
                if (chosen) {
                    if (chosen.type === 'file') {
                        selectAutocompleteItem(chosen);
                        return;
                    } else {
                        input.value = chosen.value;
                    }
                }
            }
            await submitPrompt({ deliveryMode: getPromptDeliveryMode(state.activeSessionId) });
        }
    }
});

const btnAboutToggle = document.getElementById('btn-about-toggle');
if (btnAboutToggle) {
    btnAboutToggle.addEventListener('click', (e) => {
        e.stopPropagation();
        hideSessionPopover();
        if (typeof hideWorkspacePopover === 'function') hideWorkspacePopover();
        openSettingsModal('about');
    });
}

const btnThemeToggle = document.getElementById('btn-theme-toggle');
if (btnThemeToggle) {
    btnThemeToggle.addEventListener('click', (e) => {
        e.stopPropagation();
        // Three-state cycle: dark -> medium -> light -> dark. The order lives
        // in THEMES (js/constants.js); fall back to a local copy so the button
        // still cycles if constants.js somehow has not evaluated.
        const ORDER = (typeof THEMES !== 'undefined' && THEMES && THEMES.length)
            ? THEMES : ['dark', 'medium', 'light'];
        const curTheme = AppConfig.get('ui-theme', 'dark');
        const idx = ORDER.indexOf(curTheme);
        const nextTheme = ORDER[(idx + 1) % ORDER.length];
        AppConfig.set('ui-theme', nextTheme);
        applyTheme();
        const themeSelect = document.getElementById('settings-ui-theme');
        if (themeSelect) themeSelect.value = nextTheme;
    });
}

const btnSidebarSettings = document.getElementById('btn-sidebar-settings');
if (btnSidebarSettings) {
    btnSidebarSettings.addEventListener('click', (e) => {
        e.stopPropagation();
        hideSessionPopover();
        if (typeof hideWorkspacePopover === 'function') hideWorkspacePopover();
        openSettingsModal('workspace');
    });
}

newToolBrowseSearch.addEventListener('input', () => renderGithubToolsList());
newToolBrowseRefresh.addEventListener('click', () => loadGithubToolsList(true));
newToolUpdateAllBtn.addEventListener('click', updateAllGithubTools);

newToolSourceTabs.forEach(tab => {
    tab.addEventListener('click', () => setNewToolPane(tab.dataset.pane));
});

newToolDropzone.addEventListener('click', () => newToolFileInput.click());
newToolDropzone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); newToolFileInput.click(); }
});
newToolFileInput.addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (file) handleNewToolFile(file);
});
['dragenter', 'dragover'].forEach(evt => {
    newToolDropzone.addEventListener(evt, (e) => {
        e.preventDefault(); e.stopPropagation();
        newToolDropzone.classList.add('dragover');
    });
});
['dragleave', 'dragend'].forEach(evt => {
    newToolDropzone.addEventListener(evt, (e) => {
        e.preventDefault(); e.stopPropagation();
        newToolDropzone.classList.remove('dragover');
    });
});
newToolDropzone.addEventListener('drop', (e) => {
    e.preventDefault(); e.stopPropagation();
    newToolDropzone.classList.remove('dragover');
    const file = e.dataTransfer.files && e.dataTransfer.files[0];
    if (file) {
        handleNewToolFile(file);
        return;
    }
});
document.querySelector('#newtool-file-picked .newtool-file-clear').addEventListener('click', () => {
    newToolClearFile();
});
newToolNameInput.addEventListener('input', () => {
    newToolNameAutoFilled = false;
    newToolShowError('');
});
newToolCreateBtn.addEventListener('click', () => {
    const source = newToolSourceEditor.value;
    if (!source.trim()) {
        newToolShowError('Please write the tool source code.');
        newToolSourceEditor.focus();
        return;
    }
    const name = deriveToolNameFromFile(null, source);
    if (!name || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) {
        newToolShowError('Could not infer a tool name from the source. Add a valid "name" to TOOL_META.');
        newToolSourceEditor.focus();
        return;
    }
    const result = createToolFile(name, source);
    if (!result.ok) {
        newToolShowError(result.error);
        return;
    }
    closeNewToolModal();
    renderExplorerTree();
    renderToolsList();
    if (typeof window.showToast === 'function') window.showToast(`Tool "${result.name || name}" created — configure it below.`, 'success');
    if (typeof window.openToolDetail === 'function') window.openToolDetail(result.name || name);
});
newToolSourceEditor.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        newToolCreateBtn.click();
    }
});
newToolInstallBtn.addEventListener('click', async () => {
    if (!newToolDroppedSource) return;
    const name = newToolNameInput.value.trim();
    if (!name) {
        newToolShowError('Please enter a tool name.');
        newToolNameInput.focus();
        return;
    }
    const result = createToolFile(name, newToolDroppedSource);
    if (!result.ok) {
        newToolShowError(result.error);
        return;
    }
    closeNewToolModal();
    renderExplorerTree();
    renderToolsList();
    if (typeof window.showToast === 'function') window.showToast(`Tool "${result.name || name}" installed — configure it below.`, 'success');
    if (typeof window.openToolDetail === 'function') window.openToolDetail(result.name || name);
});
newToolNameInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && newToolDroppedSource) { e.preventDefault(); newToolInstallBtn.click(); }
});
const ntCloseBtn = document.getElementById('newtool-modal-close');
if (ntCloseBtn) ntCloseBtn.addEventListener('click', closeNewToolModal);
const ntCancelBtn = document.getElementById('newtool-cancel');
if (ntCancelBtn) ntCancelBtn.addEventListener('click', closeNewToolModal);
if (typeof newToolModalOverlay !== 'undefined' && newToolModalOverlay) {
    newToolModalOverlay.addEventListener('click', (e) => {
        if (e.target === e.currentTarget) closeNewToolModal();
    });
}
document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && typeof newToolModalOverlay !== 'undefined' && newToolModalOverlay && newToolModalOverlay.style.display === 'flex') {
        closeNewToolModal();
    }
});

// --- Android / Browser Back Button Modal & Workspace Navigation ---
(function initModalHistoryManager() {
    let hasWorkspaceHistory = false;
    let activeModalDepth = 0;
    let pendingProgrammaticPops = 0;
    let isHandlingPopstate = false;

    function isWorkspaceActive() {
        if (window.rootHandle) return true;
        const overlay = document.getElementById('no-folder-overlay');
        if (overlay && overlay.classList.contains('hidden')) return true;
        if (document.body && !document.body.classList.contains('no-workspace')) return true;
        return false;
    }

    function exitCurrentWorkspace() {
        if (typeof window.closeWorkspace === 'function') {
            window.closeWorkspace();
        } else {
            const exitBtn = document.getElementById('btn-exit-workspace');
            if (exitBtn) exitBtn.click();
        }
    }

    try {
        if (window.history && window.history.replaceState) {
            if (isWorkspaceActive()) {
                window.history.replaceState({ isWorkspace: false }, '');
                window.history.pushState({ isWorkspace: true }, '');
                hasWorkspaceHistory = true;
            } else {
                window.history.replaceState({ isWorkspace: false }, '');
                hasWorkspaceHistory = false;
            }
        }
    } catch (_) {}

    const TRACKED_MODALS = [
        { id: 'settings-modal-overlay', isOpen: el => el.style.display === 'flex' },
        { id: 'cleardata-modal-overlay', isOpen: el => el.style.display === 'flex' },
        { id: 'yesno-modal-overlay', isOpen: el => el.style.display === 'flex' },
        { id: 'msg-delete-modal-overlay', isOpen: el => el.classList.contains('visible') },
        { id: 'msg-edit-modal-overlay', isOpen: el => el.classList.contains('visible') },
        { id: 'webdav-modal-overlay', isOpen: el => el.style.display === 'flex' },
        { id: 'workspaces-popover-overlay', isOpen: el => el.style.display === 'block' },
        { id: 'sessions-popover-overlay', isOpen: el => el.style.display === 'block' },
        { id: 'model-picker-overlay', isOpen: el => el.style.display === 'block' },
        { id: 'model-select-overlay', isOpen: el => el.style.display === 'block' },
        { id: 'effort-select-overlay', isOpen: el => el.style.display === 'block' },
        { id: 'explorer-context-menu', isOpen: el => el.style.display === 'block' },
        { id: 'sidebar', isOpen: el => el.classList.contains('mobile-open') }
    ];

    function getOpenModalCount() {
        let count = 0;
        for (const item of TRACKED_MODALS) {
            const el = document.getElementById(item.id);
            if (el && item.isOpen(el)) count++;
        }
        return count;
    }

    function closeTopmostModal() {
        // Priority 1: Model picker dropdown
        const modelPicker = document.getElementById('model-picker-overlay');
        if (modelPicker && modelPicker.style.display === 'block') {
            if (typeof hideModelPicker === 'function') hideModelPicker();
            else if (window.hideModelPicker) window.hideModelPicker();
            else modelPicker.style.display = 'none';
            return true;
        }
        // Priority 2: Confirm / Prompt dialog
        const yesNo = document.getElementById('yesno-modal-overlay');
        if (yesNo && yesNo.style.display === 'flex') {
            const cancelBtn = document.getElementById('yesno-modal-cancel');
            if (cancelBtn) cancelBtn.click();
            else yesNo.style.display = 'none';
            return true;
        }
        // Priority 3: Clear data modal
        const clearData = document.getElementById('cleardata-modal-overlay');
        if (clearData && clearData.style.display === 'flex') {
            const cancelBtn = document.getElementById('cleardata-cancel');
            if (cancelBtn) cancelBtn.click();
            else if (typeof closeClearDataModal === 'function') closeClearDataModal();
            else clearData.style.display = 'none';
            return true;
        }
        // Priority 4: Message delete confirmation
        const msgDel = document.getElementById('msg-delete-modal-overlay');
        if (msgDel && msgDel.classList.contains('visible')) {
            const cancelBtn = document.getElementById('msg-delete-cancel-btn');
            if (cancelBtn) cancelBtn.click();
            else if (typeof hideMsgDeleteModal === 'function') hideMsgDeleteModal();
            else msgDel.classList.remove('visible');
            return true;
        }
        // Priority 5: Message edit confirmation
        const msgEdit = document.getElementById('msg-edit-modal-overlay');
        if (msgEdit && msgEdit.classList.contains('visible')) {
            const cancelBtn = document.getElementById('msg-edit-cancel-btn');
            if (cancelBtn) cancelBtn.click();
            else if (typeof hideMsgEditModal === 'function') hideMsgEditModal();
            else msgEdit.classList.remove('visible');
            return true;
        }
        // Priority 6: WebDAV connection modal
        const webdavModal = document.getElementById('webdav-modal-overlay');
        if (webdavModal && webdavModal.style.display === 'flex') {
            const cancelBtn = document.getElementById('webdav-cancel');
            if (cancelBtn) cancelBtn.click();
            else webdavModal.style.display = 'none';
            return true;
        }
        // Priority 7: Model selector dropdown above prompt bar
        const modelSelect = document.getElementById('model-select-overlay');
        if (modelSelect && modelSelect.style.display === 'block') {
            if (typeof closeModelSelect === 'function') closeModelSelect();
            else if (window.closeModelSelect) window.closeModelSelect();
            else modelSelect.style.display = 'none';
            return true;
        }
        // Priority 7b: Thinking-level (reasoning effort) dropdown above prompt bar
        const effortSelect = document.getElementById('effort-select-overlay');
        if (effortSelect && effortSelect.style.display === 'block') {
            if (typeof closeEffortSelect === 'function') closeEffortSelect();
            else if (window.closeEffortSelect) window.closeEffortSelect();
            else effortSelect.style.display = 'none';
            return true;
        }
        // Priority 8: Unified Settings modal
        const settingsModal = document.getElementById('settings-modal-overlay');
        if (settingsModal && settingsModal.style.display === 'flex') {
            if (typeof closeSettingsModal === 'function') closeSettingsModal();
            else if (window.closeSettingsModal) window.closeSettingsModal();
            else settingsModal.style.display = 'none';
            return true;
        }
        // Priority 9: Workspaces switcher popover
        const wsPop = document.getElementById('workspaces-popover-overlay');
        if (wsPop && wsPop.style.display === 'block') {
            if (typeof hideWorkspacePopover === 'function') hideWorkspacePopover();
            else if (window.hideWorkspacePopover) window.hideWorkspacePopover();
            else wsPop.style.display = 'none';
            return true;
        }
        // Priority 10: Sessions popover
        const sessPop = document.getElementById('sessions-popover-overlay');
        if (sessPop && sessPop.style.display === 'block') {
            if (typeof hideSessionPopover === 'function') hideSessionPopover();
            else if (window.hideSessionPopover) window.hideSessionPopover();
            else sessPop.style.display = 'none';
            return true;
        }
        // Priority 10: Explorer context menu
        const ctxMenu = document.getElementById('explorer-context-menu');
        if (ctxMenu && ctxMenu.style.display === 'block') {
            ctxMenu.style.display = 'none';
            return true;
        }
        // Priority 11: Mobile sidebar drawer
        const sidebar = document.getElementById('sidebar');
        if (sidebar && sidebar.classList.contains('mobile-open')) {
            if (typeof toggleMobileSidebar === 'function') toggleMobileSidebar(false);
            else if (window.toggleMobileSidebar) window.toggleMobileSidebar(false);
            else sidebar.classList.remove('mobile-open');
            return true;
        }
        return false;
    }

    function syncModalHistory() {
        if (isHandlingPopstate) return;

        const wsActive = isWorkspaceActive();
        const targetModalDepth = getOpenModalCount();

        // 1. If modals closed, unwind modal history entries first
        if (targetModalDepth < activeModalDepth) {
            while (activeModalDepth > targetModalDepth) {
                activeModalDepth--;
                pendingProgrammaticPops++;
                setTimeout(() => {
                    if (pendingProgrammaticPops > 0) pendingProgrammaticPops = 0;
                }, 500);
                try {
                    history.back();
                } catch (_) {
                    pendingProgrammaticPops--;
                }
            }
            return;
        }

        // 2. Synchronize workspace history level
        if (wsActive && !hasWorkspaceHistory) {
            if (!history.state || !history.state.isWorkspace) {
                try {
                    history.pushState({ isWorkspace: true }, '');
                } catch (_) {}
            }
            hasWorkspaceHistory = true;
        } else if (!wsActive && hasWorkspaceHistory) {
            hasWorkspaceHistory = false;
            if (history.state && history.state.isWorkspace) {
                pendingProgrammaticPops++;
                setTimeout(() => {
                    if (pendingProgrammaticPops > 0) pendingProgrammaticPops = 0;
                }, 500);
                try {
                    history.back();
                } catch (_) {
                    pendingProgrammaticPops--;
                }
                return;
            }
        }

        // 3. If new modals opened, push modal history entries
        if (targetModalDepth > activeModalDepth) {
            while (activeModalDepth < targetModalDepth) {
                activeModalDepth++;
                try {
                    history.pushState({ isWorkspace: wsActive, workbenchModal: activeModalDepth }, '');
                } catch (_) {}
            }
        }
    }

    window.addEventListener('popstate', () => {
        if (pendingProgrammaticPops > 0) {
            pendingProgrammaticPops--;
            return;
        }
        if (activeModalDepth > 0) {
            activeModalDepth--;
            isHandlingPopstate = true;
            try {
                closeTopmostModal();
            } finally {
                setTimeout(() => {
                    isHandlingPopstate = false;
                    syncModalHistory();
                }, 60);
            }
            return;
        }

        // Back pressed on main screen (no modals open): return to workspace selector view
        if (hasWorkspaceHistory || isWorkspaceActive()) {
            hasWorkspaceHistory = false;
            isHandlingPopstate = true;
            try {
                exitCurrentWorkspace();
            } finally {
                setTimeout(() => {
                    isHandlingPopstate = false;
                    syncModalHistory();
                }, 100);
            }
        }
    });

    const observer = new MutationObserver(() => {
        syncModalHistory();
    });

    const initObserver = () => {
        TRACKED_MODALS.forEach(item => {
            const el = document.getElementById(item.id);
            if (el) {
                observer.observe(el, { attributes: true, attributeFilter: ['style', 'class'] });
            }
        });
        const noFolder = document.getElementById('no-folder-overlay');
        if (noFolder) {
            observer.observe(noFolder, { attributes: true, attributeFilter: ['class', 'style'] });
        }
        if (document.body) {
            observer.observe(document.body, { attributes: true, attributeFilter: ['class'] });
        }
        syncModalHistory();
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initObserver);
    } else {
        initObserver();
    }
})();


// --- ESC blur fallback ---
// ESC must never stop generation. If focus is in any editable element, blur it so
// keyboard-driven navigation (g-c / g-w) works. Installed after the main keydown handler.
document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (document.getElementById('yesno-modal-overlay').style.display === 'flex') return;
    const active = document.activeElement;
    if (!active || active === document.body || active === document.documentElement) return;
    const isEditable = !!(active.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName) || (active.closest && active.closest('.monaco-editor, [contenteditable="true"], [contenteditable=""]')));
    if (isEditable) active.blur();
});
