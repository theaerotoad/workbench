// --- renderOfficeSettingsStatus.js ---
// Office Documents settings status line (Settings > Workspace > Office Documents).
function renderOfficeSettingsStatus() {
    const el = document.getElementById('settings-office-status');
    if (!el) return;
    const oh = window.officeHost;
    if (!oh || typeof oh.getStatus !== 'function') {
        el.textContent = 'Office support module not loaded';
        return;
    }
    const s = oh.getStatus();
    let text;
    if (!s.manifestLoaded) text = 'Checking server…';
    else if (s.available) text = `Server conversion: LibreOffice ${s.version || '(version unknown)'}`;
    else text = `LibreOffice not found on server: ${s.message || 'set --soffice-path'}`;
    if (s.available && s.converting > 0) text += ` · ${s.message}`;
    if (!s.enabled) text += ' · viewing disabled';
    el.textContent = text;
}

// --- applyConfigToUI.js ---
function applyConfigToUI() {
    const themeSelect = document.getElementById('settings-ui-theme');
    if (themeSelect) {
        themeSelect.value = AppConfig.get('ui-theme', 'dark');
        if (!themeSelect._hasConfigListener) {
            themeSelect._hasConfigListener = true;
            themeSelect.addEventListener('change', () => {
                AppConfig.set('ui-theme', themeSelect.value);
                if (window.applyTheme) window.applyTheme();
            });
        }
    }

    const thinkingInput = document.getElementById('settings-thinking-timeout');
    if (thinkingInput) {
        thinkingInput.value = AppConfig.get('thinking-timeout', '-1');
        if (!thinkingInput._hasConfigListener) {
            thinkingInput._hasConfigListener = true;
            thinkingInput.addEventListener('change', () => {
                AppConfig.set('thinking-timeout', thinkingInput.value);
            });
        }
    }

    const toolTimeoutInput = document.getElementById('settings-tool-timeout');
    if (toolTimeoutInput) {
        toolTimeoutInput.value = AppConfig.get('tool-timeout', '120');
        if (!toolTimeoutInput._hasConfigListener) {
            toolTimeoutInput._hasConfigListener = true;
            toolTimeoutInput.addEventListener('change', () => {
                AppConfig.set('tool-timeout', toolTimeoutInput.value);
            });
        }
    }

    setDuoSwitch(document.getElementById('settings-keep-skipped-thinking'), AppConfig.get('keep-skipped-thinking') === "true");
    setDuoSwitch(document.getElementById('settings-glow-enabled'), AppConfig.get('glow-enabled', 'true') !== 'false');
    setDuoSwitch(document.getElementById('settings-editor-word-wrap'), AppConfig.get('editor-word-wrap') === 'true');
    setDuoSwitch(document.getElementById('settings-show-code-preview'), AppConfig.get('show-code-preview', 'true') !== 'false');
    setDuoSwitch(document.getElementById('settings-msg-timestamps-always'), AppConfig.get('msg-timestamps-always', 'false') === 'true');
    setDuoSwitch(document.getElementById('settings-split-view'), AppConfig.get('split-view-enabled') === 'true');
    setDuoSwitch(document.getElementById('settings-office-viewer-enabled'), AppConfig.get('office-viewer-enabled', 'false') === 'true');
    renderOfficeSettingsStatus();
    if (window.officeHost?.refreshStatus) window.officeHost.refreshStatus();

    const ce = document.getElementById('settings-compress-enabled');
    const ct = document.getElementById('settings-compress-threshold');
    const cp = document.getElementById('settings-compress-preserve');
    setDuoSwitch(ce, AppConfig.get('compress-enabled', 'true') !== 'false');
    setDuoSwitch(document.getElementById('settings-webdav-sync-agent'), AppConfig.get('webdav-sync-agent') === 'true');
    setDuoSwitch(document.getElementById('settings-steer-queue-enabled'), AppConfig.get('steer-queue-enabled', 'false') === 'true');
    const speechEnabled = AppConfig.get('speech-to-text-enabled', 'false') === 'true';
    setDuoSwitch(document.getElementById('settings-speech-to-text-enabled'), speechEnabled);
    const speechSwitch = document.getElementById('settings-speech-to-text-enabled');
    if (speechSwitch && !speechSwitch._hasConfigListener) {
        speechSwitch._hasConfigListener = true;
        speechSwitch.addEventListener('click', () => {
            const enabled = speechSwitch.getAttribute('aria-checked') !== 'true';
            AppConfig.set('speech-to-text-enabled', String(enabled));
            setDuoSwitch(speechSwitch, enabled);
            window.handleSpeechFeatureToggle?.(enabled);
        });
    }
    window.handleSpeechFeatureToggle?.(speechEnabled);
    const speechDetectionInputs = [
        ['settings-speech-positive-threshold', 'speech-positive-threshold'],
        ['settings-speech-negative-threshold', 'speech-negative-threshold'],
        ['settings-speech-redemption-ms', 'speech-redemption-ms']
    ];
    const showSpeechDetectionError = message => {
        const error = document.getElementById('settings-speech-detection-error');
        if (!error) return;
        error.textContent = message;
        error.hidden = !message;
    };
    const readSpeechThreshold = id => {
        const raw = document.getElementById(id)?.value.trim() || '';
        if (raw === '') return null;
        const value = Number(raw);
        return Number.isFinite(value) && value >= 0 && value <= 1 ? value : undefined;
    };
    const validateSpeechDetectionInputs = () => {
        const positive = readSpeechThreshold('settings-speech-positive-threshold');
        const negative = readSpeechThreshold('settings-speech-negative-threshold');
        let message = '';
        if (positive === undefined || negative === undefined) {
            message = 'Speech thresholds must be numbers from 0 to 1.';
        } else if ((positive ?? 0.5) <= (negative ?? 0.35)) {
            message = 'Speech end threshold must be lower than the speech start threshold.';
        }
        showSpeechDetectionError(message);
        return !message;
    };
    speechDetectionInputs.forEach(([id, configKey]) => {
        const input = document.getElementById(id);
        if (!input) return;
        input.value = AppConfig.get(configKey, '') ?? '';
        if (!input._hasConfigListener) {
            input._hasConfigListener = true;
            input.addEventListener('change', () => {
                const value = input.value.trim();
                if (value !== '') {
                    const numeric = Number(value);
                    const valid = Number.isFinite(numeric) && numeric >= 0 &&
                        (configKey === 'speech-redemption-ms' || numeric <= 1);
                    if (!valid) {
                        showSpeechDetectionError(configKey === 'speech-redemption-ms'
                            ? 'Silence duration must be a non-negative number of milliseconds.'
                            : 'Speech thresholds must be numbers from 0 to 1.');
                        return;
                    }
                }
                AppConfig.set(configKey, value);
                validateSpeechDetectionInputs();
            });
        }
    });
    validateSpeechDetectionInputs();
    if (ct) {
        ct.value = AppConfig.get('compress-threshold', '75');
        if (!ct._hasConfigListener) {
            ct._hasConfigListener = true;
            ct.addEventListener('change', () => {
                AppConfig.set('compress-threshold', ct.value);
            });
        }
    }
    if (cp) {
        cp.value = AppConfig.get('compress-preserve', '6');
        if (!cp._hasConfigListener) {
            cp._hasConfigListener = true;
            cp.addEventListener('change', () => {
                AppConfig.set('compress-preserve', cp.value);
            });
        }
    }
    const mrc = document.getElementById('settings-max-request-chars');
    if (mrc) {
        mrc.value = AppConfig.get('max-request-chars', '10000000');
        if (!mrc._hasConfigListener) {
            mrc._hasConfigListener = true;
            mrc.addEventListener('change', () => {
                const v = parseInt(mrc.value, 10);
                // 0 = unlimited; negative / invalid restores the default.
                AppConfig.set('max-request-chars', Number.isFinite(v) && v >= 0 ? String(v) : '10000000');
            });
        }
    }

    const saModelBtn = document.getElementById('settings-subagent-model-btn');
    const saModelEmptyOpts = {
        emptyLabel: 'Active chat model (default)',
        emptyProvider: '',
        emptyTitle: 'Inherit the active chat model, or pick a dedicated model for subagents'
    };
    if (saModelBtn) {
        // Subagent model is the 'subagent' role default; pick it here (llm models
        // only) so users don't have to detour to the Model Providers pane. The
        // legacy AppConfig 'subagent-model' fallback is consulted when no role
        // default is set, mirroring resolveSubagentModel().
        const refreshSaModelBtn = () => {
            const roleEntry = (typeof window.getDefaultModel === 'function') ? window.getDefaultModel('subagent') : null;
            if (typeof window.setToolModelBtnLabel === 'function') {
                window.setToolModelBtnLabel(saModelBtn, roleEntry ? roleEntry.uuid : AppConfig.get('subagent-model', ''), saModelEmptyOpts);
            }
        };
        refreshSaModelBtn();
        if (!saModelBtn._hasConfigListener) {
            saModelBtn._hasConfigListener = true;
            saModelBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                if (typeof window.openToolModelPicker !== 'function') {
                    if (typeof window.openSettingsModal === 'function') window.openSettingsModal('models');
                    else if (typeof window.renderModelsModal === 'function') window.renderModelsModal();
                    return;
                }
                if (window._toolModelPicker?.visible && window._toolModelPicker.anchor === saModelBtn) {
                    window.closeToolModelPicker?.();
                    return;
                }
                const current = (typeof window.getDefaultModel === 'function' && window.getDefaultModel('subagent'))?.uuid || AppConfig.get('subagent-model', '');
                window.openToolModelPicker(saModelBtn, current, (id) => {
                    if (typeof window.setDefaultModel === 'function') window.setDefaultModel('subagent', id || null);
                    else AppConfig.set('subagent-model', id || '');
                    refreshSaModelBtn();
                    if (typeof window.renderSubagentToolMatrix === 'function') window.renderSubagentToolMatrix();
                }, { allowDefault: true, defaultLabel: 'Active chat model (default)', defaultSubLabel: 'inherit', types: ['llm'] });
            });
        }
    }

    const saAllowAsyncEl = document.getElementById('settings-subagent-allow-async');
    const saAllowParallelEl = document.getElementById('settings-subagent-allow-parallel');
    const saMaxConcurrentEl = document.getElementById('settings-subagent-max-concurrent');
    const saMaxConcurrentRow = document.getElementById('settings-subagent-max-concurrent-row');
    const saMaxTurnsEl = document.getElementById('settings-subagent-max-turns');
    const saTimeoutSecEl = document.getElementById('settings-subagent-timeout-sec');
    const saBudgetNudgeEl = document.getElementById('settings-subagent-budget-nudge');
    const saContextGuardEl = document.getElementById('settings-subagent-context-guard');
    const saReportPreviewEl = document.getElementById('settings-subagent-report-preview-chars');
    const saMaxImagesPerCallEl = document.getElementById('settings-subagent-max-images-per-call');
    const saMaxImagesInContextEl = document.getElementById('settings-subagent-max-images-in-context');
    // 'ask' is the default (switch on); 'auto' turns subagent prompts off.
    setDuoSwitch(document.getElementById('settings-subagent-perm-mode'),
        AppConfig.get('subagent-perm-mode', 'ask') !== 'auto');
    setDuoSwitch(document.getElementById('settings-subagent-persist-logs'), AppConfig.get('subagent-persist-logs', 'true') === 'true');
    setDuoSwitch(document.getElementById('settings-subagent-persist-traces'), AppConfig.get('subagent-persist-traces', 'false') === 'true');
    setDuoSwitch(document.getElementById('settings-subagent-log-slug'), AppConfig.get('subagent-log-slug', 'true') === 'true');

    const syncSubagentParallelUI = (isParallel) => {
        if (saMaxConcurrentEl) saMaxConcurrentEl.disabled = !isParallel;
        if (saMaxConcurrentRow) saMaxConcurrentRow.style.opacity = isParallel ? '' : '0.5';
    };

    const isSubagentParallel = AppConfig.get('subagent-allow-parallel', 'false') === 'true';
    setDuoSwitch(saAllowAsyncEl, AppConfig.get('subagent-allow-async', 'false') === 'true');
    setDuoSwitch(saAllowParallelEl, isSubagentParallel);
    syncSubagentParallelUI(isSubagentParallel);

    if (saMaxConcurrentEl) {
        saMaxConcurrentEl.value = AppConfig.get('subagent-max-concurrent', '3');
        if (!saMaxConcurrentEl._hasConfigListener) {
            saMaxConcurrentEl._hasConfigListener = true;
            saMaxConcurrentEl.addEventListener('change', () => {
                const parsed = parseInt(saMaxConcurrentEl.value, 10);
                const clamped = Number.isFinite(parsed) ? Math.min(Math.max(parsed, 2), 8) : 3;
                saMaxConcurrentEl.value = String(clamped);
                AppConfig.set('subagent-max-concurrent', String(clamped));
            });
        }
    }
    if (saMaxTurnsEl) {
        saMaxTurnsEl.value = AppConfig.get('subagent-max-turns', '15');
        if (!saMaxTurnsEl._hasConfigListener) {
            saMaxTurnsEl._hasConfigListener = true;
            saMaxTurnsEl.addEventListener('change', () => {
                const parsed = parseInt(saMaxTurnsEl.value, 10);
                const clamped = Number.isFinite(parsed) ? Math.min(Math.max(parsed, 3), 50) : 15;
                saMaxTurnsEl.value = String(clamped);
                AppConfig.set('subagent-max-turns', String(clamped));
            });
        }
    }
    if (saTimeoutSecEl) {
        saTimeoutSecEl.value = AppConfig.get('subagent-timeout-sec', '600');
        if (!saTimeoutSecEl._hasConfigListener) {
            saTimeoutSecEl._hasConfigListener = true;
            saTimeoutSecEl.addEventListener('change', () => {
                const parsed = parseInt(saTimeoutSecEl.value, 10);
                const clamped = Number.isFinite(parsed) ? Math.min(Math.max(parsed, 60), 1800) : 600;
                saTimeoutSecEl.value = String(clamped);
                AppConfig.set('subagent-timeout-sec', String(clamped));
            });
        }
    }
    if (saMaxImagesPerCallEl) {
        saMaxImagesPerCallEl.value = AppConfig.get('subagent-max-images-per-call', '4');
        if (!saMaxImagesPerCallEl._hasConfigListener) {
            saMaxImagesPerCallEl._hasConfigListener = true;
            saMaxImagesPerCallEl.addEventListener('change', () => {
                const parsed = parseInt(saMaxImagesPerCallEl.value, 10);
                // 0 = unlimited; negative / invalid restores the default.
                const clamped = !Number.isFinite(parsed) || parsed < 0 ? 4 : parsed === 0 ? 0 : Math.min(Math.max(parsed, 1), 8);
                saMaxImagesPerCallEl.value = String(clamped);
                AppConfig.set('subagent-max-images-per-call', String(clamped));
            });
        }
    }
    if (saMaxImagesInContextEl) {
        saMaxImagesInContextEl.value = AppConfig.get('subagent-max-images-in-context', '6');
        if (!saMaxImagesInContextEl._hasConfigListener) {
            saMaxImagesInContextEl._hasConfigListener = true;
            saMaxImagesInContextEl.addEventListener('change', () => {
                const parsed = parseInt(saMaxImagesInContextEl.value, 10);
                // 0 = unlimited; negative / invalid restores the default.
                const clamped = !Number.isFinite(parsed) || parsed < 0 ? 6 : parsed === 0 ? 0 : Math.min(Math.max(parsed, 1), 128);
                saMaxImagesInContextEl.value = String(clamped);
                AppConfig.set('subagent-max-images-in-context', String(clamped));
            });
        }
    }
    // Selects need no clamping: the option list is the whole valid range. 'full' adds
    // context-pressure buckets, so it stays opt-in rather than the default.
    if (saBudgetNudgeEl) {
        saBudgetNudgeEl.value = AppConfig.get('subagent-budget-nudge', 'turns');
        if (!saBudgetNudgeEl._hasConfigListener) {
            saBudgetNudgeEl._hasConfigListener = true;
            saBudgetNudgeEl.addEventListener('change', () => {
                AppConfig.set('subagent-budget-nudge', saBudgetNudgeEl.value);
            });
        }
    }
    if (saContextGuardEl) {
        saContextGuardEl.value = AppConfig.get('subagent-context-guard', 'on');
        if (!saContextGuardEl._hasConfigListener) {
            saContextGuardEl._hasConfigListener = true;
            saContextGuardEl.addEventListener('change', () => {
                AppConfig.set('subagent-context-guard', saContextGuardEl.value);
            });
        }
    }
    if (saReportPreviewEl) {
        saReportPreviewEl.value = AppConfig.get('subagent-report-preview-chars', '6000');
        if (!saReportPreviewEl._hasConfigListener) {
            saReportPreviewEl._hasConfigListener = true;
            saReportPreviewEl.addEventListener('change', () => {
                const parsed = parseInt(saReportPreviewEl.value, 10);
                const clamped = Number.isFinite(parsed) ? Math.min(Math.max(parsed, 600), 20000) : 6000;
                saReportPreviewEl.value = String(clamped);
                AppConfig.set('subagent-report-preview-chars', String(clamped));
            });
        }
    }

    // The critic module owns its delegated listeners and initial rendering. Calling this
    // here also covers the existing applyConfigToUI entry point used by settings refreshes.
    if (typeof window.initSubagentCriticSettings === 'function') {
        window.initSubagentCriticSettings();
    }

    if (!window._settingsSwitchesBound && window.initDuoSwitch) {
        window._settingsSwitchesBound = true;
        window.initDuoSwitch('settings-keep-skipped-thinking', (isOn) => {
            AppConfig.set('keep-skipped-thinking', isOn ? 'true' : 'false');
        });
        window.initDuoSwitch('settings-webdav-sync-agent', (isOn) => {
            AppConfig.set('webdav-sync-agent', isOn ? 'true' : 'false');
        });
        window.initDuoSwitch('settings-steer-queue-enabled', (isOn) => {
            AppConfig.set('steer-queue-enabled', isOn ? 'true' : 'false');
            // Re-render the composer immediately: turning off hides the
            // lane buttons/tray and turns the primary button into Stop;
            // turning on restores them. Never abort or drain a run here.
            if (typeof window.renderPendingTray === 'function') window.renderPendingTray();
            if (typeof window.updatePromptSendButton === 'function') window.updatePromptSendButton();
        });
        window.initDuoSwitch('settings-glow-enabled', (isOn) => {
            AppConfig.set('glow-enabled', isOn ? 'true' : 'false');
            if (window.updateGenGlow) window.updateGenGlow();
        });
        window.initDuoSwitch('settings-compress-enabled', (isOn) => {
            AppConfig.set('compress-enabled', isOn ? 'true' : 'false');
        });
        window.initDuoSwitch('settings-editor-word-wrap', (isOn) => {
            AppConfig.set('editor-word-wrap', isOn ? 'true' : 'false');
            if (typeof window.applyWordWrapToMonaco === 'function') window.applyWordWrapToMonaco();
        });
        window.initDuoSwitch('settings-show-code-preview', (isOn) => {
            AppConfig.set('show-code-preview', isOn ? 'true' : 'false');
            if (isOn) {
                document.body.classList.remove('hide-code-preview');
            } else {
                document.body.classList.add('hide-code-preview');
            }
        });
        window.initDuoSwitch('settings-msg-timestamps-always', (isOn) => {
            AppConfig.set('msg-timestamps-always', isOn ? 'true' : 'false');
            document.body.classList.toggle('msg-timestamps-always', isOn);
            // Leaving subtle mode: drop any tap-open reveals so only the
            // always-on rule governs visibility.
            if (isOn && typeof window.closeStamps === 'function') window.closeStamps(null);
        });
        window.initDuoSwitch('settings-split-view', (isOn) => {
            AppConfig.set('split-view-enabled', isOn ? 'true' : 'false');
            if (window.applySplitView) window.applySplitView();
        });
        window.initDuoSwitch('settings-subagent-allow-async', (isOn) => {
            AppConfig.set('subagent-allow-async', isOn ? 'true' : 'false');
        });
        window.initDuoSwitch('settings-subagent-allow-parallel', (isOn) => {
            AppConfig.set('subagent-allow-parallel', isOn ? 'true' : 'false');
            syncSubagentParallelUI(isOn);
        });
        window.initDuoSwitch('settings-subagent-perm-mode', (isOn) => {
            AppConfig.set('subagent-perm-mode', isOn ? 'ask' : 'auto');
        });
        window.initDuoSwitch('settings-subagent-persist-logs', (isOn) => {
            AppConfig.set('subagent-persist-logs', isOn ? 'true' : 'false');
        });
        window.initDuoSwitch('settings-subagent-persist-traces', (isOn) => {
            AppConfig.set('subagent-persist-traces', isOn ? 'true' : 'false');
        });
        window.initDuoSwitch('settings-subagent-log-slug', (isOn) => {
            AppConfig.set('subagent-log-slug', isOn ? 'true' : 'false');
        });
        window.initDuoSwitch('settings-office-viewer-enabled', (isOn) => {
            AppConfig.set('office-viewer-enabled', isOn ? 'true' : 'false');
            window.pdfHost?.clearCache?.();
            window.officeHost?.refreshStatus?.();
            renderOfficeSettingsStatus();
        });
        const officeClearBtn = document.getElementById('settings-office-clear');
        if (officeClearBtn) {
            officeClearBtn.addEventListener('click', async () => {
                if (!window.officeHost) return;
                await window.officeHost.clearCache();
                window.showToast?.('Cleared converted Office documents cache.', 'success');
            });
        }
        // Listen on window directly so this works even if office_host.js loads after us.
        window.addEventListener('office-engine-status', () => renderOfficeSettingsStatus());
    }

    if (AppConfig.get('show-code-preview', 'true') === 'false') {
        document.body.classList.add('hide-code-preview');
    } else {
        document.body.classList.remove('hide-code-preview');
    }

    // Applied unconditionally so the preference holds on load, before any
    // interaction with the switch.
    document.body.classList.toggle('msg-timestamps-always',
        AppConfig.get('msg-timestamps-always', 'false') === 'true');

    // Re-apply word wrap to the live editors (main + diff, including the diff-only
    // `diffWordWrap` option) so a config hydrated after Monaco booted takes effect.
    if (typeof window.applyWordWrapToMonaco === 'function') window.applyWordWrapToMonaco();

    if (typeof updateAgentFilesSwitch === 'function') updateAgentFilesSwitch();
    if (window.applySplitView) window.applySplitView();
    if (typeof renderAccentSwatches === 'function') renderAccentSwatches();
    if (window.applyTheme) window.applyTheme();
    if (typeof refreshCustomModes === 'function') refreshCustomModes();

    // Subagent tool-access matrix. No-ops unless the Subagents pane is in the document.
    if (typeof window.renderSubagentToolMatrix === 'function') window.renderSubagentToolMatrix();
}

