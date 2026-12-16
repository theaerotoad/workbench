/**
 * Settings Modal Controller
 * Orchestrates unified modal navigation, deep linking, and lifecycle events.
 */

let _activeSettingsTab = 'workspace';
let _isInitialized = false;

/**
 * Open the Settings Modal focused on a specific category tab.
 * @param {string} [tabId='workspace'] Target tab ID ('workspace', 'appearance', 'models', 'mcp', 'security', 'about')
 * @param {Object} [opts={}] Optional configuration payload (e.g., { focusField: 'apiKey' })
 */
export function openSettingsModal(tabId = 'workspace', opts = {}) {
    ensureSettingsModalInit();

    const overlay = document.getElementById('settings-modal-overlay');
    if (!overlay) return;

    switchSettingsTab(tabId, opts);
    overlay.style.display = 'flex';

    document.dispatchEvent(new CustomEvent('workbench:settings-open', {
        detail: { tabId, opts }
    }));
}

/**
 * Close the Settings Modal.
 */
export function closeSettingsModal() {
    const overlay = document.getElementById('settings-modal-overlay');
    if (!overlay) return;

    overlay.style.display = 'none';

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
    const targetTab = validTabs.includes(tabId) ? tabId : 'workspace';
    _activeSettingsTab = targetTab;

    const navTabs = document.querySelectorAll('.settings-nav-tab');
    const panes = document.querySelectorAll('.settings-pane');

    navTabs.forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.tab === targetTab);
    });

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
    } else if (tabId === 'subagents') {
        if (typeof window.applyConfigToUI === 'function') {
            window.applyConfigToUI();
        }
        // The matrix depends on the resolved subagent model's vision flag, which can
        // change between visits, so re-render rather than trusting the last pass.
        if (typeof window.renderSubagentToolMatrix === 'function') {
            window.renderSubagentToolMatrix();
        }
    }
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
            if (tabBtn && tabBtn.dataset.tab) {
                switchSettingsTab(tabBtn.dataset.tab);
            }
        });
    }

    // Delegated subtab switching inside Tools & MCP pane
    const mcpPane = document.getElementById('settings-pane-mcp');
    if (mcpPane) {
        mcpPane.addEventListener('click', (e) => {
            const subTabBtn = e.target.closest('.newtool-source-tab');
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
            const subTabBtn = e.target.closest('.viewer-source-tab');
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

    // Data tab: Backup & Restore Controls
    const btnDownloadBackup = document.getElementById('btn-download-backup');
    const btnRestoreBackup = document.getElementById('btn-restore-backup');
    const restoreFileInput = document.getElementById('settings-restore-file-input');
    const includeSecretsCb = document.getElementById('settings-backup-include-secrets');

    if (btnDownloadBackup) {
        btnDownloadBackup.addEventListener('click', async () => {
            if (typeof window.downloadBackup !== 'function') return;
            const includeSecrets = !!(includeSecretsCb && includeSecretsCb.checked);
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

    // Shield agent switch inside Security tab
    const agentSwitch = document.getElementById('shield-agent-switch');
    if (agentSwitch) {
        agentSwitch.addEventListener('click', (e) => {
            const btn = e.target.closest('[data-agent-val]');
            if (!btn) return;
            const hide = btn.dataset.agentVal === 'hide';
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
        if (clearBtn) clearBtn.style.display = 'inline-flex';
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
                    thumb.innerHTML = '<span class="icon" style="font-size:24px;">image</span>';
                }
            })();
        }
    } else {
        if (clearBtn) clearBtn.style.display = 'none';
        if (thumb) {
            thumb.style.backgroundImage = 'none';
            thumb.innerHTML = '<span class="icon" style="font-size:24px;">image</span>';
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