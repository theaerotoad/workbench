// --- closeModelSelect.js ---
function closeModelSelect() {
    _modelSelectState.visible = false;
    modelSelectBtn.classList.remove('open');
    modelSelectDropdown.style.display = 'none';
    modelSelectOverlay.style.display = 'none';
}

// --- AST_EXPORTS_START ---
window.closeModelSelect = closeModelSelect;
// --- AST_EXPORTS_END ---

// --- closeModelsModal.js ---
function closeModelsModal() {
    if (typeof window.closeSettingsModal === 'function') {
        window.closeSettingsModal();
    } else {
        const overlay = document.getElementById('settings-modal-overlay') || document.getElementById('models-modal-overlay');
        if (overlay) overlay.style.display = 'none';
    }
}

// --- AST_EXPORTS_START ---
window.closeModelsModal = closeModelsModal;
// --- AST_EXPORTS_END ---

// --- commitModelsChange.js ---
// Persists MODEL_PROVIDERS and refreshes the dropdown and explorer.
function commitModelsChange() {
    saveModels();
    renderModelDropdown();
    renderExplorerTree();
}

// --- AST_EXPORTS_START ---
window.commitModelsChange = commitModelsChange;
// --- AST_EXPORTS_END ---

// --- fetchModelsForPicker.js ---
async function fetchModelsForPicker() {
    const { modelInfo } = _modelPickerState;

    let apiUrl = modelInfo ? modelInfo.url : '';
    let apiKey = modelInfo ? modelInfo.key : '';

    if (!apiUrl) {
        _modelPickerState.loading = false;
        _modelPickerState.error = 'No API URL configured for this model';
        renderModelPickerList();
        return;
    }

    if (!apiUrl.endsWith('/models') && !apiUrl.endsWith('/v1/models')) {
        apiUrl = apiUrl.replace(/\/$/, '') + '/models';
    }

    try {
        const headers = {};
        if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
        
        const targetUrl = apiUrl;
        const reqUrl = _modelPickerState.modelInfo?.useProxy ? '/proxy' : targetUrl;
        if (_modelPickerState.modelInfo?.useProxy) headers['x-proxy-target'] = targetUrl;
        
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 5000);
        const resp = await fetch(reqUrl, { headers, signal: controller.signal });
        clearTimeout(timer);
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const json = await resp.json();
        const list = Array.isArray(json.data) ? json.data : (Array.isArray(json.models) ? json.models : []);
        _modelPickerState.apiModels = list.map(m => ({
            id: m.id || m.name || '',
            name: m.name || m.id || ''
        }));
        _modelPickerState.loading = false;
        _modelPickerState.error = null;
    } catch (e) {
        _modelPickerState.loading = false;
        _modelPickerState.error = `Failed to fetch: ${e.message}`;
    }
    renderModelPickerList();
}

// --- AST_EXPORTS_START ---
window.fetchModelsForPicker = fetchModelsForPicker;
// --- AST_EXPORTS_END ---

// --- findModelInfoForLine.js ---
// Finds url/key for the model under the cursor via its parent provider; handles compact and multi-line models.
function findModelInfoForLine(filepath, targetLine) {
    if (!filepath || !filepath.endsWith('models.json')) return null;
    if (!monacoEditor) return null;

    const model = monacoEditor.getModel();
    if (!model) return null;

    const lineCount = model.getLineCount();
    const lineText = (n) => model.getLineContent(n);

    // Stack of object frames open strictly BEFORE targetLine.
    const stack = [];
    for (let line = 1; line < targetLine; line++) {
        const noStrings = lineText(line).replace(/"[^"]*"/g, '""');
        for (const ch of noStrings) {
            if (ch === '{') stack.push({ startLine: line });
            else if (ch === '}') stack.pop();
        }
    }

    const targetNoStrings = lineText(targetLine).replace(/"[^"]*"/g, '""');
    let localDepth = 0;
    let sawSelfContained = false;
    for (const ch of targetNoStrings) {
        if (ch === '{') {
            localDepth++;
        } else if (ch === '}') {
            localDepth--;
            if (localDepth === 0) sawSelfContained = true;
        }
    }
    const opensUnclosed = localDepth > 0;

    const readObjectContent = (frame) => {
        let depth = 0;
        let endLine = frame.startLine;
        for (let line = frame.startLine; line <= lineCount; line++) {
            const noStrings = lineText(line).replace(/"[^"]*"/g, '""');
            for (const ch of noStrings) {
                if (ch === '{') depth++;
                else if (ch === '}') { depth--; if (depth === 0) { endLine = line; break; } }
            }
            if (depth === 0 && endLine === line) break;
        }
        let content = '';
        for (let line = frame.startLine; line <= endLine; line++) content += lineText(line) + '\n';
        return content;
    };

    let modelContent, providerFrame;

    if (opensUnclosed) {
        // A model object starts here and continues onto later lines.
        const modelFrame = { startLine: targetLine };
        providerFrame = stack.length ? stack[stack.length - 1] : modelFrame;
        modelContent = readObjectContent(modelFrame);
    } else if (sawSelfContained) {
        // A complete {..} on this line (compact model); the enclosing object is the provider.
        if (!stack.length) return null;
        providerFrame = stack[stack.length - 1];
        modelContent = lineText(targetLine);
    } else {
        // No braces on this line: we're inside an already-open object.
        if (!stack.length) return null;
        const modelFrame = stack[stack.length - 1];
        providerFrame = stack.length >= 2 ? stack[stack.length - 2] : modelFrame;
        modelContent = readObjectContent(modelFrame);
    }

    const providerContent = readObjectContent(providerFrame);
    const nameMatch = modelContent.match(/"name"\s*:\s*"([^"]+)"/);
    const urlMatch = providerContent.match(/"url"\s*:\s*"([^"]+)"/);
    const keyMatch = providerContent.match(/"key"\s*:\s*"([^"]*)"/);
    const proxyMatch = providerContent.match(/"useProxy"\s*:\s*(true|false)/);

    return {
        label: nameMatch ? nameMatch[1] : null,
        url: urlMatch ? urlMatch[1] : null,
        key: keyMatch ? keyMatch[1] : '',
        useProxy: proxyMatch ? proxyMatch[1] === 'true' : false
    };
}

// --- AST_EXPORTS_START ---
window.findModelInfoForLine = findModelInfoForLine;
// --- AST_EXPORTS_END ---

// --- getModelEntriesFiltered.js ---
function getModelEntriesFiltered() {
    const filter = (_modelSelectState.filter || '').toLowerCase();
    return getAllModelEntries()
        .filter(e => !filter || (e.displayName || e.name).toLowerCase().includes(filter) || e.providerName.toLowerCase().includes(filter));
}

// --- AST_EXPORTS_START ---
window.getModelEntriesFiltered = getModelEntriesFiltered;
// --- AST_EXPORTS_END ---