// --- AST_EXPORTS_START ---
window.applyConfigToUI = applyConfigToUI;
// --- AST_EXPORTS_END ---

// --- clearIDBStore.js ---
async function clearIDBStore(storeName) {
    try {
        const db = await getDB();
        await new Promise((resolve) => {
            const tx = db.transaction(storeName, 'readwrite');
            tx.objectStore(storeName).clear();
            tx.oncomplete = () => resolve();
            tx.onerror = () => resolve();
            tx.onabort = () => resolve();
        });
    } catch (e) {}
}

// --- AST_EXPORTS_START ---
window.clearIDBStore = clearIDBStore;
// --- AST_EXPORTS_END ---

// --- clearLocalStorageKeys.js ---
function clearLocalStorageKeys(keys) {
    keys.forEach(k => {
        try { localStorage.removeItem(k); } catch (e) {}
    });
}

// --- AST_EXPORTS_START ---
window.clearLocalStorageKeys = clearLocalStorageKeys;
// --- AST_EXPORTS_END ---

// --- clearSelectedData.js ---
// opts: { checkpoints: bool, sessions: bool, models: bool, customTools: bool, settings: bool }
async function clearSelectedData(opts) {
    if (opts.checkpoints) {
        await clearIDBStore(STORE_BASELINES);
    }
    if (opts.sessions) {
        await clearIDBStore(STORE_SESSIONS);
    }
    if (opts.models) {
        clearLocalStorageKeys(CLEARDATA_LS_KEYS.models);
    }
    if (opts.customTools) {
        clearLocalStorageKeys(CLEARDATA_LS_KEYS.customTools);
        try {
            const toRemove = [];
            for (let i = 0; i < localStorage.length; i++) {
                const k = localStorage.key(i);
                if (k && (
                    k.startsWith('tools_config_') ||
                    k.startsWith('tool_files_') ||
                    k.startsWith('tool_lock_state_') ||
                    k.startsWith('tool_perm_state_') ||
                    k.startsWith('tool_settings_state_')
                )) {
                    toRemove.push(k);
                }
            }
            toRemove.forEach(k => localStorage.removeItem(k));
        } catch(e) {}
        if (typeof resetToolRegistry === 'function') {
            resetToolRegistry();
        }
        if (typeof saveWorkspaceToolsState === 'function' && typeof toolsDefaults === 'function') {
            const wsKey = typeof getWorkspaceToolsKey === 'function' ? getWorkspaceToolsKey() : null;
            saveWorkspaceToolsState(wsKey, toolsDefaults());
        }
        if (typeof renderToolsList === 'function') {
            renderToolsList();
        }
        if (typeof refreshPermBanner === 'function') {
            refreshPermBanner();
        }
    }
    if (opts.settings) {
        clearLocalStorageKeys(CLEARDATA_LS_KEYS.settings);
        await clearIDBStore(STORE_CACHE);
        await clearIDBStore(STORE_HANDLES);
        AppConfig.reset();
        applyConfigToUI();
    }
    if (opts.wsCaches) {
        // Per-workspace caches (tool_files_<wsKey>, viewer_files_<wsKey>, ...) for
        // every workspace except the one currently open. Authoritative copies are
        // the workspace's own .agent folder plus the server KV mirror, so this is
        // safe; they are rebuilt on next open. See storage_guard.js.
        if (typeof window.clearWorkspaceCacheScopes === 'function') {
            try { await window.clearWorkspaceCacheScopes({ allExceptActive: true }); } catch (e) {}
        }
    }
}

