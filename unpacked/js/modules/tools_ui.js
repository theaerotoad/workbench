// --- buildToolRow.js ---
function buildToolRow(tool) {
    const wrap = document.createElement('div');
    wrap.className = 'ct-item-wrap';

    const row = document.createElement('div');
    row.className = 'ct-item-row';

    let badge = '';
    if (tool.error) {
        badge = `<span class="ct-item-badge broken" title="${escapeHTML(tool.error)}">broken</span>`;
    } else if (tool.require_vision) {
        const visionOk = currentModelHasVision();
        badge = `<span class="ct-item-badge vision${visionOk ? '' : ' inactive'}" title="${visionOk ? 'Requires a vision-capable model (the selected model supports vision)' : 'Requires a vision-capable model - unavailable while the selected model has no vision'}"><span class="icon">${visionOk ? 'visibility' : 'visibility_off'}</span></span>`;
    }

    const modesLabel = (tool.modes || []).map(m => MODE_LABELS[m] || m).join(', ') || 'no modes';
    const titleAttr = tool.error ? tool.error : `${tool.description || ''}\nModes: ${modesLabel}`;
    const hasSettings = Array.isArray(tool.settings) && tool.settings.length > 0;
    const nameClass = `ct-item-name${isToolNameFaint(tool) ? ' faint' : ''}`;

    row.innerHTML = `
        <button class="ct-icon-btn lock-btn ${tool.locked ? 'locked' : ''}" data-lock-tool="${escapeHTML(tool.name)}" title="${tool.locked ? 'Locked - the model cannot modify this tool file. Click to unlock.' : 'Unlocked - the model can modify this tool file. Click to lock.'}">
            <span class="icon">lock</span>
        </button>
        <span class="${nameClass}" title="${escapeHTML(titleAttr)}" data-open-tool="${escapeHTML(tool.name)}" style="cursor:pointer;">${escapeHTML(tool.name)}${badge}</span>
        <div class="ct-item-actions">
            ${hasSettings
                ? `<button class="ct-icon-btn settings-toggle" data-toggle-tool-settings="${escapeHTML(tool.name)}" title="Configure tool"><span class="icon">build</span></button>`
                : ''
            }
            ${isRestorableAgentFile(toolFilePath(tool.fileName || tool.name))
                ? (isToolModified(tool.name)
                    ? `<button class="ct-icon-btn" data-reset-tool="${escapeHTML(tool.name)}" title="Restore to built-in default"><span class="icon">restart_alt</span></button>`
                    : `<button class="ct-icon-btn" aria-hidden="true" style="visibility:hidden;" tabindex="-1"><span class="icon">restart_alt</span></button>`)
                : `<button class="ct-icon-btn danger" data-delete-tool="${escapeHTML(tool.name)}" title="Delete this tool"><span class="icon">delete</span></button>`
            }
            <span class="s-segmented" data-tool="${escapeHTML(tool.name)}" role="group" aria-label="Permission">
                ${['never', 'ask', 'always'].map(v => `<button type="button" class="s-segment${tool.permission === v ? ' s-segment--active' : ''}${v === 'never' ? ' s-segment--never' : ''}" data-s-value="${v}">${v}</button>`).join('')}
            </span>
        </div>
    `;

    const openDetail = (e) => {
        e.stopPropagation();
        if (typeof window.openToolDetail === 'function') window.openToolDetail(tool.name);
    };
    row.querySelector('[data-open-tool]').addEventListener('click', openDetail);
    const gearBtn = row.querySelector('[data-toggle-tool-settings]');
    if (gearBtn) gearBtn.addEventListener('click', openDetail);

    row.querySelector('[data-lock-tool]').addEventListener('click', (e) => {
        e.stopPropagation();
        setToolLocked(tool.name, !tool.locked);
        renderToolsList();
    });

    row.querySelectorAll('.s-segment').forEach(seg => {
        seg.addEventListener('click', (e) => {
            e.stopPropagation();
            setToolPermission(tool.name, seg.dataset.sValue);
            row.querySelectorAll('.s-segment').forEach(b => {
                b.classList.toggle('s-segment--active', b.dataset.sValue === seg.dataset.sValue);
            });
        });
    });

    const resetBtn = row.querySelector('[data-reset-tool]');
    if (resetBtn) {
        resetBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            restoreAgentFile(toolFilePath(tool.fileName || tool.name));
        });
    }

    const deleteBtn = row.querySelector('[data-delete-tool]');
    if (deleteBtn) {
        deleteBtn.addEventListener('click', async (e) => {
            e.stopPropagation();
            if (tool.locked) {
                showToast(`"${tool.name}" is locked. Unlock it first to delete.`, 'error');
                return;
            }
            await deleteToolFile(tool.name);
            renderExplorerTree();
            renderToolsList();
        });
    }

    wrap.appendChild(row);

    return wrap;
}

// --- AST_EXPORTS_START ---
window.buildToolRow = buildToolRow;
// --- AST_EXPORTS_END ---

// --- buildToolSettingRow.js ---
// Renders one input row for a tool-declared setting.
function buildToolSettingRow(tool, def) {
    const row = document.createElement('div');
    row.className = 'ct-tool-setting-row' + (def.type === 'boolean' ? ' inline' : '');
    const value = getToolSettingValue(tool.name, def.key);

    let controlHTML;
    if (def.type === 'boolean') {
        controlHTML = `<button type="button" class="s-switch${value ? ' s-switch--on' : ''}" role="switch" aria-checked="${!!value}" data-setting-bool="${escapeHTML(def.key)}" aria-label="${escapeHTML(def.label)}"><span class="s-switch-track"><span class="s-switch-thumb"></span></span></button>`;
    } else if (def.type === 'select') {
        controlHTML = `<select data-setting-input="${escapeHTML(def.key)}">
            ${def.options.map(o => `<option value="${escapeHTML(o)}" ${o === value ? 'selected' : ''}>${escapeHTML(o)}</option>`).join('')}
        </select>`;
    } else if (def.type === 'model') {
        // Same look as the prompt's model picker; opens the shared dropdown (see openToolModelPicker).
        controlHTML = `<button type="button" class="ct-model-btn" data-setting-model="${escapeHTML(def.key)}"><span class="msb-name"></span><span class="msb-provider"></span><span class="icon msb-caret">expand_more</span></button>`;
    } else if (def.type === 'number') {
        const minAttr = def.min !== undefined ? ` min="${def.min}"` : '';
        const maxAttr = def.max !== undefined ? ` max="${def.max}"` : '';
        const stepAttr = def.step !== undefined ? ` step="${escapeHTML(String(def.step))}"` : '';
        controlHTML = `<input type="number" data-setting-input="${escapeHTML(def.key)}" value="${escapeHTML(String(value))}"${minAttr}${maxAttr}${stepAttr}>`;
    } else {
        controlHTML = `<input type="text" data-setting-input="${escapeHTML(def.key)}" value="${escapeHTML(String(value))}">`;
    }

    row.innerHTML = `
        <div class="ct-tool-setting-label" title="${escapeHTML(def.description || '')}">
            <span class="name">${escapeHTML(def.label)}</span>
            ${def.description ? `<span class="desc">${escapeHTML(def.description)}</span>` : ''}
        </div>
        ${controlHTML}
    `;

    const modelBtn = row.querySelector('[data-setting-model]');
    if (modelBtn) {
        let cur = String(value || '');
        setToolModelBtnLabel(modelBtn, cur);
        modelBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (_toolModelPicker.visible && _toolModelPicker.anchor === modelBtn) { closeToolModelPicker(); return; }
            openToolModelPicker(modelBtn, cur, (id) => {
                cur = id;
                setToolSettingValue(tool.name, def.key, id);
                setToolModelBtnLabel(modelBtn, id);
            });
        });
    }
    const boolSwitch = row.querySelector('[data-setting-bool]');
    if (boolSwitch) {
        boolSwitch.addEventListener('click', (e) => {
            e.stopPropagation();
            const isOn = boolSwitch.getAttribute('aria-checked') !== 'true';
            boolSwitch.setAttribute('aria-checked', String(isOn));
            boolSwitch.classList.toggle('s-switch--on', isOn);
            setToolSettingValue(tool.name, def.key, isOn);
        });
    }
    const input = row.querySelector('[data-setting-input]');
    if (input) {
        input.addEventListener('click', (e) => e.stopPropagation());
        input.addEventListener('change', (e) => {
            setToolSettingValue(tool.name, def.key, e.target.value);
        });
    }

    return row;
}