// --- getModelValueEndPosition.js ---
function getModelValueEndPosition(lineContent) {
    const quotedRegex = /("name"\s*:\s*"[^"]*)"/;
    let match = quotedRegex.exec(lineContent);
    if (match) {
        return match.index + match[0].length + 1;
    }

    const unquotedRegex = /("name"\s*:\s*)([^\s,}\]]+)/;
    match = unquotedRegex.exec(lineContent);
    if (match) {
        const valueStart = match.index + match[1].length;
        return valueStart + match[2].length + 1;
    }

    return null;
}

// --- AST_EXPORTS_START ---
window.getModelValueEndPosition = getModelValueEndPosition;
// --- AST_EXPORTS_END ---

// --- getModelValueFromLine.js ---
function getModelValueFromLine(lineContent) {
    const quotedRegex = /"name"\s*:\s*"([^"]*)"/;
    let match = quotedRegex.exec(lineContent);
    if (match) return match[1];

    const unquotedRegex = /"name"\s*:\s*([^\s,}\]]+)/;
    match = unquotedRegex.exec(lineContent);
    if (match) return match[1];

    return '';
}

// --- AST_EXPORTS_START ---
window.getModelValueFromLine = getModelValueFromLine;
// --- AST_EXPORTS_END ---

// --- hideModelPicker.js ---
function hideModelPicker() {
    _modelPickerState.visible = false;
    modelPickerDropdown.style.display = 'none';
    modelPickerOverlay.style.display = 'none';
    modelPickerSearch.value = '';
}

// --- AST_EXPORTS_START ---
window.hideModelPicker = hideModelPicker;
// --- AST_EXPORTS_END ---

// --- hideModelPickerWidget.js ---
function hideModelPickerWidget() {
    if (_modelPickerWidget && monacoEditor) {
        monacoEditor.removeContentWidget(_modelPickerWidget);
        _modelPickerWidget = null;
    }
}

// --- AST_EXPORTS_START ---
window.hideModelPickerWidget = hideModelPickerWidget;
// --- AST_EXPORTS_END ---

// --- mmNewProvider.js ---
function mmNewProvider() {
    return { id: newModelUuid(), provider: 'New Provider', url: '', key: '', useProxy: false, defaults: {}, models: [{ name: '', uuid: newModelUuid(), type: 'llm', context_window: DEFAULT_CONTEXT_WINDOW, vision: false, params: { context_window: DEFAULT_CONTEXT_WINDOW, vision: false } }] };
}

// --- Model registry UI state (D1) ---
let _mmUiState = { filterType: 'all', filterProvider: 'all', search: '', editingPi: -1, editingMi: -1, editingProvider: false, rolesOpen: false };
// Default Roles fold: assigned roles as removable chips (role + model), plus
// one "Assign Default…" picker listing every role and its type-compatible
// models, grouped by role. Picking an option assigns that model to that role.
function _mmDefaultRolesHtml() {
    const entries = getAllModelEntries();
    const chips = MODEL_ROLES.map(r => {
        const assigned = getDefaultModel(r.key);
        if (!assigned) return '';
        return `<span class="mm-default-chip">${escapeHTML(r.label)}: ${escapeHTML(assigned.displayName || assigned.name)} · ${escapeHTML(assigned.providerName)}<button type="button" class="mm-default-chip-x" data-unassign-role="${r.key}" title="Unset ${escapeHTML(r.label)}"><span class="icon">close</span></button></span>`;
    }).join('');
    const groups = MODEL_ROLES.map(r => {
        const assigned = getDefaultModel(r.key);
        const eligible = entries.filter(e => r.allowedTypes.includes(e.type));
        if (!eligible.length) return '';
        const opts = eligible.map(e => `<option value="${escapeHTML(r.key + ':' + e.uuid)}">${escapeHTML(e.displayName || e.name)} · ${escapeHTML(e.providerName)}${assigned && assigned.uuid === e.uuid ? ' ✓' : ''}</option>`).join('');
        return `<optgroup label="${escapeHTML(r.label)}">${opts}</optgroup>`;
    }).join('');
    const picker = groups
        ? `<select class="s-input mm-assign-default-select" aria-label="Assign default role"><option value="">Assign Default…</option>${groups}</select>`
        : '<span class="mm-defaults-none">No compatible models</span>';
    return `<div class="mm-defaults-line">${chips}${picker}</div>`;
}

// Subtle per-model default assignment: assigned roles as removable chips, plus
// one "Make Default…" menu listing only roles this model type is eligible for.
function _mmMakeDefaultHtml(m) {
    const assigned = MODEL_ROLES.filter(r => MODEL_DEFAULTS[r.key] && String(MODEL_DEFAULTS[r.key]).toLowerCase() === String(m.uuid || '').toLowerCase());
    const eligible = MODEL_ROLES.filter(r => r.allowedTypes.includes(m.type || 'llm') && !assigned.some(a => a.key === r.key));
    const chips = assigned.map(r => `<span class="mm-default-chip">${escapeHTML(r.label)}<button type="button" class="mm-default-chip-x" data-unassign="${r.key}" title="Unset ${escapeHTML(r.label)}"><span class="icon">close</span></button></span>`).join('');
    const menu = eligible.length ? `<select class="s-input mm-make-default-select"><option value="">Make Default…</option>${eligible.map(r => `<option value="${r.key}">${escapeHTML(r.label)}</option>`).join('')}</select>` : '';
    // Only say there are no roles when this model has none assigned and none
    // left to assign; a fully-assigned type just shows its chips.
    const fallback = (!chips && !menu) ? '<span class="mm-defaults-none">No default roles for this type</span>' : '';
    return `<div class="mm-defaults-line">${chips}${menu}${fallback}</div>`;
}
function _mmRekeySelection(oldProvider, oldName, newProvider, newName) {
    const oldKey = `${oldProvider}::${oldName}`, newKey = `${newProvider}::${newName}`;
    try {
        if (localStorage.getItem('selected_model') === oldKey) window.lsSafeSet('selected_model', newKey);
        if (typeof rootHandle !== 'undefined' && rootHandle && rootHandle.isWebDAV && typeof wsStorageName === 'function') {
            const wsKey = wsStorageName(rootHandle);
            if (wsKey && localStorage.getItem(`selected_model_${wsKey}`) === oldKey) window.lsSafeSet(`selected_model_${wsKey}`, newKey);
        }
    } catch (_) {}
    if (typeof state !== 'undefined' && state && state.sessions) {
        Object.values(state.sessions).forEach(s => { if (s && s.selectedModel && s.selectedModel.providerName === oldProvider && s.selectedModel.modelName === oldName) s.selectedModel = { providerName: newProvider, modelName: newName }; });
    }
}
function _mmClearSelectionFor(oldProvider, oldName) {
    const oldKey = `${oldProvider}::${oldName}`;
    try {
        if (localStorage.getItem('selected_model') === oldKey) localStorage.removeItem('selected_model');
        if (typeof rootHandle !== 'undefined' && rootHandle && rootHandle.isWebDAV && typeof wsStorageName === 'function') {
            const wsKey = wsStorageName(rootHandle);
            if (wsKey && localStorage.getItem(`selected_model_${wsKey}`) === oldKey) localStorage.removeItem(`selected_model_${wsKey}`);
        }
    } catch (_) {}
    if (typeof state !== 'undefined' && state && state.sessions) {
        Object.values(state.sessions).forEach(s => { if (s && s.selectedModel && s.selectedModel.providerName === oldProvider && s.selectedModel.modelName === oldName) delete s.selectedModel; });
    }
}