// --- AST_EXPORTS_START ---
window.clearSelectedData = clearSelectedData;
// --- AST_EXPORTS_END ---

// --- configFileText.js ---
function configFileText(data) {
    return JSON.stringify(data !== undefined ? data : AppConfig.all(), null, 2) + '\n';
}

// --- AST_EXPORTS_START ---
window.configFileText = configFileText;
// --- AST_EXPORTS_END ---

// --- confirmDialog.js ---
function confirmDialog(message, opts = {}) {
    const { confirmLabel = 'OK', cancelLabel = 'Cancel', danger = false } = opts;
    return new Promise((resolve) => {
        const overlay = document.getElementById('yesno-modal-overlay');
        const msgEl = document.getElementById('yesno-modal-message');
        const okBtn = document.getElementById('yesno-modal-save');
        const extraBtn = document.getElementById('yesno-modal-discard');
        const cancelBtn = document.getElementById('yesno-modal-cancel');
        const prev = { ok: okBtn.textContent, cancel: cancelBtn.textContent, extra: extraBtn.style.display };
        msgEl.innerText = message;
        okBtn.textContent = confirmLabel;
        cancelBtn.textContent = cancelLabel;
        extraBtn.style.display = 'none';
        overlay.style.display = 'flex';
        const finish = (val) => {
            overlay.style.display = 'none';
            okBtn.textContent = prev.ok;
            cancelBtn.textContent = prev.cancel;
            extraBtn.style.display = prev.extra;
            okBtn.removeEventListener('click', onOk);
            cancelBtn.removeEventListener('click', onCancel);
            overlay.removeEventListener('click', onOverlay);
            document.removeEventListener('keydown', onKey);
            resolve(val);
        };
        const onOk = () => finish(true);
        const onCancel = () => finish(false);
        const onOverlay = (e) => { if (e.target === overlay) finish(false); };
        const onKey = (e) => {
            if (e.key === 'Escape') { e.stopPropagation(); finish(false); }
            else if (e.key === 'Enter' && !danger) { e.preventDefault(); finish(true); }
        };
        okBtn.addEventListener('click', onOk);
        cancelBtn.addEventListener('click', onCancel);
        overlay.addEventListener('click', onOverlay);
        document.addEventListener('keydown', onKey);
        // Destructive prompts default focus to Cancel so a stray Enter can't confirm.
        (danger ? cancelBtn : okBtn).focus();
    });
}

