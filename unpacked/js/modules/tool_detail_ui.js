/**
 * Tool Detail view (Settings > Tools & MCP > Configure sub-pane).
 *
 * One place to configure a tool after install: settings, permission,
 * enable/disable, lock, and subagent grants — so install paths land here
 * instead of bouncing between Security & Tools and Subagents.
 *
 * All persistence goes through the existing paths:
 *   - settings:    setToolSettingValue()
 *   - permission:  setToolPermission()
 *   - lock:        setToolLocked()
 *   - enable:      customTools[].enabled via saveWorkspaceToolsState()
 *   - grants:      subagentsCore.setProfileGrant()
 */

function _tdEsc(s) {
    return typeof window.escapeHTML === 'function'
        ? window.escapeHTML(String(s == null ? '' : s))
        : String(s == null ? '' : s).replace(/[&<>'"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[c]));
}

function _tdKindBadge(tool) {
    if (tool.error) return `<span class="s-badge s-badge--blocked">broken</span>`;
    if (tool.builtin) return `<span class="s-badge s-badge--builtin">built-in</span>`;
    if (tool.description && /MCP bundle/i.test(tool.description)) return `<span class="s-badge">MCP bundle</span>`;
    return `<span class="s-badge">custom</span>`;
}

function _tdEligibilityReason(tool) {
    // Mirrors subagentsCore.isEligibleForSubagent's gates, in the same order,
    // so the verdict here matches what the engine would do.
    if (!tool || tool.error) return 'This tool is broken and cannot be used by subagents.';
    if (tool.permission === 'never') return 'Permission is set to "never" — subagents cannot use tools disabled globally. Switch permission to ask or always to enable grants.';
    if (tool.interactive === true) return 'This tool needs an interactive prompt, which subagents cannot answer.';
    const code = typeof tool.code === 'string' ? tool.code : '';
    if (/api\.(writeFile|renameFile|deleteFile|mkdir|gitStore|callModel|planFile)\s*\(/.test(code)) {
        return 'The handler writes files, uses git, calls a model, or edits the plan — subagents are read-only.';
    }
    if (typeof window.getToolIOKind === 'function' && window.getToolIOKind(tool.name) !== 'read') {
        return 'The handler is not classified as read-only, so it is not grantable to subagents.';
    }
    return '';
}

function _tdIsEligible(tool) {
    if (typeof window.subagentsCore?.isEligibleForSubagent === 'function') {
        return window.subagentsCore.isEligibleForSubagent(tool.name);
    }
    return !_tdEligibilityReason(tool);
}

function _tdProfiles() {
    return window.SUBAGENT_PROFILE_LIST || ['explore', 'research', 'critic'];
}

function _tdToolSource(tool) {
    const fp = toolFilePath(tool.fileName || tool.name);
    return (typeof window.registry !== 'undefined' && window.registry.files && window.registry.files[fp]) || '';
}

function renderToolDetail(toolName) {
    const host = document.getElementById('newtool-pane-configure-body');
    if (!host) return;
    const tool = window.toolRegistry && window.toolRegistry[toolName];
    if (!tool) {
        host.innerHTML = `<div class="s-empty">Tool "${_tdEsc(toolName)}" is not installed.</div>`;
        return;
    }
    const fp = toolFilePath(tool.fileName || tool.name);
    const isCustom = !tool.builtin;
    const enabled = typeof tool.enabled === 'boolean' ? tool.enabled : true;
    const settingsDefs = Array.isArray(tool.settings) ? tool.settings : [];
    const eligible = _tdIsEligible(tool);
    const reason = eligible ? '' : _tdEligibilityReason(tool);

    host.innerHTML = `
        <div class="s-section">
            <div class="s-section-header">
                <span class="icon">build</span>
                <span>${_tdEsc(tool.name)}</span>
                ${_tdKindBadge(tool)}
                <span class="s-section-header-actions">
                    <button type="button" class="s-icon-button" id="td-open-editor" title="Open tool source in editor"><span class="icon">code</span></button>
                    ${isCustom ? `<button type="button" class="s-icon-button danger" id="td-delete" title="Delete this tool"><span class="icon">delete</span></button>` : ''}
                </span>
            </div>
            <div class="s-section-body">
                ${tool.description ? `<p class="s-field-hint">${_tdEsc(tool.description)}</p>` : ''}
                <p class="s-field-hint"><code>${_tdEsc(fp)}</code>${tool.modes && tool.modes.length ? ` · modes: ${_tdEsc((tool.modes || []).join(', '))}` : ''}</p>
            </div>
        </div>

        <div class="s-section">
            <div class="s-section-header">
                <span class="icon">tune</span>
                <span>Settings</span>
            </div>
            <div class="s-section-body" id="td-settings">
                ${settingsDefs.length
                    ? settingsDefs.map(def => _tdSettingRowHtml(tool, def)).join('')
                    : '<div class="s-empty">This tool declares no settings.</div>'}
            </div>
        </div>

        <div class="s-section">
            <div class="s-section-header">
                <span class="icon">security</span>
                <span>Permission &amp; availability</span>
            </div>
            <div class="s-section-body">
                <div class="s-field s-field--row">
                    <span class="s-field-label">Permission</span>
                    <span class="s-segmented" id="td-permission" role="group" aria-label="Permission">
                        ${['never', 'ask', 'always'].map(v => `<button type="button" class="s-segment${tool.permission === v ? ' s-segment--active' : ''}${v === 'never' ? ' s-segment--never' : ''}" data-s-value="${v}">${v}</button>`).join('')}
                    </span>
                </div>
                ${isCustom ? `
                <div class="s-field s-field--row">
                    <span class="s-field-label">Enabled
                        <span class="s-field-hint">Disabled tools are hidden from the model-facing tool list.</span>
                    </span>
                    <button type="button" class="s-switch${enabled ? ' s-switch--on' : ''}" id="td-enabled" role="switch" aria-checked="${enabled}" aria-label="Enabled"><span class="s-switch-track"><span class="s-switch-thumb"></span></span></button>
                </div>` : ''}
                <div class="s-field s-field--row">
                    <span class="s-field-label">Locked
                        <span class="s-field-hint">${tool.locked ? 'The model cannot modify this tool file.' : 'The model can modify this tool file.'}</span>
                    </span>
                    <button type="button" class="s-switch${tool.locked ? ' s-switch--on' : ''}" id="td-locked" role="switch" aria-checked="${!!tool.locked}" aria-label="Locked"><span class="s-switch-track"><span class="s-switch-thumb"></span></span></button>
                </div>
            </div>
        </div>

        <div class="s-section">
            <div class="s-section-header">
                <span class="icon">account_tree</span>
                <span>Subagents</span>
            </div>
            <div class="s-section-body">
                ${eligible ? `
                    <p class="s-field-hint">Grant this tool to subagent profiles. Grants are stored in <code>.agent/tools.json</code>.</p>
                    ${_tdProfiles().map(profile => {
                        const grants = typeof window.subagentsCore?.getProfileGrants === 'function'
                            ? window.subagentsCore.getProfileGrants(profile) : [];
                        const granted = grants.includes(tool.name);
                        return `<div class="s-field s-field--row">
                            <span class="s-field-label"><span class="s-badge">${_tdEsc(profile)}</span></span>
                            <button type="button" class="s-switch${granted ? ' s-switch--on' : ''}" id="td-grant-${_tdEsc(profile)}" role="switch" aria-checked="${granted}" aria-label="Grant to ${profile}"><span class="s-switch-track"><span class="s-switch-thumb"></span></span></button>
                        </div>`;
                    }).join('')}
                ` : `<div class="s-banner s-banner--warning"><span class="icon">block</span><span>${_tdEsc(reason || 'This tool is not eligible for subagents.')}</span></div>`}
            </div>
        </div>

        <div class="s-section">
            <div class="s-section-header">
                <span class="icon">code</span>
                <span>Source</span>
            </div>
            <div class="s-section-body">
                <pre class="s-code" id="td-source" readonly style="max-height:320px; overflow:auto;">${_tdEsc(_tdToolSource(tool))}</pre>
                <div class="s-field">
                    <button type="button" class="s-button s-button--ghost" id="td-edit"><span class="icon">edit</span><span>Edit in editor</span></button>
                </div>
            </div>
        </div>
    `;

    _tdWire(host, tool);
}

function _tdSettingRowHtml(tool, def) {
    const value = typeof window.getToolSettingValue === 'function'
        ? window.getToolSettingValue(tool.name, def.key) : (def.default ?? '');
    const keyAttr = ` data-s-setting-key="${_tdEsc(def.key)}"`;
    let control = '';
    if (def.type === 'boolean') {
        control = `<button type="button" class="s-switch${value ? ' s-switch--on' : ''}" role="switch" aria-checked="${!!value}"${keyAttr} aria-label="${_tdEsc(def.label)}"><span class="s-switch-track"><span class="s-switch-thumb"></span></span></button>`;
    } else if (def.type === 'select') {
        control = `<select class="s-select"${keyAttr}>${(def.options || []).map(o => `<option value="${_tdEsc(o)}"${o === value ? ' selected' : ''}>${_tdEsc(o)}</option>`).join('')}</select>`;
    } else if (def.type === 'model') {
        control = `<button type="button" class="ct-model-btn"${keyAttr}><span class="msb-name"></span><span class="msb-provider"></span><span class="icon msb-caret">expand_more</span></button>`;
    } else if (def.type === 'number') {
        control = `<input type="number" class="s-input" value="${_tdEsc(String(value))}"${def.min !== undefined ? ` min="${def.min}"` : ''}${def.max !== undefined ? ` max="${def.max}"` : ''}${def.step !== undefined ? ` step="${_tdEsc(String(def.step))}"` : ''}${keyAttr}>`;
    } else {
        control = `<input type="text" class="s-input" value="${_tdEsc(String(value ?? ''))}"${keyAttr}>`;
    }
    const cls = def.type === 'boolean' ? 's-field s-field--row' : 's-field s-field--stacked';
    return `<div class="${cls}"><div class="s-field-label" title="${_tdEsc(def.description || '')}"><span>${_tdEsc(def.label)}</span>${def.description ? `<span class="s-field-hint">${_tdEsc(def.description)}</span>` : ''}</div>${control}</div>`;
}

function _tdWire(host, tool) {
    const settingsHost = host.querySelector('#td-settings');
    if (settingsHost) {
        settingsHost.querySelectorAll('[data-s-setting-key]').forEach(el => {
            const key = el.dataset.sSettingKey;
            if (el.classList.contains('s-switch')) {
                el.addEventListener('click', () => {
                    const isOn = el.getAttribute('aria-checked') !== 'true';
                    el.setAttribute('aria-checked', String(isOn));
                    el.classList.toggle('s-switch--on', isOn);
                    window.setToolSettingValue?.(tool.name, key, isOn);
                });
            } else if (el.tagName === 'SELECT' || el.tagName === 'INPUT') {
                el.addEventListener('click', e => e.stopPropagation());
                el.addEventListener('change', () => window.setToolSettingValue?.(tool.name, key, el.value));
            } else if (el.classList.contains('ct-model-btn')) {
                const def = (tool.settings || []).find(s => s.key === key);
                let cur = String(window.getToolSettingValue?.(tool.name, key) ?? def?.default ?? '');
                window.setToolModelBtnLabel?.(el, cur);
                el.addEventListener('click', e => {
                    e.stopPropagation();
                    if (window.closeToolModelPicker && el.dataset.tdPickerOpen === '1') {
                        delete el.dataset.tdPickerOpen;
                        window.closeToolModelPicker();
                        return;
                    }
                    el.dataset.tdPickerOpen = '1';
                    window.openToolModelPicker?.(el, cur, (id) => {
                        delete el.dataset.tdPickerOpen;
                        cur = id;
                        window.setToolSettingValue?.(tool.name, key, id);
                        window.setToolModelBtnLabel?.(el, id);
                    });
                });
            }
        });
    }

    const perm = host.querySelector('#td-permission');
    if (perm) {
        perm.querySelectorAll('.s-segment').forEach(seg => {
            seg.addEventListener('click', () => {
                perm.querySelectorAll('.s-segment').forEach(s => s.classList.remove('s-segment--active'));
                seg.classList.add('s-segment--active');
                window.setToolPermission?.(tool.name, seg.dataset.sValue);
                // Permission affects eligibility (never blocks grants) — re-render.
                if (seg.dataset.sValue === 'never') renderToolDetail(tool.name);
            });
        });
    }

    const enabledSwitch = host.querySelector('#td-enabled');
    if (enabledSwitch) {
        enabledSwitch.addEventListener('click', () => {
            const isOn = enabledSwitch.getAttribute('aria-checked') !== 'true';
            enabledSwitch.setAttribute('aria-checked', String(isOn));
            enabledSwitch.classList.toggle('s-switch--on', isOn);
            tool.enabled = isOn;
            const cfg = window.getWorkspaceToolsConfig?.();
            if (cfg && Array.isArray(cfg.customTools)) {
                const entry = cfg.customTools.find(t => t.name === tool.name);
                if (entry) entry.enabled = isOn;
                window.saveWorkspaceToolsState?.(window.getWorkspaceToolsKey?.(), cfg);
            }
            window.showToast?.(`"${tool.name}" ${isOn ? 'enabled' : 'disabled'}.`, 'success');
        });
    }

    const lockSwitch = host.querySelector('#td-locked');
    if (lockSwitch) {
        lockSwitch.addEventListener('click', () => {
            const isOn = lockSwitch.getAttribute('aria-checked') !== 'true';
            lockSwitch.setAttribute('aria-checked', String(isOn));
            lockSwitch.classList.toggle('s-switch--on', isOn);
            window.setToolLocked?.(tool.name, isOn);
            renderToolDetail(tool.name);
        });
    }

    _tdProfiles().forEach(profile => {
        const sw = host.querySelector(`#td-grant-${profile}`);
        if (!sw) return;
        sw.addEventListener('click', () => {
            const isOn = sw.getAttribute('aria-checked') !== 'true';
            sw.setAttribute('aria-checked', String(isOn));
            sw.classList.toggle('s-switch--on', isOn);
            const ok = window.subagentsCore?.setProfileGrant?.(profile, tool.name, isOn);
            if (!ok) {
                sw.setAttribute('aria-checked', String(!isOn));
                sw.classList.toggle('s-switch--on', !isOn);
                window.showToast?.('Could not save the subagent grant.', 'error');
            }
        });
    });

    const openEditor = () => {
        const fp = toolFilePath(tool.fileName || tool.name);
        const source = _tdToolSource(tool);
        if (typeof window.refreshAgentFileTab === 'function' && source) {
            window.refreshAgentFileTab(fp, source);
        }
        if (typeof window.closeSettingsModal === 'function') window.closeSettingsModal();
        if (typeof window.openFileTab === 'function') window.openFileTab(fp);
    };
    host.querySelector('#td-open-editor')?.addEventListener('click', openEditor);
    host.querySelector('#td-edit')?.addEventListener('click', openEditor);

    const delBtn = host.querySelector('#td-delete');
    if (delBtn) {
        delBtn.addEventListener('click', async () => {
            if (tool.locked) {
                window.showToast?.(`"${tool.name}" is locked. Unlock it first to delete.`, 'error');
                return;
            }
            await window.deleteToolFile?.(tool.name);
            window.renderExplorerTree?.();
            window.renderToolsList?.();
            window.openSettingsModal?.('mcp', { subTab: 'browse' });
        });
    }
}

function openToolDetail(name) {
    if (!name) return;
    if (typeof window.openSettingsModal === 'function') {
        window.openSettingsModal('mcp', { subTab: 'configure', tool: name });
    }
}

// --- AST_EXPORTS_START ---
window.renderToolDetail = renderToolDetail;
window.openToolDetail = openToolDetail;
// --- AST_EXPORTS_END ---

export { renderToolDetail, openToolDetail };