// --- AST_EXPORTS_START ---
window.mmNewProvider = mmNewProvider;
// --- AST_EXPORTS_END ---

// --- openModelSelect.js ---
function openModelSelect() {
    _modelSelectState.visible = true;
    _modelSelectState.filter = '';
    if (typeof ensureModelAndUISynced === 'function') ensureModelAndUISynced();
    const entries = getAllModelEntries();
    const sel = getSelectedModelKey();
    const currentIdx = sel ? entries.findIndex(e => e.providerName === sel.providerName && e.name === sel.modelName) : -1;
    _modelSelectState.selectedIdx = currentIdx >= 0 ? currentIdx : 0;
    modelSelectBtn.classList.add('open');
    modelSelectDropdown.style.display = 'flex';
    modelSelectOverlay.style.display = 'block';
    modelSelectSearch.value = '';
    renderModelSelectList();
    setTimeout(() => modelSelectSearch.focus(), 0);
}

// --- AST_EXPORTS_START ---
window.openModelSelect = openModelSelect;
// --- AST_EXPORTS_END ---

// --- openEffortSelect.js ---
function openEffortSelect() {
    _effortSelectState.visible = true;
    const { options } = getEffortOptions();
    const current = (typeof getReasoningEffort === 'function') ? getReasoningEffort() : 'Default';
    const currentIdx = options.findIndex(o => o.value === current);
    _effortSelectState.selectedIdx = currentIdx >= 0 ? currentIdx : 0;
    effortSelectBtn.classList.add('open');
    effortSelectDropdown.style.display = 'flex';
    effortSelectOverlay.style.display = 'block';
    renderEffortSelectList();
}

// --- AST_EXPORTS_START ---
window.openEffortSelect = openEffortSelect;
// --- AST_EXPORTS_END ---

// --- closeEffortSelect.js ---
function closeEffortSelect() {
    _effortSelectState.visible = false;
    effortSelectBtn.classList.remove('open');
    effortSelectDropdown.style.display = 'none';
    effortSelectOverlay.style.display = 'none';
}

// --- AST_EXPORTS_START ---
window.closeEffortSelect = closeEffortSelect;
// --- AST_EXPORTS_END ---

// --- renderEffortSelectList.js ---
function renderEffortSelectList() {
    const { options, supported } = getEffortOptions();
    const current = (typeof getReasoningEffort === 'function') ? getReasoningEffort() : 'Default';
    _effortSelectState.selectedIdx = Math.min(_effortSelectState.selectedIdx, options.length - 1);
    const rows = options.map((o, i) => {
        const isCurrent = o.value === current;
        const isHighlighted = i === _effortSelectState.selectedIdx;
        const classes = ['esb-item'];
        if (isHighlighted) classes.push('highlighted');
        if (isCurrent) classes.push('current');
        if (!o.available) classes.push('disabled');
        let title = o.value === 'Default' ? 'Model default — no reasoning_effort sent' : `Sent as reasoning_effort: ${o.value.toLowerCase()}`;
        if (!o.available) title = `${title} — not supported by this model`;
        return `<div class="${classes.join(' ')}" data-value="${escapeHTML(o.value)}" data-available="${o.available}" title="${escapeHTML(title)}">
            <span class="esb-item-name">${escapeHTML(o.value)}</span>
            <span class="esb-item-check">${isCurrent ? '✓' : ''}</span>
        </div>`;
    }).join('');
    const footer = supported
        ? `<div class="esb-footer" title="Learned from the model's 'supported levels' error — click to clear">Supports: ${escapeHTML(supported.join(', '))} · clear</div>`
        : '';
    effortSelectList.innerHTML = rows + footer;
    effortSelectList.querySelectorAll('.esb-item').forEach(el => {
        el.addEventListener('click', () => {
            if (el.getAttribute('data-available') !== 'true') return;
            const value = el.getAttribute('data-value');
            selectEffort(value);
        });
    });
    const footerEl = effortSelectList.querySelector('.esb-footer');
    if (footerEl) {
        footerEl.addEventListener('click', () => {
            const info = getCurrentModelInfo();
            clearSupportedEfforts(info.providerName, info.model);
            renderEffortDropdown();
        });
    }
}

// --- AST_EXPORTS_START ---
window.renderEffortSelectList = renderEffortSelectList;
// --- AST_EXPORTS_END ---

// --- selectEffort.js ---
function selectEffort(value) {
    if (typeof setReasoningEffort === 'function') setReasoningEffort(value);
    closeEffortSelect();
}

// --- AST_EXPORTS_START ---
window.selectEffort = selectEffort;
// --- AST_EXPORTS_END ---

// --- openModelsModal.js ---
function openModelsModal(opts = {}) {
    _mmSelectedIdx = 0;
    const modalEl = typeof modelsModalEl !== 'undefined' && modelsModalEl ? modelsModalEl : document.getElementById('models-modal');
    if (modalEl) modalEl.classList.remove('mm-detail-open');

    if (typeof window.openSettingsModal === 'function') {
        const payload = typeof opts === 'string' ? { focusField: opts } : opts;
        window.openSettingsModal('models', payload);
    } else {
        renderModelsModal(typeof opts === 'string' ? opts : opts.focusField);
        const overlay = document.getElementById('settings-modal-overlay') || document.getElementById('models-modal-overlay');
        if (overlay) overlay.style.display = 'flex';
    }
}

// --- AST_EXPORTS_START ---
window.openModelsModal = openModelsModal;
// --- AST_EXPORTS_END ---