function confirmChoiceDialog(message, opts = {}) {
    const {
        primaryLabel = 'OK',
        secondaryLabel = 'Overwrite',
        cancelLabel = 'Cancel',
        primaryValue = 'primary',
        secondaryValue = 'secondary',
        cancelValue = 'cancel',
        danger = false
    } = opts;
    return new Promise((resolve) => {
        const overlay = document.getElementById('yesno-modal-overlay');
        const msgEl = document.getElementById('yesno-modal-message');
        const primaryBtn = document.getElementById('yesno-modal-save');
        const secondaryBtn = document.getElementById('yesno-modal-discard');
        const cancelBtn = document.getElementById('yesno-modal-cancel');
        const prev = {
            primary: primaryBtn.textContent,
            secondary: secondaryBtn.textContent,
            cancel: cancelBtn.textContent,
            secondaryDisplay: secondaryBtn.style.display
        };
        msgEl.innerText = message;
        primaryBtn.textContent = primaryLabel;
        secondaryBtn.textContent = secondaryLabel;
        cancelBtn.textContent = cancelLabel;
        secondaryBtn.style.display = '';
        overlay.style.display = 'flex';
        const finish = (val) => {
            overlay.style.display = 'none';
            primaryBtn.textContent = prev.primary;
            secondaryBtn.textContent = prev.secondary;
            cancelBtn.textContent = prev.cancel;
            secondaryBtn.style.display = prev.secondaryDisplay;
            primaryBtn.removeEventListener('click', onPrimary);
            secondaryBtn.removeEventListener('click', onSecondary);
            cancelBtn.removeEventListener('click', onCancel);
            overlay.removeEventListener('click', onOverlay);
            document.removeEventListener('keydown', onKey);
            resolve(val);
        };
        const onPrimary = () => finish(primaryValue);
        const onSecondary = () => finish(secondaryValue);
        const onCancel = () => finish(cancelValue);
        const onOverlay = (e) => { if (e.target === overlay) finish(cancelValue); };
        const onKey = (e) => {
            if (e.key === 'Escape') { e.stopPropagation(); finish(cancelValue); }
            else if (e.key === 'Enter' && !danger) { e.preventDefault(); finish(primaryValue); }
        };
        primaryBtn.addEventListener('click', onPrimary);
        secondaryBtn.addEventListener('click', onSecondary);
        cancelBtn.addEventListener('click', onCancel);
        overlay.addEventListener('click', onOverlay);
        document.addEventListener('keydown', onKey);
        (danger ? cancelBtn : primaryBtn).focus();
    });
}