// --- AST_EXPORTS_START ---
window.buildToolSettingRow = buildToolSettingRow;
// --- AST_EXPORTS_END ---

// --- closeNewToolModal.js ---
function closeNewToolModal() {
    newToolClearFile();
    newToolShowError('');
    const overlay = document.getElementById('newtool-modal-overlay');
    if (overlay) overlay.style.display = 'none';
}

// --- AST_EXPORTS_START ---
window.closeNewToolModal = closeNewToolModal;
// --- AST_EXPORTS_END ---

// --- coerceToolSettingValue.js ---
// Coerces a stored/raw value to match a setting's declared type, falling back to its default.
function coerceToolSettingValue(settingDef, value) {
    if (!settingDef) return value;
    if (settingDef.type === 'number') {
        const n = Number(value);
        if (!Number.isFinite(n)) return settingDef.default;
        let v = n;
        if (settingDef.min !== undefined) v = Math.max(settingDef.min, v);
        if (settingDef.max !== undefined) v = Math.min(settingDef.max, v);
        return v;
    }
    if (settingDef.type === 'boolean') {
        if (value === undefined || value === null) return !!settingDef.default;
        if (typeof value === 'string') {
            const lower = value.trim().toLowerCase();
            if (lower === 'false' || lower === '0' || lower === '') return false;
            if (lower === 'true' || lower === '1') return true;
        }
        return !!value;
    }
    if (settingDef.type === 'select') return settingDef.options.includes(value) ? value : settingDef.default;
    return (typeof value === 'string') ? value : settingDef.default;
}

// --- AST_EXPORTS_START ---
window.coerceToolSettingValue = coerceToolSettingValue;
// --- AST_EXPORTS_END ---

// --- collapseToolPanel.js ---
function collapseToolPanel(wrap) {
    const panel = wrap.querySelector('.ct-tool-settings-panel');
    const toggleBtn = wrap.querySelector('[data-toggle-tool-settings]');
    if (panel && panel.style.display !== 'none') {
        panel.style.display = 'none';
        wrap.classList.remove('expanded');
        if (toggleBtn) toggleBtn.classList.remove('active');
    }
}

// --- AST_EXPORTS_START ---
window.collapseToolPanel = collapseToolPanel;
// --- AST_EXPORTS_END ---

// --- getToolSettingValue.js ---
function getToolSettingValue(toolName, key) {
    if (typeof window.getWorkspaceToolsConfig === 'function') {
        const cfg = window.getWorkspaceToolsConfig();
        if (cfg && cfg.settings && cfg.settings[toolName] && cfg.settings[toolName][key] !== undefined) {
            return cfg.settings[toolName][key];
        }
        const def = (toolRegistry[toolName]?.settings || []).find(s => s.key === key);
        if (def && def.type === 'model' && cfg && cfg.models && cfg.models[toolName] !== undefined) {
            return cfg.models[toolName];
        }
    }
    const tool = toolRegistry[toolName];
    if (!tool) return undefined;
    if (tool.settingsValues && tool.settingsValues[key] !== undefined) return tool.settingsValues[key];
    const def = (tool.settings || []).find(s => s.key === key);
    return def ? def.default : undefined;
}

// --- AST_EXPORTS_START ---
window.getToolSettingValue = getToolSettingValue;
// --- AST_EXPORTS_END ---

// --- handleNewToolFile.js ---
async function handleNewToolFile(file) {
    newToolShowError('');
    if (!file) return;
    if (!/\.js$/i.test(file.name)) {
        newToolShowError('Please drop a .js file.');
        return;
    }
    let text;
    try {
        text = await file.text();
    } catch (e) {
        newToolShowError('Could not read that file.');
        return;
    }
    newToolDroppedSource = text;
    newToolFilePickedName.textContent = file.name;
    newToolFilePicked.style.display = 'block';
    // Show the file's description below its name, similar to the GitHub browse list.
    const meta = parseToolMeta(text);
    const desc = meta && (meta.description || '').trim();
    newToolFilePickedDesc.className = 'newtool-file-picked-desc' + (desc ? '' : ' dim-placeholder');
    newToolFilePickedDesc.textContent = desc || (meta ? 'No description provided.' : 'No TOOL_META found in this file.');
    // A local file takes priority over any GitHub selection.
    newToolBrowseSelected = null;
    renderGithubToolsList();
    newToolUpdateCreateLabel();

    // Auto-fill the name field unless the user has already typed a custom name.
    if (!newToolNameInput.value.trim() || newToolNameAutoFilled) {
        newToolNameInput.value = deriveToolNameFromFile(file.name, text);
        newToolNameAutoFilled = true;
    }
}

// --- AST_EXPORTS_START ---
window.handleNewToolFile = handleNewToolFile;
// --- AST_EXPORTS_END ---

// --- loadToolSettingsState.js ---
// Per-tool settings from TOOL_META.settings, stored as { [toolName]: { [key]: value } }.
function loadToolSettingsState() {
    if (typeof window.getWorkspaceToolsConfig === 'function') {
        const cfg = window.getWorkspaceToolsConfig();
        if (cfg && cfg.settings && typeof cfg.settings === 'object') {
            return { ...cfg.settings };
        }
    }
    try {
        const wsKey = typeof window.getWorkspaceToolsKey === 'function' ? window.getWorkspaceToolsKey() : null;
        const lsKey = wsKey ? `tool_settings_state_${wsKey}` : 'tool_settings_state';
        const stored = JSON.parse(localStorage.getItem(lsKey) || (wsKey ? 'null' : (localStorage.getItem('tool_settings_state') || '{}')));
        return (stored && typeof stored === 'object' && !Array.isArray(stored)) ? stored : {};
    } catch(e) { return {}; }
}

// --- AST_EXPORTS_START ---
window.loadToolSettingsState = loadToolSettingsState;
// --- AST_EXPORTS_END ---

// --- newToolBrowseSetStatus.js ---
// when the listing was last fetched (ms)

        function newToolBrowseSetStatus(html) {
            newToolBrowseList.innerHTML = `<div id="newtool-browse-status">${html}</div>`;
        }

// --- AST_EXPORTS_START ---
window.newToolBrowseSetStatus = newToolBrowseSetStatus;
// --- AST_EXPORTS_END ---

// --- newToolClearFile.js ---
function newToolClearFile() {
    newToolDroppedSource = null;
    newToolFileInput.value = '';
    newToolFilePicked.style.display = 'none';
    newToolFilePickedName.textContent = '';
    newToolFilePickedDesc.textContent = '';
    newToolShowError('');
    newToolUpdateCreateLabel();
}

// --- AST_EXPORTS_START ---
window.newToolClearFile = newToolClearFile;
// --- AST_EXPORTS_END ---

// --- newToolShowError.js ---
// [AST_MERGED]: ./js/github.js


function newToolShowError(msg) {
    const el = (typeof newToolErrorEl !== 'undefined' && newToolErrorEl) ? newToolErrorEl : document.getElementById('newtool-modal-error');
    if (!el) return;
    if (!msg) {
        el.style.display = 'none';
        el.textContent = '';
        return;
    }
    el.textContent = msg;
    el.style.display = 'block';
}

// --- AST_EXPORTS_START ---
window.newToolShowError = newToolShowError;
// --- AST_EXPORTS_END ---