// --- renderModelPickerList.js ---
function renderModelPickerList() {
    const { apiModels, loading, error, filter, selectedIdx } = _modelPickerState;

    if (loading) {
        modelPickerList.innerHTML = `<div id="model-picker-loading"><span class="icon">progress_activity</span>Fetching models...</div>`;
        return;
    }
    if (error) {
        modelPickerList.innerHTML = `<div id="model-picker-error">${escapeHTML(error)}</div>`;
        return;
    }

    const q = filter.toLowerCase();
    const filtered = apiModels.filter(m => {
        const name = (m.id || m.name || '').toLowerCase();
        const created = m.created ? new Date(m.created * 1000).getFullYear().toString() : '';
        return name.includes(q) || created.includes(q);
    });

    if (filtered.length === 0) {
        modelPickerList.innerHTML = `<div class="model-picker-empty">No models found${filter ? ' for filter' : ''}</div>`;
        return;
    }

    _modelPickerState.selectedIdx = Math.min(selectedIdx, filtered.length - 1);

    modelPickerList.innerHTML = filtered.map((m, i) => {
        const name = m.id || m.name || 'unknown';
        const created = m.created ? new Date(m.created * 1000).getFullYear() : '';
        const meta = created ? `created ${created}` : '';
        return `<div class="model-picker-item${i === _modelPickerState.selectedIdx ? ' selected' : ''}" data-idx="${i}">
            <span class="model-picker-item-name">${escapeHTML(name)}</span>
            ${meta ? `<span class="model-picker-item-meta">${meta}</span>` : ''}
        </div>`;
    }).join('');

    modelPickerList.querySelectorAll('.model-picker-item').forEach(el => {
        el.addEventListener('click', () => {
            const idx = parseInt(el.dataset.idx, 10);
            selectModelFromPicker(filtered[idx]);
        });
    });
}

// --- AST_EXPORTS_START ---
window.renderModelPickerList = renderModelPickerList;
// --- AST_EXPORTS_END ---

// --- renderModelSelectList.js ---
function renderModelSelectList() {
    const entries = getModelEntriesFiltered();
    if (!entries.length) {
        modelSelectList.innerHTML = `<div class="msd-empty">No models found${_modelSelectState.filter ? ' for filter' : ''}</div>`;
        return;
    }
    const sel = getSelectedModelKey();
    _modelSelectState.selectedIdx = Math.min(_modelSelectState.selectedIdx, entries.length - 1);
    modelSelectList.innerHTML = entries.map((e, i) => {
        const isCurrent = sel && e.providerName === sel.providerName && e.name === sel.modelName;
        const isHighlighted = i === _modelSelectState.selectedIdx;
        const classes = ['msd-item'];
        if (isHighlighted) classes.push('highlighted');
        if (isCurrent) classes.push('current');
        const displayName = e.displayName || e.name;
        return `<div class="${classes.join(' ')}" data-idx="${i}" data-provider-name="${escapeHTML(e.providerName)}" data-model-name="${escapeHTML(e.name)}" title="${escapeHTML(e.name)} — ${escapeHTML(e.providerName)}">
            <span class="msd-item-name">${escapeHTML(displayName)}${isCurrent ? ' ✓' : ''}${e.vision ? ' <span class="icon msd-vision-icon" title="Supports vision (image input)">visibility</span>' : ''}</span>
            <span class="msd-item-provider">${escapeHTML(e.providerName)}</span>
        </div>`;
    }).join('');
    modelSelectList.querySelectorAll('.msd-item').forEach(el => {
        el.addEventListener('click', () => {
            const providerName = el.getAttribute('data-provider-name');
            const modelName = el.getAttribute('data-model-name');
            setSelectedModel(providerName, modelName);
            if (state.activeSessionId && state.sessions && state.sessions[state.activeSessionId]) {
                state.sessions[state.activeSessionId].selectedModel = { providerName, modelName };
                if (typeof saveSession === 'function') saveSession(state.activeSessionId);
            }
            closeModelSelect();
        });
    });
}

// --- AST_EXPORTS_START ---
window.renderModelSelectList = renderModelSelectList;
// --- AST_EXPORTS_END ---