// --- AST_EXPORTS_START ---
window.confirmDialog = confirmDialog;
window.confirmChoiceDialog = confirmChoiceDialog;
// --- AST_EXPORTS_END ---

// --- confirmSaveDiscard.js ---
function confirmSaveDiscard(message) {
    return new Promise((resolve) => {
        const overlay = document.getElementById('yesno-modal-overlay');
        const msgEl = document.getElementById('yesno-modal-message');
        const saveBtn = document.getElementById('yesno-modal-save');
        const discardBtn = document.getElementById('yesno-modal-discard');
        const cancelBtn = document.getElementById('yesno-modal-cancel');
        msgEl.innerText = message;
        overlay.style.display = 'flex';
        const finish = (val) => {
            overlay.style.display = 'none';
            saveBtn.removeEventListener('click', onSave);
            discardBtn.removeEventListener('click', onDiscard);
            cancelBtn.removeEventListener('click', onCancel);
            overlay.removeEventListener('click', onOverlay);
            document.removeEventListener('keydown', onKey);
            resolve(val);
        };
        const onSave = () => finish('save');
        const onDiscard = () => finish('discard');
        const onCancel = () => finish('cancel');
        const onOverlay = (e) => { if (e.target === overlay) finish('cancel'); };
        const onKey = (e) => {
            if (e.key === 'Escape') { e.stopPropagation(); finish('cancel'); }
            else if (e.key === 'Enter') { e.preventDefault(); finish('save'); }
        };
        saveBtn.addEventListener('click', onSave);
        discardBtn.addEventListener('click', onDiscard);
        cancelBtn.addEventListener('click', onCancel);
        overlay.addEventListener('click', onOverlay);
        document.addEventListener('keydown', onKey);
        saveBtn.focus();
    });
}