// --- newToolUpdateCreateLabel.js ---
function newToolUpdateCreateLabel() {
    // Create is for the Blank pane; Browse installs per row and imports use the Install button.
    const createBtn = document.getElementById('newtool-create');
    if (createBtn) createBtn.hidden = newToolActivePane !== 'blank';
    const installBtn = document.getElementById('newtool-install');
    if (installBtn) installBtn.hidden = !newToolDroppedSource;

    // One footer hint naming the single visible action, so Create vs Install
    // is never a guess. Hidden when no action is available.
    const hint = document.getElementById('newtool-footer-hint');
    if (hint) {
        if (newToolActivePane === 'blank') {
            hint.textContent = 'Create writes this source to .agent/tools/ and opens it for configuration.';
            hint.hidden = false;
        } else if (newToolDroppedSource) {
            hint.textContent = 'Install adds the imported file to .agent/tools/ and opens it for configuration.';
            hint.hidden = false;
        } else {
            hint.hidden = true;
        }
    }
}

// --- AST_EXPORTS_START ---
window.newToolUpdateCreateLabel = newToolUpdateCreateLabel;
// --- AST_EXPORTS_END ---

// --- normalizeToolSetting.js ---
// Validates/normalizes a TOOL_META.settings entry. Returns null if the entry is unusable
// (missing key, bad type, select with no options) so it can be dropped rather than crash a tool.
function normalizeToolSetting(raw) {
    if (!raw || typeof raw !== 'object' || typeof raw.key !== 'string' || !raw.key) return null;
    const type = TOOL_SETTING_TYPES.includes(raw.type) ? raw.type : 'text';
    const entry = {
        key: raw.key,
        label: typeof raw.label === 'string' && raw.label ? raw.label : raw.key,
        type,
        description: typeof raw.description === 'string' ? raw.description : ''
    };
    if (type === 'model' && typeof raw.defaultRole === 'string' && raw.defaultRole.trim()) {
        entry.defaultRole = raw.defaultRole.trim();
    }
    if (type === 'number') {
        entry.default = Number.isFinite(Number(raw.default)) ? Number(raw.default) : 0;
        if (raw.min !== undefined && Number.isFinite(Number(raw.min))) entry.min = Number(raw.min);
        if (raw.max !== undefined && Number.isFinite(Number(raw.max))) entry.max = Number(raw.max);
    } else if (type === 'boolean') {
        entry.default = !!raw.default;
    } else if (type === 'select') {
        entry.options = Array.isArray(raw.options) ? raw.options.filter(o => typeof o === 'string' && o) : [];
        if (!entry.options.length) return null;
        entry.default = entry.options.includes(raw.default) ? raw.default : entry.options[0];
    } else {
        entry.default = typeof raw.default === 'string' ? raw.default : (raw.default !== undefined ? String(raw.default) : '');
    }
    return entry;
}

// --- AST_EXPORTS_START ---
window.normalizeToolSetting = normalizeToolSetting;
// --- AST_EXPORTS_END ---

// --- normalizeToolSettingsList.js ---
function normalizeToolSettingsList(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    const seen = new Set();
    for (const r of raw) {
        const s = normalizeToolSetting(r);
        if (s && !seen.has(s.key)) { seen.add(s.key); out.push(s); }
    }
    return out;
}

// --- AST_EXPORTS_START ---
window.normalizeToolSettingsList = normalizeToolSettingsList;
// --- AST_EXPORTS_END ---

// --- openNewToolModal.js ---
function openNewToolModal(subTab = 'browse') {
    if (typeof newToolNameInput !== 'undefined' && newToolNameInput) {
        newToolNameInput.value = '';
        newToolNameAutoFilled = false;
    }
    if (typeof newToolSourceEditor !== 'undefined' && newToolSourceEditor) {
        newToolSourceEditor.value = typeof newToolDefaultSource !== 'undefined' ? newToolDefaultSource : '';
    }
    newToolClearFile();
    newToolBrowseSelected = null;
    if (typeof newToolBrowseSearch !== 'undefined' && newToolBrowseSearch) {
        newToolBrowseSearch.value = '';
    }
    newToolShowError('');
    newToolUpdateCreateLabel();
    if (typeof openSettingsModal === 'function') {
        openSettingsModal('mcp', { subTab });
    }
}

// --- AST_EXPORTS_START ---
window.openNewToolModal = openNewToolModal;
// --- AST_EXPORTS_END ---

// --- renderToolsList.js ---
function renderToolsList() {
    toolsListEl.innerHTML = '';

    const builtinTools = getAllTools().filter(t => t.builtin).sort((a, b) => a.name.localeCompare(b.name));
    if (builtinTools.length) {
        const builtinPanel = document.createElement('div');
        builtinPanel.className = 'tool-section-panel';

        const builtinLabel = document.createElement('div');
        builtinLabel.className = 'tool-section-label';
        builtinLabel.title = 'Hold Ctrl over a permission to preview it for the whole group, Ctrl+click to apply it to all';
        builtinLabel.innerHTML = `Built-in <span class="count">${builtinTools.length}</span>`;
        builtinPanel.appendChild(builtinLabel);

        builtinTools.forEach(tool => builtinPanel.appendChild(buildToolRow(tool)));
        toolsListEl.appendChild(builtinPanel);
    }

    const customTools = getAllTools().filter(t => !t.builtin).sort((a, b) => a.name.localeCompare(b.name));
    const customPanel = document.createElement('div');
    customPanel.className = 'tool-section-panel';

    const customLabelRow = document.createElement('div');
    customLabelRow.className = 'tool-section-label-row';

    const customLabel = document.createElement('div');
    customLabel.className = 'tool-section-label';
    customLabel.title = 'Hold Ctrl over a permission to preview it for the whole group, Ctrl+click to apply it to all';
    customLabel.innerHTML = `Custom <span class="count">${customTools.length}</span>`;
    customLabelRow.appendChild(customLabel);

    const addBtn = document.createElement('button');
    addBtn.className = 'ct-icon-btn';
    addBtn.id = 'btn-new-tool-inline';
    addBtn.title = 'Add / Install Tools';
    addBtn.innerHTML = '<span class="icon" style="font-size:15px;">add</span>';
    addBtn.addEventListener('click', () => {
        openNewToolModal('browse');
    });
    customLabelRow.appendChild(addBtn);

    customPanel.appendChild(customLabelRow);

    if (customTools.length === 0) {
        const customNote = document.createElement('div');
        customNote.className = 'ct-empty-note';
        customNote.style.marginLeft = '8px';
        customNote.style.marginBottom = '6px';
        customNote.innerText = 'Hmm feels empty here,\nClick on "+" to add custom tools';
        customPanel.appendChild(customNote);
    } else {
        customTools.forEach(tool => customPanel.appendChild(buildToolRow(tool)));
    }
    toolsListEl.appendChild(customPanel);

    if (!builtinTools.length && !customTools.length) {
        const note = document.createElement('div');
        note.className = 'ct-empty-note';
        note.innerText = 'No tools found.';
        toolsListEl.appendChild(note);
    }
}

// --- AST_EXPORTS_START ---
window.renderToolsList = renderToolsList;
// --- AST_EXPORTS_END ---

// --- saveToolSettingsState.js ---
function saveToolSettingsState(state) {
    const wsKey = typeof window.getWorkspaceToolsKey === 'function' ? window.getWorkspaceToolsKey() : null;
    const lsKey = wsKey ? `tool_settings_state_${wsKey}` : 'tool_settings_state';
    try { window.lsSafeSet(lsKey, JSON.stringify(state)); } catch(e) {}
    if (!wsKey) {
        try { window.lsSafeSet('tool_settings_state', JSON.stringify(state)); } catch(e) {}
    }
    if (typeof window.getWorkspaceToolsConfig === 'function' && typeof window.saveWorkspaceToolsState === 'function') {
        const cfg = window.getWorkspaceToolsConfig();
        cfg.settings = { ...(cfg.settings || {}), ...(state || {}) };
        window.saveWorkspaceToolsState(wsKey, cfg);
    }
}

// --- AST_EXPORTS_START ---
window.saveToolSettingsState = saveToolSettingsState;
// --- AST_EXPORTS_END ---