// --- renderModelsModal.js ---
// Renders both panes; focusField optionally names an input to focus afterward.
function _mmGoBackToList() {
    _mmUiState.editingProvider = false;
    _mmUiState.editingPi = -1;
    _mmUiState.editingMi = -1;
    renderModelsModal();
}
function renderModelsModal(focusField) {
    const hasProviders = Array.isArray(MODEL_PROVIDERS) && MODEL_PROVIDERS.length > 0;
    if (hasProviders) {
        _mmSelectedIdx = Math.max(0, Math.min(_mmSelectedIdx, MODEL_PROVIDERS.length - 1));
    }
    window.modelsModalEl = (typeof modelsModalEl !== 'undefined' && modelsModalEl) || document.getElementById('models-modal');
    window.mmProviderListEl = (typeof mmProviderListEl !== 'undefined' && mmProviderListEl) || document.getElementById('mm-provider-list');
    window.mmDetailEl = (typeof mmDetailEl !== 'undefined' && mmDetailEl) || document.getElementById('mm-detail');
    if (!mmProviderListEl || !mmDetailEl) return;
    const addProvBtn = document.getElementById('mm-add-provider-btn');
    if (addProvBtn && !addProvBtn._hasClickListener) {
        addProvBtn._hasClickListener = true;
        addProvBtn.addEventListener('click', () => {
            MODEL_PROVIDERS.push(mmNewProvider());
            _mmSelectedIdx = MODEL_PROVIDERS.length - 1;
            _mmUiState.editingProvider = true;
            _mmUiState.editingPi = _mmSelectedIdx;
            _mmUiState.editingMi = -1;
            commitModelsChange();
            renderModelsModal('.mm-detail-title-input');
        });
    }
    mmProviderListEl.innerHTML = !hasProviders
        ? `<span class="mm-empty">No providers yet</span>`
        : `<button type="button" class="mm-provider-item${_mmUiState.filterProvider === 'all' ? ' active' : ''}" data-filter="all"><span class="mm-provider-item-name">All</span><span class="mm-provider-item-count">${MODEL_PROVIDERS.reduce((n, p) => n + (p.models || []).length, 0)}</span></button>`
        + MODEL_PROVIDERS.map((p, pi) => {
            const modelCount = (p.models || []).length;
            return `
            <span class="mm-provider-item${_mmUiState.filterProvider === String(pi) ? ' active' : ''}" data-filter="${pi}" role="button" tabindex="0">
                <span class="mm-provider-item-name">${escapeHTML(p.provider || 'Unnamed provider')}</span>
                <span class="mm-provider-item-count">${modelCount}</span>
                <button type="button" class="mm-provider-edit-btn" data-edit-pi="${pi}" title="Edit provider"><span class="icon">settings</span></button>
            </span>`;
        }).join('');
    mmProviderListEl.querySelectorAll('.mm-provider-item').forEach(item => {
        const openFilter = () => {
            _mmUiState.filterProvider = item.getAttribute('data-filter');
            _mmGoBackToList();
        };
        item.addEventListener('click', (e) => {
            if (e.target.closest('.mm-provider-edit-btn')) return;
            openFilter();
        });
        item.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openFilter(); }
        });
    });
    mmProviderListEl.querySelectorAll('.mm-provider-edit-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            _mmUiState.editingPi = Number(btn.getAttribute('data-edit-pi'));
            _mmUiState.editingProvider = true;
            _mmUiState.editingMi = -1;
            renderModelsModal();
        });
    });
    if (!hasProviders) {
        mmDetailEl.innerHTML = `<div class="mm-empty-detail">No providers configured yet.<br>Use "Add Provider" to create one.</div>`;
        return;
    }
    if (_mmUiState.editingProvider && _mmUiState.editingPi >= 0 && MODEL_PROVIDERS[_mmUiState.editingPi]) {
        const p = MODEL_PROVIDERS[_mmUiState.editingPi];
        const pd = p.defaults || {};
        mmDetailEl.innerHTML = `
        <div class="mm-detail-head">
            <button type="button" class="mm-back-btn" title="Back to models"><span class="icon">arrow_back</span></button>
            <input type="text" class="mm-detail-title-input" data-field="provider" placeholder="Provider name" value="${escapeHTML(p.provider || '')}" />
            <button type="button" class="mm-remove-provider-btn"><span class="icon">delete</span><span>Remove</span></button>
        </div>
        <div class="mm-row s-field s-field--stacked">
            <label class="s-field-label">URL</label>
            <input type="text" class="s-input" data-field="url" placeholder="https://api.example.com/v1" value="${escapeHTML(p.url || '')}" />
        </div>
        <div class="mm-row s-field s-field--stacked">
            <label class="s-field-label">API Key</label>
            <div class="mm-key-wrap">
                <input type="password" class="s-input" data-field="key" placeholder="(optional)" value="${escapeHTML(p.key || '')}" />
                <button type="button" class="mm-key-toggle" title="Show/hide key"><span class="icon">visibility</span></button>
            </div>
        </div>
        <div class="mm-row s-field s-field--row">
            <label class="s-field-label" id="mm-proxy-label" title="Route API requests through the local Python server to bypass CORS">Use Local Proxy</label>
            <button type="button" class="s-switch${p.useProxy ? ' s-switch--on' : ''}" id="mm-proxy-chk" role="switch" aria-checked="${!!p.useProxy}" aria-labelledby="mm-proxy-label"><span class="s-switch-track"><span class="s-switch-thumb"></span></span></button>
        </div>
        <div class="mm-models-label">Inherit when a model does not set a value</div>
        <div class="mm-pdefaults">
            <div class="mm-pdefault"><label class="s-field-label">Temperature</label><input type="text" class="s-input" data-pdefault="temperature" placeholder="inherit" value="${pd.temperature != null ? escapeHTML(String(pd.temperature)) : ''}" /></div>
            <div class="mm-pdefault"><label class="s-field-label">Timeout (ms)</label><input type="text" class="s-input" data-pdefault="timeoutMs" placeholder="inherit" value="${pd.timeoutMs != null ? escapeHTML(String(pd.timeoutMs)) : ''}" /></div>
            <div class="mm-pdefault"><label class="s-field-label">Max retries</label><input type="text" class="s-input" data-pdefault="maxRetries" placeholder="inherit" value="${pd.maxRetries != null ? escapeHTML(String(pd.maxRetries)) : ''}" /></div>
            <div class="mm-pdefault"><label class="s-field-label">Max request chars</label><input type="text" class="s-input" data-pdefault="maxRequestChars" placeholder="inherit" value="${pd.maxRequestChars != null ? escapeHTML(String(pd.maxRequestChars)) : ''}" /></div>
        </div>`;
        _wireProviderEditor();
        return;
    }
    if (_mmUiState.editingMi >= 0 && MODEL_PROVIDERS[_mmUiState.editingPi] && MODEL_PROVIDERS[_mmUiState.editingPi].models[_mmUiState.editingMi]) {
        const p = MODEL_PROVIDERS[_mmUiState.editingPi];
        const m = p.models[_mmUiState.editingMi];
        const mp = m.params || {};
        const typeOpts = MODEL_TYPES.map(t => `<option value="${t}"${t === (m.type || 'llm') ? ' selected' : ''}>${t}</option>`).join('');
        // Sampling/context params only apply to chat-like models; audio and
        // image models have no such wire parameters. Hide (never delete) the
        // stored values so switching the type back restores them.
        const modelType = MODEL_TYPES.includes(m.type) ? m.type : 'llm';
        const showSampling = ['llm', 'type1', 'other'].includes(modelType);
        const showVision = showSampling || modelType === 'image_edit';
        const paramRows = showSampling ? `
        <div class="mm-row s-field s-field--stacked"><label class="s-field-label">Context window</label><input type="text" class="s-input" data-mparam="context_window" placeholder="inherit" value="${mp.context_window != null ? escapeHTML(String(mp.context_window)) : (m.context_window != null ? escapeHTML(String(m.context_window)) : '')}" /></div>
        <div class="mm-row s-field s-field--stacked"><label class="s-field-label">Temperature</label><input type="text" class="s-input" data-mparam="temperature" placeholder="inherit" value="${mp.temperature != null ? escapeHTML(String(mp.temperature)) : ''}" /></div>
        <div class="mm-row s-field s-field--stacked"><label class="s-field-label">Max output tokens</label><input type="text" class="s-input" data-mparam="maxOutputTokens" placeholder="inherit" value="${mp.maxOutputTokens != null ? escapeHTML(String(mp.maxOutputTokens)) : ''}" /></div>
        <div class="mm-row s-field s-field--stacked"><label class="s-field-label">Top P</label><input type="text" class="s-input" data-mparam="topP" placeholder="inherit" value="${mp.topP != null ? escapeHTML(String(mp.topP)) : ''}" /></div>` : '';
        const visionRow = showVision ? `
        <div class="mm-row s-field s-field--row">
            <label class="s-field-label">Vision</label>
            <button type="button" class="s-switch${normalizeVisionFlag(mp.vision !== undefined ? mp.vision : m.vision) ? ' s-switch--on' : ''}" id="mm-vision-chk" role="switch" aria-checked="${normalizeVisionFlag(mp.vision !== undefined ? mp.vision : m.vision)}"><span class="s-switch-track"><span class="s-switch-thumb"></span></span></button>
        </div>` : '';
        const noParamsNote = (!showSampling && !showVision) ? `<div class="mm-defaults-none">No parameters apply to this model type.</div>` : '';
        mmDetailEl.innerHTML = `
        <div class="mm-detail-head">
            <button type="button" class="mm-back-btn" title="Back to models"><span class="icon">arrow_back</span></button>
            <input type="text" class="mm-detail-title-input" data-field="displayName" placeholder="Display name (optional)" value="${escapeHTML(m.displayName || '')}" />
            <button type="button" class="mm-remove-model-btn"><span class="icon">delete</span><span>Remove</span></button>
        </div>
        <div class="mm-row s-field s-field--stacked"><label class="s-field-label">Model ID (API name)</label>
            <div class="mm-key-wrap mm-model-id-wrap">
                <input type="text" class="s-input" data-field="name" placeholder="model-id" value="${escapeHTML(m.name || '')}" />
                <button type="button" class="mm-model-search-btn mm-model-id-search" title="Browse models from API"><span class="icon">search</span></button>
            </div>
        </div>
        <div class="mm-row s-field s-field--stacked"><label class="s-field-label">Model type</label>
            <select class="s-input" data-field="type">${typeOpts}</select>
        </div>
        <div class="mm-models-label">Parameters (blank = inherit from provider)</div>
        ${paramRows}${visionRow}${noParamsNote}
        <div class="mm-models-label">Default assignments</div>
        ${_mmMakeDefaultHtml(m)}`;
        _wireModelInspector();
        return;
    }
    const assigned = MODEL_ROLES.filter(r => MODEL_DEFAULTS[r.key]).length;
    const typePills = ['all', ...MODEL_TYPES].map(t => `<button type="button" class="mm-filter-pill${_mmUiState.filterType === t ? ' active' : ''}" data-type="${t}">${t}</button>`).join('');
    const q = _mmUiState.search.toLowerCase();
    const rows = [];
    MODEL_PROVIDERS.forEach((p, pi) => {
        if (_mmUiState.filterProvider !== 'all' && _mmUiState.filterProvider !== String(pi)) return;
        (p.models || []).forEach((m, mi) => {
            const type = MODEL_TYPES.includes(m.type) ? m.type : 'llm';
            if (_mmUiState.filterType !== 'all' && _mmUiState.filterType !== type) return;
            if (q && !`${m.name || ''} ${m.displayName || ''}`.toLowerCase().includes(q)) return;
            const role = getModelRole(m.uuid);
            // Context / sampling / vision only apply to chat-like (and image-edit) types.
            const showSamplingMeta = ['llm', 'type1', 'other'].includes(type);
            const cw = showSamplingMeta ? ((m.params && m.params.context_window) || m.context_window || '') : '';
            const temp = showSamplingMeta && m.params && m.params.temperature != null ? ` · t=${m.params.temperature}` : '';
            const vis = (showSamplingMeta || type === 'image_edit') && normalizeVisionFlag((m.params && m.params.vision !== undefined ? m.params.vision : m.vision)) ? ' · Vision' : '';
            rows.push(`<div class="mm-list-row" data-pi="${pi}" data-mi="${mi}">
                <span class="mm-type-badge">${type}</span>
                <span class="mm-list-main">
                    <span class="mm-list-title">${escapeHTML(m.displayName || m.name || '(unnamed)')}${role ? ` <span class="mm-role-badge">${escapeHTML(role)}</span>` : ''}</span>
                    <span class="mm-list-sub">${escapeHTML(m.name || '')} · ${escapeHTML(p.provider || '')}</span>
                </span>
                <span class="mm-model-ctx">${escapeHTML(String(cw))}${escapeHTML(temp)}${vis}</span>
                <span class="mm-list-chevron"><span class="icon">chevron_right</span></span>
            </div>`);
        });
    });
    mmDetailEl.innerHTML = `
        <div class="mm-roles-fold">
            <button type="button" class="mm-roles-toggle" aria-expanded="${_mmUiState.rolesOpen}" aria-controls="mm-roles-body">
                <span class="icon mm-roles-chevron">${_mmUiState.rolesOpen ? 'expand_more' : 'chevron_right'}</span>
                <span class="mm-models-label">Default Roles</span>
                <span class="mm-roles-count">${assigned}/${MODEL_ROLES.length} assigned</span>
            </button>
            ${_mmUiState.rolesOpen ? `<div id="mm-roles-body" class="mm-role-list">${_mmDefaultRolesHtml()}</div>` : ''}
        </div>
        <div class="mm-list-toolbar">
            <input type="text" class="s-input mm-search-input" placeholder="Filter models…" value="${escapeHTML(_mmUiState.search)}" />
            <div class="mm-filter-row">${typePills}</div>
        </div>
        <div class="mm-list-head"><span>Model</span><span class="mm-model-ctx">Context</span><span></span></div>
        <div class="mm-list">${rows.join('') || '<div class="mm-empty" style="padding:8px 0;">No models match the current filters</div>'}</div>
        <button type="button" class="mm-add-model-btn"><span class="icon">add</span><span>Add Model</span></button>`;
    _wireModelList();
    if (focusField) {
        const target = mmDetailEl.querySelector(focusField);
        if (target) { target.focus(); if (target.select) target.select(); }
    }
}