// --- AST_EXPORTS_START ---
window.confirmSaveDiscard = confirmSaveDiscard;
// --- AST_EXPORTS_END ---

// --- escapeHTML.js ---
function escapeHTML(str) {
    return String(str).replace(/[&<>'"]/g, tag => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;'
    }[tag]));
}

// --- AST_EXPORTS_START ---
window.escapeHTML = escapeHTML;
// --- AST_EXPORTS_END ---

// --- formatDuration.js ---
function formatDuration(ms) {
    const sec = Math.round(ms / 1000);
    if (sec < 60) return `${sec}s`;
    const min = Math.floor(sec / 60);
    const remSec = sec % 60;
    return `${min}m ${remSec}s`;
}

// --- AST_EXPORTS_START ---
window.formatDuration = formatDuration;
// --- AST_EXPORTS_END ---

/* Fill in "Other workspaces' local caches" with how much they actually hold, so
   the choice is informed rather than a guess. Best-effort and non-blocking.
   Exported so the Settings Data pane can refresh it on tab activation. */
function _annotateWorkspaceCacheOption() {
    const desc = document.getElementById('cleardata-ws-caches-desc');
    const box = document.getElementById('cleardata-opt-ws-caches');
    if (!desc) return;
    const fallback = desc.textContent;
    if (!box) return;
    if (typeof window.runStorageBudget !== 'function' || typeof window.listWorkspaceCacheScopes !== 'function') return;
    window.runStorageBudget({ force: true }).then(() => {
        const scopes = (window.listWorkspaceCacheScopes() || []).filter((s) => !s.active);
        if (!scopes.length) {
            desc.textContent = 'Nothing cached for other workspaces right now.';
            box.disabled = true;
            return;
        }
        const mb = (n) => (n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.round(n / 1024) + ' KB');
        const total = scopes.reduce((n, s) => n + s.bytes, 0);
        const names = scopes.slice(0, 3).map((s) => `${s.label} (${mb(s.bytes)})`).join(', ');
        const more = scopes.length > 3 ? ` and ${scopes.length - 3} more` : '';
        desc.textContent = `${scopes.length} workspace(s), ${mb(total)}: ${names}${more}. Safe to clear — they reload from each workspace's .agent folder.`;
        box.disabled = false;
    }).catch(() => { desc.textContent = fallback; });
}
// --- AST_EXPORTS_START ---
window.annotateWorkspaceCacheOption = _annotateWorkspaceCacheOption;
// --- AST_EXPORTS_END ---