// --- setNewToolPane.js ---
function setNewToolPane(pane) {
    newToolActivePane = pane;
    // Scope to the MCP pane: viewers/skills share .s-subtab and must not be toggled.
    const mcpPane = document.getElementById('settings-pane-mcp');
    const tabs = mcpPane ? mcpPane.querySelectorAll('.s-subtab, .newtool-source-tab') : [];
    const panes = mcpPane ? mcpPane.querySelectorAll('.newtool-pane') : document.querySelectorAll('.newtool-pane');
    tabs.forEach(tab => {
        const active = tab.dataset.pane === pane;
        tab.classList.toggle('active', active);
        tab.classList.toggle('s-subtab--active', active);
    });
    panes.forEach(p => p.classList.toggle('active', p.dataset.pane === pane));
    newToolShowError('');
    newToolUpdateCreateLabel();
    if (pane === 'blank') {
        setTimeout(() => {
            if (typeof newToolSourceEditor !== 'undefined' && newToolSourceEditor) {
                newToolSourceEditor.focus();
                newToolSourceEditor.setSelectionRange(0, 0);
                newToolSourceEditor.scrollTop = 0;
            }
        }, 0);
    } else if (pane === 'browse') {
        if (typeof newToolBrowseFiles !== 'undefined' && !newToolBrowseFiles) {
            if (typeof loadGithubToolsList === 'function') loadGithubToolsList();
        } else {
            if (typeof renderGithubToolsList === 'function') renderGithubToolsList();
        }
    } else if (pane === 'mcp') {
        // Direct sub-tab clicks bypass the settings modal's tab hydration, so refresh
        // the advertised server list here too (cached probe, no extra round-trips).
        if (typeof renderMcpServersList === 'function') renderMcpServersList();
    } else if (pane === 'configure') {
        // Deep-link only: renderToolDetail is called by notifyTabActivated when
        // opts.tool is present. A bare sub-tab click shows the last rendered
        // detail or the empty host.
        if (typeof window.renderToolDetail === 'function' && typeof window._toolDetailName === 'string') {
            window.renderToolDetail(window._toolDetailName);
        }
    }
}

// --- AST_EXPORTS_START ---
window.setNewToolPane = setNewToolPane;
// --- AST_EXPORTS_END ---

// --- setToolSettingValue.js ---
function setToolSettingValue(toolName, key, val) {
    const tool = toolRegistry[toolName];
    if (!tool) return;
    const def = (tool.settings || []).find(s => s.key === key);
    const coerced = coerceToolSettingValue(def, val);
    if (!tool.settingsValues) tool.settingsValues = {};
    tool.settingsValues[key] = coerced;
    const state = loadToolSettingsState();
    if (!state[toolName]) state[toolName] = {};
    state[toolName][key] = coerced;
    saveToolSettingsState(state);

    if (def && def.type === 'model' && typeof window.getWorkspaceToolsConfig === 'function' && typeof window.saveWorkspaceToolsState === 'function') {
        const cfg = window.getWorkspaceToolsConfig();
        if (!cfg.models) cfg.models = {};
        cfg.models[toolName] = coerced;
        window.saveWorkspaceToolsState(typeof window.getWorkspaceToolsKey === 'function' ? window.getWorkspaceToolsKey() : null, cfg);
    }
}

// --- AST_EXPORTS_START ---
window.setToolSettingValue = setToolSettingValue;
// --- AST_EXPORTS_END ---

// --- MCP UI Handlers ---
let mcpFetchedTools = [];
// The advertised (--stdio-mcp-cfg) server matching the current SSE URL, if any.
// Carries mount_path/env_keys/env_types so bundle creation can emit settings.
let mcpActiveServer = null;
// Second-click confirmation state for overwriting an existing bundle.
let mcpBundleOverwriteArmed = { name: '', at: 0 };

// createToolFile only accepts /^[a-zA-Z_][a-zA-Z0-9_]*$/ (tools_registry.js), so
// mount paths are sanitised rather than rejected.
function sanitizeToolName(raw) {
    let s = String(raw || '').trim().replace(/[^a-zA-Z0-9_]/g, '_');
    if (/^[0-9]/.test(s)) s = '_' + s;
    return s || 'mcp_tools';
}

// The path segment before a trailing '/sse' (e.g. '/qmd/sse' -> 'qmd'), or ''.
function mountPathFromSseUrl(url) {
    let p = '';
    try {
        p = new URL(String(url || ''), (typeof window !== 'undefined' ? window.location.origin : undefined)).pathname;
    } catch (e) {
        p = String(url || '');
    }
    p = p.replace(/\/+$/, '').replace(/\?[^?]*$/, '');
    const segs = p.split('/').filter(Boolean);
    if (segs.length && segs[segs.length - 1].toLowerCase() === 'sse') segs.pop();
    return segs.length ? segs[segs.length - 1] : '';
}

// Bundle name for a fetched MCP server: explicit server name wins, then the URL's
// mount segment, then the hostname — so the bundle matches its mount point.
function deriveBundleName(url, serverName) {
    const explicit = sanitizeToolName(serverName || '');
    if (explicit && explicit !== 'mcp_tools') return explicit;
    const mount = mountPathFromSseUrl(url);
    const fromMount = sanitizeToolName(mount);
    if (fromMount && fromMount !== 'mcp_tools') return fromMount;
    try {
        const host = sanitizeToolName(new URL(String(url || '')).hostname.replace(/\./g, '_'));
        if (host && host !== 'mcp_tools') return host;
    } catch (e) { /* fall through */ }
    return 'mcp_tools';
}

// Existing bundle name for a mount (for the "already bundled" badge), else null.
function existingBundleForServer(name) {
    const key = sanitizeToolName(name || '');
    if (!key) return null;
    return (window.toolRegistry && window.toolRegistry[key]) ? key : null;
}

// Match an advertised server against a (possibly hand-typed) SSE URL.
function findServerForUrl(servers, url) {
    const list = Array.isArray(servers) ? servers : [];
    if (!list.length || !url) return null;
    let parsed;
    try {
        parsed = new URL(String(url), (typeof window !== 'undefined' ? window.location.origin : undefined));
    } catch (e) {
        return null;
    }
    for (const s of list) {
        if (!s || !s.sse_path) continue;
        if (parsed.pathname === s.sse_path) return s;
    }
    const seg = mountPathFromSseUrl(url);
    if (seg) {
        for (const s of list) {
            if (s && (s.mount_path === seg || s.name === seg)) return s;
        }
    }
    return null;
}

// Resolve a possibly-relative SSE URL to absolute. MUST only be called on the main
// thread (at bundle creation time): a generated bundle runs inside a Web Worker, where
// `window` does not exist and `self.location` is a blob: URL, so the emitted code can
// never resolve a relative URL by itself.
function absoluteUrlFromPage(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    try {
        const base = (typeof window !== 'undefined' && window.location) ? window.location.href : undefined;
        return new URL(s, base).href;
    } catch (e) {
        return s;
    }
}

// Turn an advertised server's env map into generateMcpBundleJs() defs.
function envDefsFromServer(server) {
    if (!server || !Array.isArray(server.env_keys)) return [];
    const types = (server.env_types && typeof server.env_types === 'object') ? server.env_types : {};
    return server.env_keys
        .filter(k => typeof k === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(k))
        .map(k => ({ key: k, type: types[k] === 'bool' ? 'boolean' : 'text' }));
}

// Advertised servers from GET /api/server/info ([] on a static build).
let mcpAdvertisedServers = [];

function setMcpStatus(msg, color) {
    const statusEl = document.getElementById('mcp-server-status') || document.getElementById('newtool-mcp-status');
    if (!statusEl) return;
    statusEl.textContent = msg;
    statusEl.style.color = color || 'var(--dim)';
}

/**
 * Fetch an MCP server's live tool list over SSE and render the bundle checkboxes.
 * Extracted from the #mcp-server-connect click handler so the advertised-server rows
 * can reuse the exact same flow (SSE `endpoint` event -> initialize -> tools/list).
 * @param {string} url SSE endpoint URL
 * @returns {Promise<boolean>} true when at least one tool was listed
 */