// --- AST_EXPORTS_START ---
window.renderModelsModal = renderModelsModal;
// --- AST_EXPORTS_END ---

// --- selectModelFromPicker.js ---
function selectModelFromPicker(model) {
    if (!model) return;
    const modelId = model.id || model.name || '';
    if (!modelId) return;

    if (_modelPickerState.onSelect) {
        _modelPickerState.onSelect(modelId);
        hideModelPicker();
        return;
    }

    const editor = monacoEditor;
    if (!editor) {
        hideModelPicker();
        return;
    }

    const { targetLine } = _modelPickerState;

    const model_line = editor.getModel().getLineContent(targetLine);
    const escapedModelId = modelId.replace(/\\/g, '\\\\');

    const quotedRegex = /("name"\s*:\s*)"([^"]*)"/;
    const quotedMatch = quotedRegex.exec(model_line);

    if (quotedMatch) {
        const valueStart = quotedMatch.index + quotedMatch[1].length;
        const range = new MONACO.Range(
            targetLine,
            valueStart + 2,
            targetLine,
            valueStart + quotedMatch[2].length + 2
        );
        editor.executeEdits('model-picker', [{ range, text: escapedModelId }]);
    } else {
        const unquotedRegex = /("name"\s*:\s*)([^\s,}\]]+)/;
        const unquotedMatch = unquotedRegex.exec(model_line);
        if (unquotedMatch) {
            const valueStart = unquotedMatch.index + unquotedMatch[1].length;
            const range = new MONACO.Range(
                targetLine,
                valueStart + 1,
                targetLine,
                valueStart + unquotedMatch[2].length + 1
            );
            editor.executeEdits('model-picker', [{ range, text: `"${escapedModelId}"` }]);
        } else {
            hideModelPicker();
            return;
        }
    }

    hideModelPicker();
    editor.focus();
}

// --- AST_EXPORTS_START ---
window.selectModelFromPicker = selectModelFromPicker;
// --- AST_EXPORTS_END ---

// --- showModelPicker.js ---
function showModelPicker(targetLine, targetColumn, editorOffset, currentModelName, modelInfo, onSelect) {
    _modelPickerState = {
        visible: true,
        targetLine,
        targetColumn,
        editorOffset,
        modelName: currentModelName,
        modelInfo: modelInfo || { label: null, url: null, key: '' },
        apiModels: [],
        loading: true,
        error: null,
        filter: '',
        selectedIdx: 0,
        // When set, selection calls this instead of editing the Monaco buffer.
        onSelect: onSelect || null
    };

    const dropdownH = 420;
    const dropdownW = 380;
    let top = editorOffset.top + 10;
    let left = editorOffset.left - 100;

    if (top + dropdownH > window.innerHeight - 10) {
        top = editorOffset.top - dropdownH - 5;
    }
    if (top < 10) top = 10;
    if (left + dropdownW > window.innerWidth - 10) {
        left = window.innerWidth - dropdownW - 10;
    }
    if (left < 10) left = 10;

    modelPickerDropdown.style.top = `${top}px`;
    modelPickerDropdown.style.left = `${left}px`;
    modelPickerDropdown.style.display = 'flex';
    modelPickerOverlay.style.display = 'block';

    modelPickerSearch.value = '';
    renderModelPickerList();
    modelPickerSearch.focus();

    fetchModelsForPicker();
}