// --- promptDialog.js ---
// Non-blocking text prompt built on the same modal. Resolves to the entered string, or null if cancelled.
// `validate(value)` may return an error message; the dialog stays open and shows it until the value is valid.
function promptDialog(message, defaultValue = '', opts = {}) {
    const { confirmLabel = 'OK', cancelLabel = 'Cancel', validate = null } = opts;
    return new Promise((resolve) => {
        const overlay = document.getElementById('yesno-modal-overlay');
        const msgEl = document.getElementById('yesno-modal-message');
        const inputEl = document.getElementById('yesno-modal-input');
        const errEl = document.getElementById('yesno-modal-error');
        const okBtn = document.getElementById('yesno-modal-save');
        const extraBtn = document.getElementById('yesno-modal-discard');
        const cancelBtn = document.getElementById('yesno-modal-cancel');
        const prev = { ok: okBtn.textContent, cancel: cancelBtn.textContent, extra: extraBtn.style.display };
        msgEl.innerText = message;
        inputEl.value = defaultValue;
        inputEl.style.display = 'block';
        errEl.style.display = 'none';
        okBtn.textContent = confirmLabel;
        cancelBtn.textContent = cancelLabel;
        extraBtn.style.display = 'none';
        overlay.style.display = 'flex';
        const finish = (val) => {
            overlay.style.display = 'none';
            inputEl.style.display = 'none';
            errEl.style.display = 'none';
            okBtn.textContent = prev.ok;
            cancelBtn.textContent = prev.cancel;
            extraBtn.style.display = prev.extra;
            okBtn.removeEventListener('click', onOk);
            cancelBtn.removeEventListener('click', onCancel);
            overlay.removeEventListener('click', onOverlay);
            inputEl.removeEventListener('input', onInput);
            document.removeEventListener('keydown', onKey);
            resolve(val);
        };
        const onOk = () => {
            const v = inputEl.value;
            const err = validate ? validate(v) : null;
            if (err) { errEl.textContent = err; errEl.style.display = 'block'; inputEl.focus(); return; }
            finish(v);
        };
        const onCancel = () => finish(null);
        const onOverlay = (e) => { if (e.target === overlay) finish(null); };
        const onInput = () => { errEl.style.display = 'none'; };
        const onKey = (e) => {
            if (e.key === 'Escape') { e.stopPropagation(); finish(null); }
            else if (e.key === 'Enter' && !e.isComposing && document.activeElement !== cancelBtn) { e.preventDefault(); onOk(); }
        };
        okBtn.addEventListener('click', onOk);
        cancelBtn.addEventListener('click', onCancel);
        overlay.addEventListener('click', onOverlay);
        inputEl.addEventListener('input', onInput);
        document.addEventListener('keydown', onKey);
        // Pre-select just the base name (not the folder or extension) so typing replaces it.
        inputEl.focus();
        const slash = defaultValue.lastIndexOf('/') + 1;
        const dot = defaultValue.lastIndexOf('.');
        inputEl.setSelectionRange(slash, dot > slash ? dot : defaultValue.length);
    });
}