async function fetchMcpToolsFrom(url) {
    const toolsContainer = document.getElementById('mcp-tools-container') || document.getElementById('newtool-mcp-tools-container');
    const toolsList = document.getElementById('mcp-tools-list') || document.getElementById('newtool-mcp-tools-list');
    const bundleNameInput = document.getElementById('mcp-bundle-name') || document.getElementById('newtool-mcp-bundle-name');

    // Settle the (cached) server list first so a fetched URL can be attributed to the
    // server it belongs to — that's what supplies env_keys for the generated settings.
    if (typeof window.getServerInfo === 'function') {
        const info = await window.getServerInfo();
        mcpAdvertisedServers = (typeof window.getMcpServers === 'function') ? window.getMcpServers(info) : [];
    }

    // Resolved by whichever terminal path runs first (success, fail(), or the timeout),
    // so callers can await the whole handshake instead of just its setup.
    let resolveDone = null;
    const done = new Promise((resolve) => { resolveDone = resolve; });
    const finish = (ok) => {
        refreshMcpServerBadges();
        if (resolveDone) resolveDone(ok);
        return ok;
    };

    const rawUrl = String(url || '').trim();
    if (!rawUrl) {
        setMcpStatus('Please enter a URL.', 'var(--red)');
        return finish(false);
    }

    setMcpStatus('Connecting to MCP SSE endpoint...');
    if (toolsContainer) toolsContainer.style.display = 'none';
    mcpFetchedTools = [];

    let es;
    try {
        es = new EventSource(rawUrl);
    } catch (err) {
        setMcpStatus('Failed to connect: ' + err.message, 'var(--red)');
        return finish(false);
    }

    let settled = false;
    let timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { es.close(); } catch (e) { /* ignore */ }
        setMcpStatus('Timeout waiting for endpoint event. Is the server running?', 'var(--red)');
        finish(false);
    }, 10000);

    const fail = (msg) => {
        clearTimeout(timeout);
        if (settled) return;
        settled = true;
        try { es.close(); } catch (e) { /* ignore */ }
        setMcpStatus(msg, 'var(--red)');
        finish(false);
    };

    let messageId = 1;
    let targetUrl = "";

    es.onerror = () => {
        fail('EventSource error. Could not connect (check CORS or server status).');
    };

    // Absolute origin for the relative POST endpoint the server sends back. base-relative
    // so a typed path like '/qmd/sse' works too (new URL(rawUrl) alone would throw).
    const sseOrigin = (() => {
        try {
            return new URL(rawUrl, (typeof window !== 'undefined') ? window.location.href : undefined).origin;
        } catch (e) {
            return (typeof window !== 'undefined') ? window.location.origin : '';
        }
    })();

    es.addEventListener("endpoint", async (event) => {
        clearTimeout(timeout);
        targetUrl = event.data;
        if (targetUrl.startsWith('/')) {
            targetUrl = sseOrigin + targetUrl;
        } else if (!targetUrl.startsWith('http')) {
            targetUrl = sseOrigin + '/' + targetUrl;
        }

        setMcpStatus('Discovered POST endpoint. Initializing...');

        try {
            const initPayload = {
                jsonrpc: "2.0",
                id: messageId,
                method: "initialize",
                params: {
                    protocolVersion: "2024-11-05",
                    capabilities: {},
                    clientInfo: { name: "ion-bundled-tool", version: "1.0.0" }
                }
            };
            const res = await fetch(targetUrl, {
                method: 'POST',
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(initPayload)
            });
            if (!res.ok) throw new Error('Init HTTP POST failed: ' + res.status);
            // The endpoint event arrived; keep watching for the tools/list reply.
            clearTimeout(timeout);
            timeout = setTimeout(() => {
                fail('Timeout waiting for the tools/list response.');
            }, 15000);
        } catch (e) {
            fail('Init POST exception: ' + e.message);
        }
    });

    es.onmessage = async (event) => {
        try {
            const data = JSON.parse(event.data);

            if (data.id === messageId) {
                if (data.error) {
                    return fail("MCP Init Error: " + (data.error.message || "Unknown error"));
                }

                setMcpStatus('Initialized. Fetching tools list...');

                await fetch(targetUrl, {
                    method: 'POST',
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })
                });

                const callPayload = {
                    jsonrpc: "2.0",
                    id: messageId + 1,
                    method: "tools/list",
                    params: {}
                };

                await fetch(targetUrl, {
                    method: 'POST',
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify(callPayload)
                });
            }
            else if (data.id === messageId + 1) {
                clearTimeout(timeout);
                if (settled) return;
                settled = true;
                try { es.close(); } catch (e) { /* ignore */ }
                if (data.error) {
                    setMcpStatus("MCP Server Error: " + (data.error.message || "Unknown error"), 'var(--red)');
                    return finish(false);
                }

                mcpFetchedTools = data.result?.tools || [];
                if (mcpFetchedTools.length === 0) {
                    setMcpStatus("Connected, but no tools found on this server.", 'var(--yellow)');
                    return finish(false);
                }

                setMcpStatus(`Found ${mcpFetchedTools.length} tools.`, 'var(--green)');

                if (toolsList) {
                    toolsList.innerHTML = '';
                    mcpFetchedTools.forEach((t, i) => {
                        const row = document.createElement('label');
                        row.className = 'mcp-tool-item';
                        row.style.display = 'flex';
                        row.style.alignItems = 'flex-start';
                        row.style.gap = '8px';
                        row.style.padding = '6px';
                        row.style.borderBottom = '1px solid var(--border)';
                        row.style.cursor = 'pointer';

                        const cb = document.createElement('input');
                        cb.type = 'checkbox';
                        cb.value = i;
                        cb.checked = true;
                        cb.style.marginTop = '3px';

                        const desc = document.createElement('div');
                        desc.style.display = 'flex';
                        desc.style.flexDirection = 'column';

                        const name = document.createElement('div');
                        name.textContent = t.name;
                        name.style.fontWeight = '600';
                        name.style.fontSize = '12px';
                        name.style.color = 'var(--fg)';

                        const text = document.createElement('div');
                        text.textContent = t.description || 'No description';
                        text.style.fontSize = '11px';
                        text.style.color = 'var(--dim)';

                        desc.appendChild(name);
                        desc.appendChild(text);
                        row.appendChild(cb);
                        row.appendChild(desc);

                        toolsList.appendChild(row);
                    });
                }

                if (toolsContainer) toolsContainer.style.display = 'block';

                // Remember this server so re-opening the pane, and a later Create Bundle,
                // agree on the URL/mount name and its env var list.
                try {
                    window.lsSafeSet('mcp_last_url', rawUrl);
                    window.lsSafeSet('mcp_last_server', mountPathFromSseUrl(rawUrl));
                } catch (e) { /* ignore */ }
                mcpActiveServer = findServerForUrl(mcpAdvertisedServers, rawUrl);
                if (bundleNameInput) {
                    const cur = bundleNameInput.value.trim();
                    if (mcpActiveServer && (!cur || cur === 'mcp_tools')) {
                        // Mount-point name becomes the default without clobbering a typed name.
                        bundleNameInput.value = sanitizeToolName(mcpActiveServer.mount_path || mcpActiveServer.name);
                    } else if (!cur) {
                        bundleNameInput.value = deriveBundleName(rawUrl, '');
                    }
                }
                mcpBundleOverwriteArmed = { name: '', at: 0 };
                finish(true);
                resolveDone = null;
                return;
            }
        } catch(e) {}
    };

    return done;
}

// Re-render the bundled/not-bundled badges without re-hitting the network.
function refreshMcpServerBadges() {
    const listEl = document.getElementById('mcp-servers-list');
    if (!listEl) return;
    listEl.querySelectorAll('[data-mcp-mount]').forEach((el) => {
        const existing = existingBundleForServer(el.getAttribute('data-mcp-mount'));
        el.textContent = existing ? `already bundled as ${existing}` : 'not bundled';
        el.style.color = existing ? 'var(--green)' : 'var(--dim)';
    });
}

