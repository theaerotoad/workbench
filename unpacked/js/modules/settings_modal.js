/**
 * Settings Modal Controller
 * Orchestrates unified modal navigation, deep linking, and lifecycle events.
 */

let _activeSettingsTab = 'workspace';
let _isInitialized = false;

// Tabs that do not depend on a specific workspace. Everything else is
// disabled on the landing view (no `has-workspace` on body) so a user can
// clean up global data from the landing page without opening a workspace.
const _WORKSPACE_FREE_TABS = ['data'];

function _inWorkspace() {
    return !!(document.body && document.body.classList.contains('has-workspace'));
}

function _syncNavAvailability() {
    document.querySelectorAll('.settings-nav-tab').forEach((btn) => {
        const locked = !_inWorkspace() && !_WORKSPACE_FREE_TABS.includes(btn.dataset.tab);
        btn.disabled = locked;
        btn.classList.toggle('settings-nav-tab--locked', locked);
        btn.setAttribute('aria-disabled', String(locked));
        btn.title = locked ? 'Open a workspace to use these settings' : '';
    });
}
let _settingsFocusRestoreEl = null;
let _settingsTrapHandler = null;
let _aboutBuildRendered = false;

/**
 * Open the Settings Modal focused on a specific category tab.
 * @param {string} [tabId='workspace'] Target tab ID ('workspace', 'appearance', 'models', 'mcp', 'security', 'about')
 * @param {Object} [opts={}] Optional configuration payload (e.g., { focusField: 'apiKey' })
 */
export function openSettingsModal(tabId = 'workspace', opts = {}) {
    ensureSettingsModalInit();

    const overlay = document.getElementById('settings-modal-overlay');
    if (!overlay) return;

    if (overlay.style.display === 'none' || !overlay.style.display) {
        _settingsFocusRestoreEl = document.activeElement;
    }
    switchSettingsTab(tabId, opts);
    overlay.style.display = 'flex';

    document.dispatchEvent(new CustomEvent('workbench:settings-open', {
        detail: { tabId, opts }
    }));

    // Focus management: land on the active pane's first focusable control,
    // falling back to the close button. Tab is trapped inside the modal.
    const pane = overlay.querySelector(`.settings-pane[data-pane="${targetTab(tabId)}"].active`);
    const focusable = pane
        ? pane.querySelector('button, input, select, textarea, [tabindex]:not([tabindex="-1"])')
        : null;
    const target = focusable || overlay.querySelector('#settings-modal-close');
    if (target) target.focus();
    installSettingsFocusTrap();
}

function targetTab(tabId) {
    return ['workspace', 'appearance', 'models', 'subagents', 'mcp', 'viewers', 'skills', 'security', 'data', 'about'].includes(tabId) ? tabId : 'workspace';
}

function installSettingsFocusTrap() {
    const overlay = document.getElementById('settings-modal-overlay');
    if (!overlay || _settingsTrapHandler) return;
    _settingsTrapHandler = (e) => {
        if (e.key !== 'Tab' || overlay.style.display === 'none') return;
        const focusable = Array.from(overlay.querySelectorAll('button, input, select, textarea, [tabindex]:not([tabindex="-1"])'))
            .filter(el => !el.disabled && el.offsetParent !== null);
        if (!focusable.length) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (e.shiftKey && document.activeElement === first) {
            e.preventDefault();
            last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
            e.preventDefault();
            first.focus();
        }
    };
    document.addEventListener('keydown', _settingsTrapHandler);
}

function removeSettingsFocusTrap() {
    if (_settingsTrapHandler) {
        document.removeEventListener('keydown', _settingsTrapHandler);
        _settingsTrapHandler = null;
    }
}

/**
 * Close the Settings Modal.
 */
export function closeSettingsModal() {
    const overlay = document.getElementById('settings-modal-overlay');
    if (!overlay) return;

    overlay.style.display = 'none';
    removeSettingsFocusTrap();
    if (_settingsFocusRestoreEl && document.contains(_settingsFocusRestoreEl)) {
        _settingsFocusRestoreEl.focus();
    }
    _settingsFocusRestoreEl = null;

    document.dispatchEvent(new CustomEvent('workbench:settings-close', {
        detail: { tabId: _activeSettingsTab }
    }));
}

/**
 * Switch the currently visible pane inside the Settings Modal.
 * @param {string} tabId Target tab ID
 * @param {Object} [opts={}] Optional payload passed to tab renderers
 */