// --- AST_EXPORTS_START ---
window.showModelPicker = showModelPicker;
// --- AST_EXPORTS_END ---

// --- showModelPickerWidget.js ---
function showModelPickerWidget(line) {
    if (!monacoEditor || !MONACO) return;

    if (_modelPickerWidget) {
        monacoEditor.removeContentWidget(_modelPickerWidget);
        _modelPickerWidget = null;
    }

    const model = monacoEditor.getModel();
    if (!model) return;

    const lineContent = model.getLineContent(line);
    if (getModelValueEndPosition(lineContent) === null) return;

    const widgetLine = line;
    const widgetCol = model.getLineMaxColumn(widgetLine);
    const widgetLineContent = lineContent;

    _modelPickerWidget = {
        suppressMouseDown: true,
        getId: () => 'agent.modelPickerWidget',
        getDomNode: () => {
            const node = document.createElement('span');
            node.className = 'inline-model-picker-btn';
            node.innerHTML = '<span class="icon" style="font-size:10px;color:var(--primary);margin-right:2px;">search</span><span style="font-size:9px;color:var(--primary);font-weight:600;">Models</span>';
            node.title = 'Browse models from API';
            node.style.cursor = 'pointer';
            node.style.display = 'inline-flex';
            node.style.alignItems = 'center';
            node.style.justifyContent = 'center';
            node.style.padding = '0 5px';
            node.style.marginLeft = '8px';
            node.style.verticalAlign = 'middle';
            node.style.whiteSpace = 'nowrap';
            node.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();

                const currentValue = getModelValueFromLine(widgetLineContent);
                const modelInfo = findModelInfoForLine(state.currentEditorPath, widgetLine);

                const editorDom = monacoEditor.getDomNode();
                if (!editorDom) return;
                const editorRect = editorDom.getBoundingClientRect();

                const visiblePos = monacoEditor.getScrolledVisiblePosition({
                    lineNumber: widgetLine,
                    column: widgetCol
                });

                if (visiblePos) {
                    showModelPicker(widgetLine, widgetCol, {
                        top: editorRect.top + visiblePos.top,
                        left: editorRect.left + visiblePos.left
                    }, currentValue, modelInfo);
                } else {
                    showModelPicker(widgetLine, widgetCol, {
                        top: editorRect.top + 100,
                        left: editorRect.left + 200
                    }, currentValue, modelInfo);
                }
            });
            return node;
        },
        getPosition: () => ({
            position: { lineNumber: widgetLine, column: widgetCol },
            preference: [MONACO.editor.ContentWidgetPositionPreference.EXACT]
        })
    };

    monacoEditor.addContentWidget(_modelPickerWidget);
}

// --- AST_EXPORTS_START ---
window.showModelPickerWidget = showModelPickerWidget;
// --- AST_EXPORTS_END ---