/**
 * Render the "Available MCP Servers" list from GET /api/server/info. Hidden entirely
 * when no server.py is serving an MCP config (static single-file build).
 */
async function renderMcpServersList() {
    const container = document.getElementById('mcp-servers-container');
    const listEl = document.getElementById('mcp-servers-list');
    if (!container || !listEl) return;

    let info = null;
    if (typeof window.getServerInfo === 'function') {
        try { info = await window.getServerInfo(); } catch (e) { info = null; }
    }
    mcpAdvertisedServers = (typeof window.getMcpServers === 'function') ? window.getMcpServers(info) : [];

    if (!mcpAdvertisedServers.length) {
        container.style.display = 'none';
        listEl.innerHTML = '';
        return;
    }

    container.style.display = '';
    listEl.innerHTML = '';
    const chip = 'display:inline-block; font-family:var(--font-mono, monospace); font-size:10px; padding:1px 5px; margin:1px 3px 1px 0; border:1px solid var(--border); border-radius:3px; background:var(--bg-input); color:var(--dim);';

    for (const server of mcpAdvertisedServers) {
        if (!server || !server.sse_path) continue;
        const row = document.createElement('div');
        row.className = 'mcp-tool-item';
        row.style.display = 'flex';
        row.style.alignItems = 'center';
        row.style.gap = '8px';
        row.style.padding = '6px';
        row.style.borderBottom = '1px solid var(--border)';

        const envKeys = Array.isArray(server.env_keys) ? server.env_keys : [];
        const envHTML = envKeys.length
            ? envKeys.map(k => `<span class="mcp-env-chip" style="${chip}">${escapeHTML(String(k))}</span>`).join('')
            : '<span class="dim" style="font-size:10px;">no env vars</span>';

        const infoDiv = document.createElement('div');
        infoDiv.style.display = 'flex';
        infoDiv.style.flexDirection = 'column';
        infoDiv.style.gap = '2px';
        infoDiv.style.minWidth = '0';
        infoDiv.style.flex = '1';
        infoDiv.innerHTML = `
            <div style="font-weight:600; font-size:12px; color:var(--fg);">${escapeHTML(String(server.mount_path || server.name || ''))}</div>
            <div style="font-family:var(--font-mono, monospace); font-size:10px; color:var(--dim); overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">GET ${escapeHTML(String(server.sse_path))}</div>
            <div>${envHTML}</div>`;

        const badge = document.createElement('span');
        badge.className = 'dim';
        badge.style.fontSize = '10px';
        badge.style.whiteSpace = 'nowrap';
        badge.setAttribute('data-mcp-mount', String(server.mount_path || server.name || ''));

        const fetchBtn = document.createElement('button');
        fetchBtn.type = 'button';
        fetchBtn.className = 'btn-confirm primary';
        fetchBtn.style.cssText = 'padding:3px 10px; font-size:11px; flex:0 0 auto;';
        fetchBtn.textContent = 'Fetch';
        fetchBtn.title = `Fetch tools from ${server.sse_path} and name the bundle "${server.mount_path || server.name}"`;
        fetchBtn.addEventListener('click', async () => {
            const urlInput = document.getElementById('mcp-server-url') || document.getElementById('newtool-mcp-url');
            const bundleNameInput = document.getElementById('mcp-bundle-name') || document.getElementById('newtool-mcp-bundle-name');
            const sseUrl = window.location.origin + server.sse_path;
            if (urlInput) urlInput.value = sseUrl;
            const name = sanitizeToolName(server.mount_path || server.name || '');
            if (bundleNameInput && name) bundleNameInput.value = name;
            try {
                window.lsSafeSet('mcp_last_url', sseUrl);
                window.lsSafeSet('mcp_last_server', String(server.mount_path || server.name || ''));
            } catch (e) { /* ignore */ }
            mcpActiveServer = server;
            mcpBundleOverwriteArmed = { name: '', at: 0 };
            await fetchMcpToolsFrom(sseUrl);
        });

        const restartBtn = document.createElement('button');
        restartBtn.type = 'button';
        restartBtn.className = 'btn-confirm';
        restartBtn.style.cssText = 'padding:3px 8px; font-size:11px; flex:0 0 auto;';
        restartBtn.textContent = 'Restart MCP';
        restartBtn.title = 'Terminate cached MCP child processes. The next Fetch or tool call starts a new process; YAML is not reloaded.';
        restartBtn.addEventListener('click', async () => {
            restartBtn.disabled = true;
            restartBtn.textContent = 'Restarting…';
            setMcpStatus('Restarting MCP child processes…');
            try {
                // Derive the route from the advertised relative SSE path, not from
                // untrusted display text. Static builds have no advertised rows.
                const restartPath = String(server.sse_path).replace(/\/sse$/, '/restart');
                const response = await fetch(restartPath, { method: 'POST', cache: 'no-store' });
                if (!response.ok) throw new Error('HTTP ' + response.status);
                const result = await response.json();
                if (!result || result.restarted !== true) throw new Error('Invalid restart response');

                const activeMount = mcpActiveServer && String(mcpActiveServer.mount_path || mcpActiveServer.name || '');
                const restartedMount = String(server.mount_path || server.name || '');
                if (activeMount === restartedMount) {
                    mcpFetchedTools = [];
                    const toolsContainer = document.getElementById('mcp-tools-container') || document.getElementById('newtool-mcp-tools-container');
                    if (toolsContainer) toolsContainer.style.display = 'none';
                }
                setMcpStatus(`${restartedMount} MCP processes restarted. Fetch again or invoke a tool to start a fresh process.`, 'var(--green)');
            } catch (e) {
                setMcpStatus(`Failed to restart ${server.mount_path || server.name || 'MCP server'}: ${e.message}`, 'var(--red)');
            } finally {
                restartBtn.disabled = false;
                restartBtn.textContent = 'Restart MCP';
            }
        });

        row.appendChild(infoDiv);
        row.appendChild(badge);
        row.appendChild(fetchBtn);
        row.appendChild(restartBtn);
        listEl.appendChild(row);
    }
    refreshMcpServerBadges();
}

// --- AST_EXPORTS_START ---
window.sanitizeToolName = sanitizeToolName;
window.deriveBundleName = deriveBundleName;
window.mountPathFromSseUrl = mountPathFromSseUrl;
window.envDefsFromServer = envDefsFromServer;
window.absoluteUrlFromPage = absoluteUrlFromPage;
window.fetchMcpToolsFrom = fetchMcpToolsFrom;
window.renderMcpServersList = renderMcpServersList;
window.refreshMcpServerBadges = refreshMcpServerBadges;
// --- AST_EXPORTS_END ---