export function switchSettingsTab(tabId, opts = {}) {
    ensureSettingsModalInit();

    const validTabs = ['workspace', 'appearance', 'models', 'subagents', 'mcp', 'viewers', 'skills', 'security', 'data', 'about'];
    let targetTab = validTabs.includes(tabId) ? tabId : 'workspace';
    // On the landing view only workspace-free tabs exist; coerce any other
    // request (e.g. a stale deep link) to 'data' rather than showing a pane
    // that depends on a workspace that isn't open.
    if (!_inWorkspace() && !_WORKSPACE_FREE_TABS.includes(targetTab)) targetTab = 'data';
    _activeSettingsTab = targetTab;

    const navTabs = document.querySelectorAll('.settings-nav-tab');
    const panes = document.querySelectorAll('.settings-pane');

    navTabs.forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.tab === targetTab);
    });

    _syncNavAvailability();

    panes.forEach((pane) => {
        pane.classList.toggle('active', pane.dataset.pane === targetTab);
    });

    notifyTabActivated(targetTab, opts);

    document.dispatchEvent(new CustomEvent('workbench:settings-tab-switch', {
        detail: { tabId: targetTab, opts }
    }));
}

/**
 * Returns the currently active tab ID.
 * @returns {string}
 */
export function getActiveSettingsTab() {
    return _activeSettingsTab;
}

/**
 * Trigger tab-specific refresh routines as each tab is rendered or activated.
 */
function notifyTabActivated(tabId, opts = {}) {
    if (tabId === 'models') {
        if (typeof window.renderModelsModal === 'function') {
            window.renderModelsModal(opts.focusField);
        }
    } else if (tabId === 'mcp') {
        const subTab = (opts && opts.subTab) || (typeof newToolActivePane !== 'undefined' && newToolActivePane ? newToolActivePane : 'browse');
        if (subTab === 'configure' && opts && opts.tool) {
            window._toolDetailName = opts.tool;
            if (typeof window.setNewToolPane === 'function') {
                window.setNewToolPane('configure');
            }
            if (typeof window.renderToolDetail === 'function') {
                window.renderToolDetail(opts.tool);
            }
            return;
        }
        if (typeof window.setNewToolPane === 'function') {
            window.setNewToolPane(subTab);
        }
        const locInput = document.getElementById('newtool-browse-location');
        if (locInput && !locInput.value) {
            const savedLoc = localStorage.getItem('tools_browse_location');
            locInput.value = savedLoc !== null ? savedLoc : (typeof DEFAULT_TOOLS_SOURCE !== 'undefined' ? DEFAULT_TOOLS_SOURCE : '/api/jsutils');
        }
        if (subTab === 'browse') {
            if (typeof window.loadGithubToolsList === 'function' && (typeof newToolBrowseFiles === 'undefined' || !newToolBrowseFiles)) {
                window.loadGithubToolsList();
            } else if (typeof window.renderGithubToolsList === 'function') {
                window.renderGithubToolsList();
            }
        }
        // Hydrate the Connect MCP sub-pane: last used SSE URL + servers advertised by
        // server.py (the container stays hidden when there is no server / no MCP config).
        const mcpUrlInput = document.getElementById('mcp-server-url');
        if (mcpUrlInput && !mcpUrlInput.value) {
            mcpUrlInput.value = localStorage.getItem('mcp_last_url') || '';
        }
        if (typeof window.renderMcpServersList === 'function') {
            window.renderMcpServersList();
        }
    } else if (tabId === 'viewers') {
        const subTab = (opts && opts.subTab) || (typeof window.getActiveViewerSettingsPane === 'function' ? window.getActiveViewerSettingsPane() : 'installed');
        if (typeof window.setViewerSettingsPane === 'function') {
            window.setViewerSettingsPane(subTab);
        }
        if (typeof window.renderViewersList === 'function') {
            window.renderViewersList();
        }
    } else if (tabId === 'skills') {
        const subTab = (opts && opts.subTab) || (typeof window.getActiveSkillsPane === 'function' ? window.getActiveSkillsPane() : 'remote');
        if (typeof window.setSkillsPane === 'function') {
            window.setSkillsPane(subTab);
        }
        const locInput = document.getElementById('skills-browse-location');
        if (locInput && !locInput.value) {
            const savedLoc = localStorage.getItem('skills_browse_location');
            locInput.value = savedLoc !== null ? savedLoc : (typeof window.DEFAULT_SKILLS_SOURCE !== 'undefined' ? window.DEFAULT_SKILLS_SOURCE : '/api/skills');
        }
        if (typeof window.renderSkillsList === 'function') {
            window.renderSkillsList();
        }
        if (typeof window.loadSkillsCatalog === 'function') {
            window.loadSkillsCatalog();
        }
    } else if (tabId === 'security') {
        if (typeof window.renderToolsList === 'function') {
            window.renderToolsList();
        }
        if (typeof window.updateAgentFilesSwitch === 'function') {
            window.updateAgentFilesSwitch();
        }
    } else if (tabId === 'appearance') {
        if (typeof window.renderAccentSwatches === 'function') {
            window.renderAccentSwatches();
        }
        if (typeof updateBackgroundSettingsUI === 'function') {
            updateBackgroundSettingsUI();
        }
    } else if (tabId === 'workspace') {
        if (typeof window.applyConfigToUI === 'function') {
            window.applyConfigToUI();
        }
        if (typeof window.refreshResetCounts === 'function') {
            window.refreshResetCounts();
        }
    } else if (tabId === 'subagents') {
        if (typeof window.applyConfigToUI === 'function') {
            window.applyConfigToUI();
        }
        // The matrix depends on the resolved subagent model's vision flag, which can
        // change between visits, so re-render rather than trusting the last pass.
        if (typeof window.renderSubagentToolMatrix === 'function') {
            window.renderSubagentToolMatrix();
        }
        if (typeof window.initSubagentCriticSettings === 'function') {
            window.initSubagentCriticSettings();
        }
    } else if (tabId === 'data') {
        // Refresh the "Other workspaces' local caches" annotation each visit,
        // since other workspaces may have cached (or been evicted) since last time.
        if (typeof window.annotateWorkspaceCacheOption === 'function') {
            window.annotateWorkspaceCacheOption();
        }
    } else if (tabId === 'about') {
        renderAboutBuildInfo();
    }
}