// --- AST_EXPORTS_START ---
window.promptDialog = promptDialog;
// --- AST_EXPORTS_END ---

// --- registerConfigVirtualFile.js ---
function registerConfigVirtualFile() {
    const text = configFileText();
    registry.files[CONFIG_FILE] = text;
    registry.meta[CUSTOM_TOOLS_DIR] = { kind: 'directory' };
    registry.meta[CONFIG_FILE] = { kind: 'file', size: text.length, isBinary: false, virtual: true };
}

// --- AST_EXPORTS_START ---
window.registerConfigVirtualFile = registerConfigVirtualFile;
// --- AST_EXPORTS_END ---

// --- toolsFileText.js ---
function toolsFileText(data) {
    let cfg = data;
    if (cfg === undefined) {
        cfg = typeof window.getWorkspaceToolsConfig === 'function'
            ? window.getWorkspaceToolsConfig()
            : (typeof window.toolsDefaults === 'function' ? window.toolsDefaults() : {});
    }
    return JSON.stringify(cfg, null, 2) + '\n';
}

// --- AST_EXPORTS_START ---
window.toolsFileText = toolsFileText;
// --- AST_EXPORTS_END ---

// --- registerToolsVirtualFile.js ---
function registerToolsVirtualFile() {
    if (!window.registry || !window.registry.files || !window.registry.meta) return;
    const text = toolsFileText();
    registry.files[TOOLS_FILE] = text;
    registry.meta[CUSTOM_TOOLS_DIR] = { kind: 'directory' };
    registry.meta[TOOLS_FILE] = { kind: 'file', size: text.length, isBinary: false, virtual: true };
}

// --- AST_EXPORTS_START ---
window.registerToolsVirtualFile = registerToolsVirtualFile;
// --- AST_EXPORTS_END ---

// --- showToast.js ---
function showToast(message, kind = 'info', durationMs = 2600) {
    if (!toastContainer) return;
    const el = document.createElement('div');
    el.className = `toast toast-${kind}`;
    el.title = 'Click to dismiss';
    el.innerHTML = `<span class="icon">${TOAST_ICONS[kind] || TOAST_ICONS.info}</span><span>${escapeHTML(message)}</span>`;
    toastContainer.appendChild(el);

    requestAnimationFrame(() => el.classList.add('toast-visible'));

    let dismissed = false;
    const dismiss = () => {
        if (dismissed) return;
        dismissed = true;
        clearTimeout(timer);
        el.classList.remove('toast-visible');
        setTimeout(() => el.remove(), 180);
    };
    const timer = setTimeout(dismiss, durationMs);
    el.addEventListener('click', dismiss);
}

// --- AST_EXPORTS_START ---
window.showToast = showToast;
// --- AST_EXPORTS_END ---