function generateMcpBundleJs(tools, url, bundleName, envDefs) {
    const enumNames = tools.map(t => t.name);
    const descLines = ["Provides multiplexed access to the following MCP capabilities:"];
    
    for (const t of tools) {
        descLines.push(`\n--- Tool: ${t.name} ---`);
        if (t.description) descLines.push(`Description: ${t.description}`);
        if (t.inputSchema) descLines.push(`Arguments Schema: ${JSON.stringify(t.inputSchema)}`);
    }
    const fullDesc = descLines.join('\n');
    // envDefs: [{ key, type }] naming the variables declared in the server's
    // --stdio-mcp-cfg 'env' map. They become per-workspace TOOL_META.settings
    // (text/boolean), edited in Settings -> Security & Tools and sent to the server
    // as ?env.KEY=value on the SSE connection. Blank = keep the YAML default.
    const cleanEnvDefs = (Array.isArray(envDefs) ? envDefs : [])
        .filter(d => d && typeof d.key === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(d.key))
        .map(d => ({ key: d.key, type: d.type === 'boolean' ? 'boolean' : 'text' }));
    // A 'boolean' TOOL_META.setting normalises its default to !!raw.default (see
    // normalizeToolSetting), so an untouched switch would resolve to false and silently
    // override a YAML 'True'. Boolean env vars therefore get a tri-state select whose
    // first option means "don't send anything"; string vars are a text field where blank
    // means the same thing. (Server env *values* are never sent to the browser, so the
    // real default can't be mirrored here.)
    const BOOL_DEFAULT_OPT = '(server default)';
    const settingDefs = cleanEnvDefs.map(d => (d.type === 'boolean')
        ? {
            key: d.key,
            label: d.key,
            type: 'select',
            options: [BOOL_DEFAULT_OPT, 'true', 'false'],
            default: BOOL_DEFAULT_OPT,
            description: `MCP env override for ${d.key} — keep "${BOOL_DEFAULT_OPT}" to use the server's value`
        }
        : {
            key: d.key,
            label: d.key,
            type: 'text',
            default: '',
            description: `MCP env override for ${d.key} (server default applies if left blank)`
        });
    // The emitted code runs in a Web Worker (no `window`, and `self.location` is a blob:
    // URL), so every URL it needs is resolved to absolute HERE, on the main thread.
    const sseUrlAbs = absoluteUrlFromPage(url);
    let mcpOriginAbs = '';
    try { mcpOriginAbs = new URL(sseUrlAbs).origin; } catch (e) { mcpOriginAbs = ''; }
    const envNames = cleanEnvDefs.map(d => d.key).join(', ');
    const settingsField = settingDefs.length ? `,\n    settings: ${JSON.stringify(settingDefs)}` : '';
    const envHeader = envNames ? `// env: ${envNames} (per-workspace overrides — edit in Settings -> Security & Tools)\n` : '';
    const descWithEnv = envNames
        ? (fullDesc + `\n\nEnv overrides (per-workspace tool settings, sent as ?env.KEY=value on the MCP SSE connection): ${envNames}.`)
        : fullDesc;
    
    return `${envHeader}// Auto-generated Ion tool bundle for MCP capabilities at ${sseUrlAbs}
const TOOL_META = {
    name: ${JSON.stringify(bundleName)},
    description: ${JSON.stringify(descWithEnv)},
    parameters: {
        type: "object",
        properties: {
            tool_name: {
                type: "string",
                enum: ${JSON.stringify(enumNames)},
                description: "The specific MCP tool to call."
            },
            tool_args: {
                type: "object",
                description: "An object containing the arguments required by the specified tool.",
                additionalProperties: true
            }
        },
        required: ["tool_name"]
    },
    modes: ["plan", "ask", "code"],
    permission: "ask",
    toolBox: 1${settingsField}
};

const ENV_DEFS = ${JSON.stringify(cleanEnvDefs)};

async function handler(args, api) {
    const updateStatus = (msg) => {
        if (typeof api?.setHeaderMsg === 'function') api.setHeaderMsg(msg);
    };
    
    // Both baked absolute at creation time: this bundle runs in a Web Worker (no browser
    // page globals, and self.location is a blob: URL), and api.httpPost rejects relative URLs.
    const mcpUrl = ${JSON.stringify(sseUrlAbs)};
    const mcpOrigin = ${JSON.stringify(mcpOriginAbs)};
    const toolName = args.tool_name;
    
    if (!toolName) {
        return "ERROR: tool_name is required.";
    }
    
    const toolArgs = args.tool_args || {};

    updateStatus("Connecting to " + toolName + " via MCP...");

    // Browser env overrides ride on the SSE GET query string (the server spawns the
    // stdio subprocess inside that GET, and EventSource cannot set headers). Only keys
    // declared in the server config survive; the proxy rejects the rest by name.
    return (async () => {
    const qp = new URLSearchParams();
    for (const d of ENV_DEFS) {
        let v;
        try {
            v = (typeof api?.getSetting === 'function') ? await api.getSetting(d.key) : undefined;
        } catch (e) { v = undefined; }
        if (v === undefined || v === null) continue;
        const s = String(v).trim();
        if (!s) continue;
        if (d.type === 'boolean') {
            // Anything other than an explicit true/false (e.g. the "(server default)"
            // option) means: send nothing and let the server config apply.
            const low = s.toLowerCase();
            if (low !== 'true' && low !== 'false') continue;
            qp.set('env.' + d.key, low);
        } else {
            qp.set('env.' + d.key, s);
        }
    }
    const qs = qp.toString();
    const sseUrl = mcpUrl + (qs ? (mcpUrl.indexOf('?') === -1 ? '?' : '&') + qs : '');

    return new Promise((resolve) => {
        let es;
        try {
            es = new EventSource(sseUrl);
        } catch (err) {
            return resolve("ERROR: Failed to instantiate EventSource: " + err.message);
        }

        let messageId = Date.now();
        let timeoutTimer = setTimeout(() => {
            if (es) es.close();
            resolve("ERROR: MCP request timed out after 60 seconds.");
        }, 60000);

        const cleanup = () => {
            clearTimeout(timeoutTimer);
            if (es) es.close();
        };

        es.onerror = () => {
            cleanup();
            resolve("ERROR: EventSource error. Could not connect or lost connection to MCP server at " + mcpUrl);
        };

        let targetUrl = "";

        es.addEventListener("endpoint", async (event) => {
            const postEndpoint = event.data;
            targetUrl = postEndpoint;
            if (targetUrl.startsWith('/')) {
                targetUrl = mcpOrigin + targetUrl;
            } else if (!targetUrl.startsWith('http')) {
                targetUrl = mcpOrigin + '/' + targetUrl;
            }

            const initPayload = {
                jsonrpc: "2.0",
                id: messageId,
                method: "initialize",
                params: {
                    protocolVersion: "2024-11-05",
                    capabilities: {},
                    clientInfo: { name: "ion-bundled-tool", version: "1.0.0" }
                }
            };

            try {
                const res = await api.httpPost(targetUrl, {
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify(initPayload),
                    timeoutMs: 10000
                });
                if (res.error || !res.ok) {
                    cleanup();
                    resolve("ERROR: Init HTTP POST failed: " + (res.error || res.status));
                }
            } catch (e) {
                cleanup();
                resolve("ERROR: Init POST exception: " + e.message);
            }
        });

        es.onmessage = async (event) => {
            try {
                const data = JSON.parse(event.data);
                
                if (data.jsonrpc === "2.0" && data.id === messageId) {
                    if (data.error) {
                        cleanup();
                        return resolve("MCP Init Error: " + (data.error.message || JSON.stringify(data.error)));
                    }

                    await api.httpPost(targetUrl, {
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
                        timeoutMs: 10000
                    });

                    const callPayload = {
                        jsonrpc: "2.0",
                        id: messageId + 1,
                        method: "tools/call",
                        params: {
                            name: toolName,
                            arguments: toolArgs
                        }
                    };
                    
                    const res = await api.httpPost(targetUrl, {
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify(callPayload),
                        timeoutMs: 50000
                    });
                    
                    if (res.error || !res.ok) {
                        cleanup();
                        resolve("ERROR: Call HTTP POST failed: " + (res.error || res.status));
                    }
                }
                else if (data.jsonrpc === "2.0" && data.id === (messageId + 1)) {
                    cleanup();
                    if (data.error) {
                        return resolve("MCP Server Error: " + (data.error.message || JSON.stringify(data.error)));
                    }
                    
                    const contentList = data.result?.content || [];
                    let hasError = data.result?.isError || false;
                    
                    let outputText = "";
                    let html = '<div style="padding: 10px; font-family: var(--font-mono); font-size: 12px; max-height: 400px; overflow-y: auto;">';
                    html += '<div style="color: var(--dim); margin-bottom: 8px; font-weight: 600;">Tool Executed: <span style="color: var(--fg);">' + toolName + '</span></div>';
                    
                    for (const item of contentList) {
                        if (item.type === "text") {
                            outputText += item.text + "\\n";
                            const escaped = item.text.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
                            html += '<div style="white-space: pre-wrap; padding: 6px; background: var(--bg-input); border: 1px solid var(--border); border-radius: 4px; margin-bottom: 8px; color: ' + (hasError ? 'var(--red)' : 'var(--fg)') + ';">' + escaped + '</div>';
                        } else if (item.type === "image") {
                            outputText += "[Image Data returned]\\n";
                            html += '<div style="color: var(--dim); font-style: italic;">[Image response hidden]</div>';
                        } else if (item.type === "resource") {
                            outputText += "[Resource: " + item.resource?.uri + "]\\n" + (item.resource?.text || '') + "\\n";
                        }
                    }
                    html += '</div>';
                    
                    await api.showUI(html);
                    resolve({
                        output: outputText.trim() || "(Empty response from tool)",
                        summary: "MCP: " + toolName + (hasError ? ' (Error)' : ' (Success)')
                    });
                }
            } catch(e) {}
        };
    });
    })();
}
`;
}