/**
 * Fill the About pane's rev/date line. Prefers the #build-stamp JSON
 * baked into single-file builds (no network); falls back to the
 * /api/server/info probe for unpacked serving. Never throws, never
 * shows the raw "unknown" sentinel — date-only when rev is unknown.
 */
async function renderAboutBuildInfo() {
    if (_aboutBuildRendered) return;
    try {
        let stamp = null;
        const baked = document.getElementById('build-stamp');
        if (baked && baked.textContent) {
            try { stamp = JSON.parse(baked.textContent); } catch (e) { stamp = null; }
        }
        if (!stamp || typeof stamp !== 'object' || typeof stamp.date !== 'string') {
            if (typeof window.getServerInfo === 'function') {
                const info = await window.getServerInfo();
                stamp = (info && info.build && typeof info.build === 'object') ? info.build : null;
            }
        }
        if (!stamp) return;
        const el = document.getElementById('about-build');
        if (!el) return;
        const hasRev = typeof stamp.rev === 'string' && stamp.rev && stamp.rev !== 'unknown';
        el.textContent = hasRev
            ? `Revision ${stamp.rev} · ${stamp.date}`
            : `Build date ${stamp.date}`;
        _aboutBuildRendered = true;
    } catch (e) { /* fail soft: leave the placeholder */ }
}

/**
 * Wire event listeners and keyboard shortcuts for modal management.
 */