// --- wireModelsDetailEvents.js ---
function _mmParseNum(v) {
    if (v === '') return undefined;
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
}
function _wireProviderEditor() {
    const pi = _mmUiState.editingPi;
    const p = MODEL_PROVIDERS[pi];
    const back = mmDetailEl.querySelector('.mm-back-btn');
    if (back) back.addEventListener('click', _mmGoBackToList);
    mmDetailEl.querySelectorAll('input[data-field]').forEach(inp => {
        inp.addEventListener('change', () => {
            const field = inp.getAttribute('data-field');
            const oldName = field === 'provider' ? p.provider : null;
            p[field] = inp.value;
            if (field === 'provider' && oldName && oldName !== inp.value) {
                (p.models || []).forEach(m => _mmRekeySelection(oldName, m.name, inp.value, m.name));
            }
            commitModelsChange();
            if (field === 'provider') renderModelsModal();
        });
    });
    mmDetailEl.querySelectorAll('input[data-pdefault]').forEach(inp => {
        inp.addEventListener('change', () => {
            p.defaults = p.defaults || {};
            const key = inp.getAttribute('data-pdefault');
            const n = _mmParseNum(inp.value.trim());
            if (n === undefined) delete p.defaults[key]; else p.defaults[key] = n;
            commitModelsChange();
        });
    });
    const proxySwitch = mmDetailEl.querySelector('#mm-proxy-chk.s-switch');
    if (proxySwitch) proxySwitch.addEventListener('click', () => {
        const isOn = proxySwitch.getAttribute('aria-checked') !== 'true';
        proxySwitch.setAttribute('aria-checked', String(isOn));
        proxySwitch.classList.toggle('s-switch--on', isOn);
        p.useProxy = isOn; commitModelsChange();
    });
    const keyToggle = mmDetailEl.querySelector('.mm-key-toggle');
    if (keyToggle) keyToggle.addEventListener('click', () => {
        const input = keyToggle.previousElementSibling;
        const icon = keyToggle.querySelector('.icon');
        const showing = input.type === 'text';
        input.type = showing ? 'password' : 'text';
        icon.textContent = showing ? 'visibility' : 'visibility_off';
    });
    const removeBtn = mmDetailEl.querySelector('.mm-remove-provider-btn');
    if (removeBtn) removeBtn.addEventListener('click', async () => {
        if (!await confirmDialog(`Remove "${p.provider}" and all its models?`, { confirmLabel: 'Remove', danger: true })) return;
        const removed = MODEL_PROVIDERS.splice(pi, 1);
        (removed[0].models || []).forEach(m => _mmClearSelectionFor(removed[0].provider, m.name));
        Object.keys(MODEL_DEFAULTS).forEach(k => { if (!(removed[0].models || []).some(m => m.uuid === MODEL_DEFAULTS[k])) return; delete MODEL_DEFAULTS[k]; });
        _mmUiState.editingProvider = false;
        _mmUiState.editingPi = -1;
        commitModelsChange();
        renderModelsModal();
    });
}
function _wireModelInspector() {
    const pi = _mmUiState.editingPi, mi = _mmUiState.editingMi;
    const p = MODEL_PROVIDERS[pi], m = p.models[mi];
    const back = mmDetailEl.querySelector('.mm-back-btn');
    if (back) back.addEventListener('click', _mmGoBackToList);
    const titleInput = mmDetailEl.querySelector('.mm-detail-title-input');
    if (titleInput) titleInput.addEventListener('change', () => { m.displayName = titleInput.value.trim() || undefined; commitModelsChange(); renderModelsModal(); });
    mmDetailEl.querySelectorAll('input[data-field], select[data-field]').forEach(inp => {
        inp.addEventListener('change', () => {
            const field = inp.getAttribute('data-field');
            if (field === 'name') {
                const oldName = m.name || '';
                if (oldName !== inp.value) { m.name = inp.value; _mmRekeySelection(p.provider, oldName, p.provider, inp.value); commitModelsChange(); renderModelsModal(); }
            } else if (field === 'type') {
                m.type = inp.value; commitModelsChange();
                Object.keys(MODEL_DEFAULTS).forEach(k => { const r = MODEL_ROLES.find(x => x.key === k); if (r && MODEL_DEFAULTS[k] === m.uuid && !r.allowedTypes.includes(m.type)) delete MODEL_DEFAULTS[k]; });
                renderModelsModal();
            }
        });
    });
    mmDetailEl.querySelectorAll('input[data-mparam]').forEach(inp => {
        inp.addEventListener('change', () => {
            m.params = m.params || {};
            const key = inp.getAttribute('data-mparam');
            const raw = inp.value.trim();
            if (key === 'context_window') {
                if (raw === '') { delete m.params.context_window; delete m.context_window; }
                else {
                    const n = parseContextWindowValue(raw);
                    if (!n) { window.showToast?.(`Invalid context window "${raw}" — enter a number, e.g. 512000 or 512k.`, 'error'); return; }
                    m.params.context_window = n; m.context_window = n;
                }
            } else {
                const n = _mmParseNum(raw);
                if (n === undefined) delete m.params[key]; else m.params[key] = n;
            }
            commitModelsChange();
        });
    });
    const visionSwitch = mmDetailEl.querySelector('#mm-vision-chk.s-switch');
    if (visionSwitch) visionSwitch.addEventListener('click', () => {
        const isOn = visionSwitch.getAttribute('aria-checked') !== 'true';
        visionSwitch.setAttribute('aria-checked', String(isOn));
        visionSwitch.classList.toggle('s-switch--on', isOn);
        m.params = m.params || {}; m.params.vision = isOn; m.vision = isOn;
        commitModelsChange();
    });
    const makeDefaultSel = mmDetailEl.querySelector('.mm-make-default-select');
    if (makeDefaultSel) makeDefaultSel.addEventListener('change', () => {
        if (makeDefaultSel.value) { setDefaultModel(makeDefaultSel.value, m.uuid); renderModelsModal(); }
    });
    mmDetailEl.querySelectorAll('.mm-default-chip-x').forEach(btn => {
        btn.addEventListener('click', () => { setDefaultModel(btn.getAttribute('data-unassign'), null); renderModelsModal(); });
    });
    const searchBtn = mmDetailEl.querySelector('.mm-model-search-btn');
    if (searchBtn) searchBtn.addEventListener('click', (e) => {
        e.preventDefault(); e.stopPropagation();
        const rect = searchBtn.getBoundingClientRect();
        showModelPicker(null, null, { top: rect.bottom, left: rect.left }, m.name || '', { label: m.name || '', url: p.url || '', key: p.key || '', useProxy: !!p.useProxy }, (modelId) => {
            const oldName = m.name || '';
            if (modelId !== oldName) { m.name = modelId; _mmRekeySelection(p.provider, oldName, p.provider, modelId); }
            commitModelsChange(); renderModelsModal();
        });
    });
    const removeBtn = mmDetailEl.querySelector('.mm-remove-model-btn');
    if (removeBtn) removeBtn.addEventListener('click', () => {
        const removedName = m.name || '';
        p.models.splice(mi, 1);
        _mmClearSelectionFor(p.provider, removedName);
        Object.keys(MODEL_DEFAULTS).forEach(k => { if (MODEL_DEFAULTS[k] === m.uuid) delete MODEL_DEFAULTS[k]; });
        _mmUiState.editingMi = -1;
        commitModelsChange(); renderModelsModal();
    });
}
function _wireModelList() {
    const rolesToggle = mmDetailEl.querySelector('.mm-roles-toggle');
    if (rolesToggle) rolesToggle.addEventListener('click', () => { _mmUiState.rolesOpen = !_mmUiState.rolesOpen; renderModelsModal(); });
    const assignDefaultSel = mmDetailEl.querySelector('.mm-assign-default-select');
    if (assignDefaultSel) assignDefaultSel.addEventListener('change', () => {
        const sep = assignDefaultSel.value.indexOf(':');
        if (sep > 0) { setDefaultModel(assignDefaultSel.value.slice(0, sep), assignDefaultSel.value.slice(sep + 1)); renderModelsModal(); }
    });
    mmDetailEl.querySelectorAll('[data-unassign-role]').forEach(btn => {
        btn.addEventListener('click', () => { setDefaultModel(btn.getAttribute('data-unassign-role'), null); renderModelsModal(); });
    });
    const searchInput = mmDetailEl.querySelector('.mm-search-input');
    if (searchInput) searchInput.addEventListener('input', () => {
        // Update state and re-render rows only; never replace the input itself,
        // so typing does not lose focus or caret position.
        _mmUiState.search = searchInput.value;
        const rowsEl = mmDetailEl.querySelector('.mm-filter-row');
        if (rowsEl) renderModelsModal();
        const next = mmDetailEl.querySelector('.mm-search-input');
        if (next && document.activeElement !== next) { next.focus(); next.setSelectionRange(next.value.length, next.value.length); }
    });
    mmDetailEl.querySelectorAll('.mm-filter-pill').forEach(pill => {
        pill.addEventListener('click', () => { _mmUiState.filterType = pill.getAttribute('data-type'); renderModelsModal(); });
    });
    mmDetailEl.querySelectorAll('.mm-list-row').forEach(row => {
        row.addEventListener('click', () => {
            _mmUiState.editingPi = Number(row.getAttribute('data-pi'));
            _mmUiState.editingMi = Number(row.getAttribute('data-mi'));
            _mmUiState.editingProvider = false;
            renderModelsModal();
        });
    });
    const addModelBtn = mmDetailEl.querySelector('.mm-add-model-btn');
    if (addModelBtn) addModelBtn.addEventListener('click', () => {
        const pi = _mmUiState.filterProvider !== 'all' ? Number(_mmUiState.filterProvider) : _mmSelectedIdx;
        const p = MODEL_PROVIDERS[pi];
        if (!p) return;
        p.models = p.models || [];
        p.models.push({ name: '', uuid: newModelUuid(), type: 'llm', context_window: DEFAULT_CONTEXT_WINDOW, vision: false, params: { context_window: DEFAULT_CONTEXT_WINDOW, vision: false } });
        _mmUiState.editingPi = pi;
        _mmUiState.editingMi = p.models.length - 1;
        commitModelsChange();
        renderModelsModal('.mm-detail-title-input');
    });
}
function wireModelsDetailEvents() { /* Retained for compatibility; rendering now wires per-view helpers. */ }

// --- AST_EXPORTS_START ---
window.wireModelsDetailEvents = wireModelsDetailEvents;
// --- AST_EXPORTS_END ---