document.addEventListener('DOMContentLoaded', () => {
    const locInput = document.getElementById('newtool-browse-location');
    const locResetBtn = document.getElementById('newtool-browse-location-reset');
    const browseRefreshBtn = document.getElementById('newtool-browse-refresh');
    const browseSearchInput = document.getElementById('newtool-browse-search');

    if (locInput) {
        locInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                const val = locInput.value.trim() || (typeof DEFAULT_TOOLS_SOURCE !== 'undefined' ? DEFAULT_TOOLS_SOURCE : '/api/jsutils');
                window.lsSafeSet('tools_browse_location', val);
                if (typeof loadGithubToolsList === 'function') loadGithubToolsList(true);
            }
        });
        locInput.addEventListener('change', () => {
            const val = locInput.value.trim() || (typeof DEFAULT_TOOLS_SOURCE !== 'undefined' ? DEFAULT_TOOLS_SOURCE : '/api/jsutils');
            window.lsSafeSet('tools_browse_location', val);
        });
    }

    if (locResetBtn) {
        locResetBtn.addEventListener('click', () => {
            const def = (typeof DEFAULT_TOOLS_SOURCE !== 'undefined' ? DEFAULT_TOOLS_SOURCE : '/api/jsutils');
            if (locInput) locInput.value = def;
            window.lsSafeSet('tools_browse_location', def);
            if (typeof loadGithubToolsList === 'function') loadGithubToolsList(true);
        });
    }

    if (browseRefreshBtn) {
        browseRefreshBtn.addEventListener('click', () => {
            if (locInput) {
                const val = locInput.value.trim() || (typeof DEFAULT_TOOLS_SOURCE !== 'undefined' ? DEFAULT_TOOLS_SOURCE : '/api/jsutils');
                window.lsSafeSet('tools_browse_location', val);
            }
            if (typeof loadGithubToolsList === 'function') loadGithubToolsList(true);
        });
    }

    if (browseSearchInput) {
        browseSearchInput.addEventListener('input', () => {
            if (typeof renderGithubToolsList === 'function') renderGithubToolsList();
        });
    }

    const connectBtn = document.getElementById('mcp-server-connect') || document.getElementById('newtool-mcp-connect');
    const urlInput = document.getElementById('mcp-server-url') || document.getElementById('newtool-mcp-url');
    const statusEl = document.getElementById('mcp-server-status') || document.getElementById('newtool-mcp-status');
    const toolsContainer = document.getElementById('mcp-tools-container') || document.getElementById('newtool-mcp-tools-container');
    const toolsList = document.getElementById('mcp-tools-list') || document.getElementById('newtool-mcp-tools-list');
    const createBtn = document.getElementById('mcp-create-bundle') || document.getElementById('newtool-create-mcp');
    const bundleNameInput = document.getElementById('mcp-bundle-name') || document.getElementById('newtool-mcp-bundle-name');

    if (connectBtn) {
        connectBtn.addEventListener('click', async () => {
            // Same routine the advertised-server rows use. A hand-typed URL is still
            // authoritative, but attribute it to a config server when it matches one
            // so the generated bundle can expose that server's env vars as settings.
            const typed = urlInput ? urlInput.value.trim() : '';
            mcpActiveServer = findServerForUrl(mcpAdvertisedServers, typed);
            await fetchMcpToolsFrom(typed);
        });
    }

    const serversRefreshBtn = document.getElementById('mcp-servers-refresh');
    if (serversRefreshBtn) {
        serversRefreshBtn.addEventListener('click', async () => {
            if (typeof window.getServerInfo === 'function') {
                try { await window.getServerInfo({ force: true }); } catch (e) { /* handled inside */ }
            }
            if (typeof renderMcpServersList === 'function') await renderMcpServersList();
        });
    }

    if (createBtn) {
        createBtn.addEventListener('click', async () => {
            if (!toolsList) return;
            const checkboxes = Array.from(toolsList.querySelectorAll('input[type="checkbox"]:checked'));
            if (checkboxes.length === 0) {
                if (statusEl) {
                    statusEl.textContent = "Please select at least one tool to bundle.";
                    statusEl.style.color = 'var(--red)';
                } else if (typeof newToolShowError === 'function') {
                    newToolShowError("Please select at least one tool to bundle.");
                }
                return;
            }
            
            const selectedTools = checkboxes.map(cb => mcpFetchedTools[parseInt(cb.value)]);
            const url = (urlInput ? urlInput.value.trim() : '');
            // Bundle name defaults to the server's mount path so the tool name and the
            // mount point match; a name the user typed always wins.
            const bundleName = sanitizeToolName(
                (bundleNameInput && bundleNameInput.value.trim())
                || deriveBundleName(url, (mcpActiveServer && mcpActiveServer.mount_path) || localStorage.getItem('mcp_last_server'))
            );
            if (bundleNameInput) bundleNameInput.value = bundleName;
            if (!mcpActiveServer) mcpActiveServer = findServerForUrl(mcpAdvertisedServers, url);
            const envDefs = envDefsFromServer(mcpActiveServer);
            
            // createToolFile refuses duplicates, so re-bundling the same mount needs an
            // explicit second click (replace) instead of failing silently.
            const alreadyExists = !!(window.toolRegistry && window.toolRegistry[bundleName]);
            if (alreadyExists) {
                const armedRecently = mcpBundleOverwriteArmed.name === bundleName
                    && (Date.now() - mcpBundleOverwriteArmed.at) < 5000;
                if (!armedRecently) {
                    mcpBundleOverwriteArmed = { name: bundleName, at: Date.now() };
                    const msg = `Bundle "${bundleName}" already exists — click again to overwrite.`;
                    if (statusEl) {
                        statusEl.textContent = msg;
                        statusEl.style.color = 'var(--yellow)';
                    } else if (typeof showToast === 'function') {
                        showToast(msg, 'info');
                    }
                    return;
                }
                try {
                    if (typeof window.deleteToolFile !== 'function') throw new Error('tool removal unavailable');
                    await window.deleteToolFile(bundleName);
                } catch (e) {
                    const msg = `Could not replace "${bundleName}": ` + (e && e.message ? e.message : String(e));
                    if (statusEl) {
                        statusEl.textContent = msg;
                        statusEl.style.color = 'var(--red)';
                    }
                    return;
                }
                mcpBundleOverwriteArmed = { name: '', at: 0 };
            } else {
                mcpBundleOverwriteArmed = { name: '', at: 0 };
            }
            
            const jsSource = generateMcpBundleJs(selectedTools, url, bundleName, envDefs);
            
            const res = createToolFile(bundleName, jsSource);
            if (!res.ok) {
                if (statusEl) {
                    statusEl.textContent = res.error;
                    statusEl.style.color = 'var(--red)';
                } else if (typeof newToolShowError === 'function') {
                    newToolShowError(res.error);
                }
            } else {
                if (statusEl) {
                    statusEl.textContent = `Created tool bundle "${bundleName}" successfully.`;
                    statusEl.style.color = 'var(--green)';
                }
                if (typeof showToast === 'function') {
                    showToast(`Created tool bundle "${bundleName}" — configure it below.`, 'success');
                }
                if (typeof renderToolsList === 'function') renderToolsList();
                if (typeof renderExplorerTree === 'function') renderExplorerTree();
                if (typeof refreshMcpServerBadges === 'function') refreshMcpServerBadges();
                if (typeof window.openToolDetail === 'function') window.openToolDetail(res.name || bundleName);
            }
        });
    }
});