export function initSettingsModal() {
    if (_isInitialized) return;

    const overlay = document.getElementById('settings-modal-overlay');
    const closeBtn = document.getElementById('settings-modal-close');
    const navEl = document.getElementById('settings-modal-nav');

    if (!overlay) return;

    // Close on backdrop click (outside modal window)
    overlay.addEventListener('click', (e) => {
        if (e.target === overlay) {
            closeSettingsModal();
        }
    });

    // Close button
    if (closeBtn) {
        closeBtn.addEventListener('click', () => {
            closeSettingsModal();
        });
    }

    // Tab buttons
    if (navEl) {
        navEl.addEventListener('click', (e) => {
            const tabBtn = e.target.closest('.settings-nav-tab');
            if (tabBtn && tabBtn.dataset.tab && !tabBtn.disabled) {
                switchSettingsTab(tabBtn.dataset.tab);
            }
        });
    }

    // Delegated subtab switching inside Tools & MCP pane
    const mcpPane = document.getElementById('settings-pane-mcp');
    if (mcpPane) {
        mcpPane.addEventListener('click', (e) => {
            const subTabBtn = e.target.closest('.s-subtab, .newtool-source-tab');
            if (subTabBtn && subTabBtn.dataset.pane) {
                if (typeof window.setNewToolPane === 'function') {
                    window.setNewToolPane(subTabBtn.dataset.pane);
                }
            }
        });
    }

    // Delegated subtab switching inside File Viewers pane
    const viewersPane = document.getElementById('settings-pane-viewers');
    if (viewersPane) {
        viewersPane.addEventListener('click', (e) => {
            const subTabBtn = e.target.closest('.s-subtab, .viewer-source-tab');
            if (subTabBtn && subTabBtn.dataset.pane) {
                if (typeof window.setViewerSettingsPane === 'function') {
                    window.setViewerSettingsPane(subTabBtn.dataset.pane);
                }
            }
        });
    }

    // Sidebar settings button opens the unified Settings modal
    const tabNavSettings = document.getElementById('tab-nav-settings');
    if (tabNavSettings) {
        tabNavSettings.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            openSettingsModal('workspace');
        });
    }

    // Sidebar security/permissions button opens the unified Settings modal on security tab
    const btnSettingsToggle = document.getElementById('btn-settings-toggle');
    if (btnSettingsToggle) {
        btnSettingsToggle.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            openSettingsModal('security');
        });
    }

    // Sidebar about button opens the unified Settings modal on about tab
    const btnAboutToggle = document.getElementById('btn-about-toggle');
    if (btnAboutToggle) {
        btnAboutToggle.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            openSettingsModal('about');
        });
    }

    // Appearance tab: Background Image Controls
    const bgUploadBtn = document.getElementById('settings-bg-upload-btn');
    const bgFileInput = document.getElementById('settings-bg-file-input');
    const bgClearBtn = document.getElementById('settings-bg-clear-btn');
    const bgBlurInput = document.getElementById('settings-bg-blur');
    const bgBrightnessInput = document.getElementById('settings-bg-brightness');

    if (bgUploadBtn && bgFileInput) {
        bgUploadBtn.addEventListener('click', () => bgFileInput.click());
        bgFileInput.addEventListener('change', async (e) => {
            const file = e.target.files && e.target.files[0];
            if (!file) return;
            const extMatch = file.name.match(/\.(png|jpg|jpeg|gif|webp|svg|bmp)$/i);
            const ext = extMatch ? extMatch[1].toLowerCase() : 'png';
            const destPath = `.agent/background.${ext}`;

            try {
                const oldPath = AppConfig.get('bg-image-path', '');
                if (oldPath && oldPath !== destPath && oldPath.startsWith('.agent/background.')) {
                    try {
                        if (window.rootHandle) await window.rawDelete(oldPath);
                        delete window.registry?.files?.[oldPath];
                        delete window.registry?.meta?.[oldPath];
                    } catch (e) {}
                }

                if (typeof window.writeAgentFileToDisk === 'function') {
                    await window.fs?.ensureParentDirs(destPath, { track: false });
                    if (window.rootHandle) {
                        await window.rawWrite(destPath, file);
                    }
                }
                if (window.registry) {
                    const dataUrl = await new Promise((res, rej) => {
                        const reader = new FileReader();
                        reader.onload = () => res(reader.result);
                        reader.onerror = rej;
                        reader.readAsDataURL(file);
                    });
                    window.registry.files[destPath] = dataUrl;
                    window.registry.meta[destPath] = {
                        kind: 'file',
                        size: file.size,
                        isBinary: true,
                        virtual: !window.rootHandle
                    };
                }

                AppConfig.set('bg-image-path', destPath);
                AppConfig.set('bg-image-enabled', 'true');
                if (typeof window.applyBackgroundImage === 'function') {
                    await window.applyBackgroundImage();
                }
                updateBackgroundSettingsUI();
                if (typeof window.showToast === 'function') {
                    window.showToast('Background image set', 'success');
                }
            } catch (err) {
                console.error(err);
                if (typeof window.showToast === 'function') {
                    window.showToast('Failed to save background image: ' + err.message, 'error');
                }
            } finally {
                bgFileInput.value = '';
            }
        });
    }

    if (bgClearBtn) {
        bgClearBtn.addEventListener('click', async () => {
            const oldPath = AppConfig.get('bg-image-path', '');
            AppConfig.set('bg-image-enabled', 'false');
            AppConfig.set('bg-image-path', '');

            if (oldPath && oldPath.startsWith('.agent/background.')) {
                try {
                    if (window.rootHandle) {
                        await window.rawDelete(oldPath);
                    }
                    delete window.registry?.files?.[oldPath];
                    delete window.registry?.meta?.[oldPath];
                } catch (e) {}
            }

            if (typeof window.applyBackgroundImage === 'function') {
                await window.applyBackgroundImage();
            }
            updateBackgroundSettingsUI();
            if (typeof window.showToast === 'function') {
                window.showToast('Background cleared', 'info');
            }
        });
    }

    if (bgBlurInput) {
     bgBlurInput.addEventListener('input', (e) => {
      const val = e.target.value;
      const label = document.getElementById('settings-bg-blur-label');
      if (label) label.textContent = `${val}px`;
      AppConfig.set('bg-image-blur', String(val));
      const layer = document.getElementById('bg-image-layer');
      if (layer) layer.style.setProperty('--bg-blur', `${val}px`);
     });
    }

    if (bgBrightnessInput) {
     bgBrightnessInput.addEventListener('input', (e) => {
      const val = e.target.value;
      const label = document.getElementById('settings-bg-brightness-label');
      if (label) label.textContent = `${val}%`;
      AppConfig.set('bg-image-brightness', String(val));
      const layer = document.getElementById('bg-image-layer');
      if (layer) layer.style.setProperty('--bg-brightness', `${val}%`);
     });
    }

    // Workspace tab: Danger Zone — bulk resets of shipped defaults.
    // Counts are refreshed whenever the workspace tab is shown (see
    // notifyTabActivated) and after each reset, so a stale count never
    // confirms a reset that would be a no-op.
    const refreshResetCounts = () => {
        const promptsCount = document.getElementById('settings-reset-prompts-count');
        const toolsCount = document.getElementById('settings-reset-tools-count');
        if (promptsCount && typeof window.countModifiedPrompts === 'function') {
            const n = window.countModifiedPrompts();
            promptsCount.textContent = n === 0 ? 'All prompts match the shipped defaults.' : `${n} prompt${n === 1 ? '' : 's'} differ${n === 1 ? 's' : ''} from the shipped defaults.`;
        }
        if (toolsCount && typeof window.countModifiedBuiltinTools === 'function') {
            const n = window.countModifiedBuiltinTools();
            toolsCount.textContent = n === 0 ? 'All built-in tools match the shipped source.' : `${n} built-in tool${n === 1 ? '' : 's'} differ${n === 1 ? 's' : ''} from the shipped source.`;
        }
    };
    const btnResetPrompts = document.getElementById('settings-reset-prompts');
    const btnResetTools = document.getElementById('settings-reset-tools');
    if (btnResetPrompts) {
        btnResetPrompts.addEventListener('click', async () => {
            if (typeof window.resetAllPromptsToDefault !== 'function') return;
            const n = typeof window.countModifiedPrompts === 'function' ? window.countModifiedPrompts() : 0;
            if (n === 0) {
                if (typeof window.showToast === 'function') window.showToast('Prompts already match the shipped defaults.', 'info');
                return;
            }
            const ok = typeof window.confirmDialog === 'function'
                ? await window.confirmDialog(
                    `Reset all mode prompts to the shipped defaults?\n\n${n} prompt${n === 1 ? '' : 's'} will be replaced (system, plan, ask, code, title). Custom modes are not affected.`,
                    { confirmLabel: 'Reset', danger: true }
                )
                : window.confirm(`Reset all mode prompts to the shipped defaults? ${n} will be replaced.`);
            if (!ok) return;
            const changed = window.resetAllPromptsToDefault();
            refreshResetCounts();
            if (typeof window.showToast === 'function') {
                window.showToast(changed === 0 ? 'Prompts already match the shipped defaults.' : `Reset ${changed} prompt${changed === 1 ? '' : 's'} to defaults.`, changed === 0 ? 'info' : 'success');
            }
        });
    }
    if (btnResetTools) {
        btnResetTools.addEventListener('click', async () => {
            if (typeof window.resetAllBuiltinToolsToDefault !== 'function') return;
            const n = typeof window.countModifiedBuiltinTools === 'function' ? window.countModifiedBuiltinTools() : 0;
            if (n === 0) {
                if (typeof window.showToast === 'function') window.showToast('Built-in tools already match the shipped source.', 'info');
                return;
            }
            const ok = typeof window.confirmDialog === 'function'
                ? await window.confirmDialog(
                    `Reset all built-in tools to the shipped source?\n\n${n} built-in tool${n === 1 ? '' : 's'} will be replaced, including any deleted built-ins. Custom tools are not affected.`,
                    { confirmLabel: 'Reset', danger: true }
                )
                : window.confirm(`Reset all built-in tools to the shipped source? ${n} will be replaced.`);
            if (!ok) return;
            const reset = window.resetAllBuiltinToolsToDefault();
            refreshResetCounts();
            if (typeof window.showToast === 'function') {
                window.showToast(reset === 0 ? 'Built-in tools already match the shipped source.' : `Reset ${reset} built-in tool${reset === 1 ? '' : 's'} to defaults.`, reset === 0 ? 'info' : 'success');
            }
        });
    }
    window.refreshResetCounts = refreshResetCounts;

    // Data tab: Backup & Restore Controls
    const btnDownloadBackup = document.getElementById('btn-download-backup');
    const btnRestoreBackup = document.getElementById('btn-restore-backup');
    const restoreFileInput = document.getElementById('settings-restore-file-input');
    const includeSecretsCb = document.getElementById('settings-backup-include-secrets');

    if (btnDownloadBackup) {
        btnDownloadBackup.addEventListener('click', async () => {
            if (typeof window.downloadBackup !== 'function') return;
            // The kit switch carries state in aria-checked, not .checked.
            const includeSecrets = !!(includeSecretsCb && (includeSecretsCb.getAttribute('aria-checked') === 'true' || includeSecretsCb.classList.contains('s-switch--on')));
            btnDownloadBackup.disabled = true;
            try {
                const filename = await window.downloadBackup({ includeSecrets });
                if (typeof window.showToast === 'function') {
                    window.showToast(`Backup downloaded: ${filename}`, 'success');
                }
            } catch (err) {
                console.error('[backup] export failed:', err);
                if (typeof window.showToast === 'function') {
                    window.showToast('Backup export failed: ' + (err.message || err), 'error');
                }
            } finally {
                btnDownloadBackup.disabled = false;
            }
        });
    }

    if (btnRestoreBackup && restoreFileInput) {
        btnRestoreBackup.addEventListener('click', () => restoreFileInput.click());
        restoreFileInput.addEventListener('change', async (e) => {
            const file = e.target.files && e.target.files[0];
            if (!file) return;
            try {
                const text = await file.text();
                let parsed;
                try {
                    parsed = JSON.parse(text);
                } catch (parseErr) {
                    throw new Error('File is not valid JSON.');
                }
                if (!parsed || typeof parsed !== 'object' || parsed.format !== 'workbench-backup' || parsed.version !== 1 || !parsed.stores) {
                    throw new Error('Not a valid Workbench v1 backup file.');
                }

                const s = parsed.stores;
                const summary = [
                    `${s.catalog ? s.catalog.length : 0} workspace(s)`,
                    `${s.sessions ? Object.keys(s.sessions).length : 0} session record(s)`,
                    `${s.baselines ? Object.keys(s.baselines).length : 0} checkpoint(s)`,
                    `${s.vws ? Object.keys(s.vws).length : 0} virtual workspace(s)`,
                    `${s.settings ? Object.keys(s.settings).length : 0} setting(s)`
                ].join(', ');
                const stamp = parsed.createdAt ? new Date(parsed.createdAt).toLocaleString() : 'unknown date';

                const ok = typeof window.confirmDialog === 'function'
                    ? await window.confirmDialog(
                        `Restore backup from ${stamp}?\n\nContents: ${summary}.\n\nExisting local data with matching keys will be overwritten and the page will reload.`,
                        { confirmLabel: 'Restore', danger: true }
                    )
                    : window.confirm(`Restore backup from ${stamp}? Existing local data will be overwritten and the page will reload.`);
                if (!ok) return;

                btnRestoreBackup.disabled = true;
                await window.importBackupData(parsed);
                if (typeof window.showToast === 'function') {
                    window.showToast('Backup restored. Reloading…', 'success');
                }
                setTimeout(() => location.reload(), 600);
            } catch (err) {
                console.error('[backup] restore failed:', err);
                if (typeof window.showToast === 'function') {
                    window.showToast('Backup restore failed: ' + (err.message || err), 'error');
                }
            } finally {
                restoreFileInput.value = '';
                btnRestoreBackup.disabled = false;
            }
        });
    }

    // Data tab: "include secrets" kit switch (was a native checkbox).
    if (includeSecretsCb && includeSecretsCb.classList.contains('s-switch')) {
        includeSecretsCb.addEventListener('click', () => {
            const isOn = includeSecretsCb.getAttribute('aria-checked') !== 'true';
            includeSecretsCb.setAttribute('aria-checked', String(isOn));
            includeSecretsCb.classList.toggle('s-switch--on', isOn);
        });
    }

    // Data tab: Danger Zone — inline Clear Data checklist (replaces the old modal).
    const cdCheckboxes = {
        checkpoints: document.getElementById('cleardata-opt-checkpoints'),
        sessions: document.getElementById('cleardata-opt-sessions'),
        models: document.getElementById('cleardata-opt-models'),
        customTools: document.getElementById('cleardata-opt-custom-tools'),
        settings: document.getElementById('cleardata-opt-settings'),
        wsCaches: document.getElementById('cleardata-opt-ws-caches')
    };
    const cdLabels = {
        checkpoints: 'Checkpoints',
        sessions: 'Sessions',
        models: 'Model Settings',
        customTools: 'Custom Tools',
        settings: 'Settings',
        wsCaches: "Other workspaces' local caches"
    };
    const cdSelectAll = document.getElementById('cleardata-select-all');
    if (cdSelectAll) cdSelectAll.addEventListener('click', () => {
        Object.values(cdCheckboxes).forEach(cb => { if (cb && !cb.disabled) cb.checked = true; });
    });
    const cdSelectNone = document.getElementById('cleardata-select-none');
    if (cdSelectNone) cdSelectNone.addEventListener('click', () => {
        Object.values(cdCheckboxes).forEach(cb => { if (cb) cb.checked = false; });
    });
    const cdConfirm = document.getElementById('cleardata-confirm');
    if (cdConfirm) cdConfirm.addEventListener('click', async () => {
        const opts = {
            checkpoints: !!(cdCheckboxes.checkpoints && cdCheckboxes.checkpoints.checked),
            sessions: !!(cdCheckboxes.sessions && cdCheckboxes.sessions.checked),
            models: !!(cdCheckboxes.models && cdCheckboxes.models.checked),
            customTools: !!(cdCheckboxes.customTools && cdCheckboxes.customTools.checked),
            settings: !!(cdCheckboxes.settings && cdCheckboxes.settings.checked),
            wsCaches: !!(cdCheckboxes.wsCaches && cdCheckboxes.wsCaches.checked)
        };
        const selected = Object.keys(opts).filter(k => opts[k]);
        if (!selected.length) return;
        // Gate deletion behind a confirmation naming exactly what will be cleared.
        const message = `Clear ${selected.length === 1 ? 'the following' : 'these'}?\n\n`
            + selected.map(k => `• ${cdLabels[k]}`).join('\n')
            + '\n\nThis cannot be undone. The page will reload afterwards.';
        const ok = typeof window.confirmDialog === 'function'
            ? await window.confirmDialog(message, { confirmLabel: 'Clear Selected', danger: true })
            : window.confirm(`Clear ${selected.map(k => cdLabels[k]).join(', ')}? This cannot be undone.`);
        if (!ok) return;
        cdConfirm.disabled = true;
        try {
            await window.clearSelectedData(opts);
            if (typeof window.showToast === 'function') {
                window.showToast('Selected data cleared. Reloading…', 'success');
            }
            setTimeout(() => location.reload(), 900);
        } catch (err) {
            console.error('[clear-data] failed:', err);
            if (typeof window.showToast === 'function') {
                window.showToast('Clearing data failed: ' + (err.message || err), 'error');
            }
            cdConfirm.disabled = false;
        }
    });

    // Shield agent switch inside Security tab (kit .s-segmented)
    const agentSwitch = document.getElementById('shield-agent-switch');
    if (agentSwitch) {
        agentSwitch.addEventListener('click', (e) => {
            const btn = e.target.closest('[data-agent-val]');
            if (!btn) return;
            const hide = btn.dataset.agentVal === 'hide';
            agentSwitch.querySelectorAll('.s-segment').forEach(s => {
                const active = s.dataset.agentVal === btn.dataset.agentVal;
                s.classList.toggle('s-segment--active', active);
            });
            if (typeof AppConfig !== 'undefined' && AppConfig.set) {
                AppConfig.set('hide-agent-files', hide ? 'true' : 'false');
            }
            if (typeof window.updateAgentFilesSwitch === 'function') {
                window.updateAgentFilesSwitch();
            }
            if (typeof window.syncWorkspace === 'function') {
                window.syncWorkspace(false);
            } else if (typeof window.renderExplorerTree === 'function') {
                window.renderExplorerTree();
            }
        });
    }

    // Direct deep-link button bindings for Models
    const modelConfigBtn = document.getElementById('model-select-config-btn');
    if (modelConfigBtn) {
        modelConfigBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (typeof window.closeModelSelect === 'function') {
                window.closeModelSelect();
            }
            openSettingsModal('models');
        });
    }

    const toolModelConfigBtn = document.getElementById('tool-model-config-btn');
    if (toolModelConfigBtn) {
        toolModelConfigBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (typeof window.closeToolModelPicker === 'function') {
                window.closeToolModelPicker();
            }
            openSettingsModal('models');
        });
    }

    // Delegated click for welcome screen models button
    document.addEventListener('click', (e) => {
        const modelsEditBtn = e.target.closest('.btn-models-edit');
        if (modelsEditBtn) {
            e.preventDefault();
            e.stopPropagation();
            openSettingsModal('models');
        }
    });

    // Global keyboard shortcuts (Escape and Cmd+, / Ctrl+,)
    window.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && overlay.style.display !== 'none') {
            // Only intercept Escape if settings modal is actually open
            e.preventDefault();
            closeSettingsModal();
            return;
        }

        // Cmd+, or Ctrl+, opens Settings
        if ((e.metaKey || e.ctrlKey) && e.key === ',') {
            e.preventDefault();
            if (overlay.style.display !== 'none') {
                closeSettingsModal();
            } else {
                openSettingsModal(_activeSettingsTab || 'workspace');
            }
        }
    });

    _isInitialized = true;
}

function updateBackgroundSettingsUI() {
 const enabled = AppConfig.get('bg-image-enabled', 'false') === 'true';
 const bgPath = AppConfig.get('bg-image-path', '');
 const blurVal = AppConfig.get('bg-image-blur', '10');
 const brightnessVal = AppConfig.get('bg-image-brightness', '100');

 const thumb = document.getElementById('settings-bg-thumb');
 const clearBtn = document.getElementById('settings-bg-clear-btn');
 const blurInput = document.getElementById('settings-bg-blur');
 const blurLabel = document.getElementById('settings-bg-blur-label');
 const brightnessInput = document.getElementById('settings-bg-brightness');
 const brightnessLabel = document.getElementById('settings-bg-brightness-label');

 if (blurInput) blurInput.value = blurVal;
 if (blurLabel) blurLabel.textContent = `${blurVal}px`;
 if (brightnessInput) brightnessInput.value = brightnessVal;
 if (brightnessLabel) brightnessLabel.textContent = `${brightnessVal}%`;

    if (enabled && bgPath) {
        if (clearBtn) clearBtn.hidden = false;
        if (thumb) {
            thumb.innerHTML = '';
            (async () => {
                let src = null;
                if (typeof window.readImageBlobUrl === 'function') {
                    src = await window.readImageBlobUrl(bgPath);
                } else if (typeof window.readImageDataUrl === 'function') {
                    src = await window.readImageDataUrl(bgPath);
                }
                if (src) {
                    thumb.style.backgroundImage = `url("${src}")`;
                } else {
                    thumb.style.backgroundImage = 'none';
                    thumb.innerHTML = '<span class="icon">image</span>';
                }
            })();
        }
    } else {
        if (clearBtn) clearBtn.hidden = true;
        if (thumb) {
            thumb.style.backgroundImage = 'none';
            thumb.innerHTML = '<span class="icon">image</span>';
        }
    }
}

function ensureSettingsModalInit() {
    if (!_isInitialized) {
        initSettingsModal();
    }
}

// Auto-initialize when DOM is ready
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initSettingsModal);
} else {
    initSettingsModal();
}

// Expose on window for global routing and backward compatibility
window.openSettingsModal = openSettingsModal;
window.closeSettingsModal = closeSettingsModal;
window.openAboutModal = () => openSettingsModal('about');
window.switchSettingsTab = switchSettingsTab;
window.getActiveSettingsTab = getActiveSettingsTab;
window.updateBackgroundSettingsUI = updateBackgroundSettingsUI;