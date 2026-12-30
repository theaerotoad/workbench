// Subagent tool-access matrix (Settings > Subagents > Subagent tool access).
//
// Renders and mutates the curated per-profile grant list stored in .agent/tools.json
// under `subagents.profiles`. The *eligibility* of every row comes from
// subagentsCore.getSubagentGrantableTools() — the same gates the execution loop applies
// — so a tool can never appear here that the engine would refuse.
//
// Checkbox state reflects the saved config, not the currently-effective toolset: a tool
// that is granted but temporarily unavailable (globally `never`, or needing a vision model
// the subagent does not have) stays ticked and is labelled, instead of silently unticking
// itself every time the user clicks it.

function _saEsc(s) {
    return typeof window.escapeHTML === 'function'
        ? window.escapeHTML(String(s ?? ''))
        : String(s ?? '').replace(/[&<>'"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[c]));
}

function _saProfiles() {
    return window.SUBAGENT_PROFILE_LIST || ['explore', 'research', 'critic'];
}

// Tools are gated on the vision flag of the model the subagent actually runs on
// (Settings -> Subagents -> Subagent Model, falling back to the active chat model).
function _saHasVision(profile = null) {
    if (profile === 'critic') return null; // Varies by each configured member model.
    const entry = window.subagentsCore?.resolveSubagentModel?.(window.state?.activeSessionId);
    if (entry && typeof entry.hasVision === 'boolean') return entry.hasVision;
    return typeof window.currentModelHasVision === 'function' ? !!window.currentModelHasVision() : false;
}

function _saChip(label, cls, title) {
    return `<span class="subagent-grant-badge ${cls}" title="${_saEsc(title)}"><span>${_saEsc(label)}</span></span>`;
}

function _saRegistryDisabled(name) {
    const t = window.toolRegistry?.[name];
    if (!t) return 'not installed';
    if (t.error) return 'tool is broken';
    if (t.permission === 'never') return 'disabled globally (never)';
    return '';
}

function _saCoreSummary(coreNames, hasVision) {
    // Core (baseline) tools are always on and not revocable, so listing one
    // disabled row per tool just hides the grantable ones. Summarise instead.
    if (!coreNames.length) return '';
    const gated = coreNames.filter(n => {
        const t = window.toolRegistry?.[n];
        return t && (t.require_vision === true || /require_vision/.test(t.code || '')) && !hasVision;
    });
    const unavailable = coreNames.filter(n => _saRegistryDisabled(n));
    const names = coreNames.join(', ');
    const note = unavailable.length
        ? ` (${unavailable.length} currently unavailable: ${_saEsc(unavailable.join(', '))})`
        : gated.length
            ? ` (${gated.length} need a vision-capable subagent model: ${_saEsc(gated.join(', '))})`
            : '';
    return `<p class="subagent-grant-note subagent-grant-core-note" title="${_saEsc(`Always available, cannot be revoked: ${names}`)}">Always included, not revocable: <code>${_saEsc(names)}</code>${note}</p>`;
}

function _saGrantRow(profile, entry, grantedSet, hasVision) {
    const isGranted = grantedSet.has(entry.name);
    const disabled = _saRegistryDisabled(entry.name);
    const visionUnknown = hasVision === null;
    const visionGated = entry.isVision && hasVision === false;
    const chips = [];
    // A bundle is one tool name hiding many functions — say so, or granting it looks like
    // granting a single capability.
    if (Array.isArray(entry.capabilities) && entry.capabilities.length > 1) {
        chips.push(_saChip(`${entry.capabilities.length} functions`, 'bundle',
            `Bundle — granting this grants all of:\n${entry.capabilities.join(', ')}`));
    }
    if (entry.isNetwork) chips.push(_saChip('web', 'net', 'Reaches the network'));
    if (entry.isVision) {
        chips.push(visionUnknown
            ? _saChip('varies', 'gated', 'Vision availability varies by critic member model')
            : (visionGated
                ? _saChip('no vision', 'gated', 'Needs a vision-capable subagent model — unavailable with the current subagent model')
                : _saChip('vision', 'vision', 'Needs a vision-capable model')));
    }
    if (!entry.inCatalog) chips.push(_saChip('extra', 'extra', 'Installed here but outside the curated list — offered so you can grant it'));
    if (disabled && isGranted) chips.push(_saChip('off', 'blocked', `Granted, but currently unavailable: ${disabled}`));

    // Bundle descriptions embed every nested JSON schema, so cap the tooltip.
    const rawDesc = String(entry.description || entry.name || '');
    const shortDesc = rawDesc.length > 300 ? rawDesc.slice(0, 297) + '…' : rawDesc;
    const title = disabled && isGranted ? `${shortDesc}\nCurrently unavailable: ${disabled}` : shortDesc;

    return `
        <div class="subagent-grant-row${isGranted ? ' on' : ''}" data-sa-tool="${_saEsc(entry.name)}">
            <button type="button" class="s-switch subagent-grant-check${isGranted ? ' s-switch--on' : ''}" role="switch" aria-checked="${isGranted}" data-sa-grant-tool="${_saEsc(entry.name)}" title="${_saEsc(title)}"><span class="s-switch-track"><span class="s-switch-thumb"></span></span></button>
            <span class="subagent-grant-name${(disabled || visionGated) ? ' muted' : ''}">${_saEsc(entry.name)}</span>
            <span class="subagent-grant-badges">${chips.join('')}</span>
        </div>
    `;
}

// Preserve what the user was looking at: re-rendering on every tick would otherwise
// reset the filter box and scroll the list back to the top.
function _saCaptureState(host) {
    const state = { filters: {}, scrolls: {} };
    host.querySelectorAll('[data-sa-profile]').forEach(panel => {
        const p = panel.dataset.saProfile;
        const f = panel.querySelector('[data-sa-filter]');
        const l = panel.querySelector('[data-sa-list]');
        if (f) state.filters[p] = f.value;
        if (l) state.scrolls[p] = l.scrollTop;
    });
    return state;
}

function _saRestoreState(host, state) {
    host.querySelectorAll('[data-sa-profile]').forEach(panel => {
        const p = panel.dataset.saProfile;
        const f = panel.querySelector('[data-sa-filter]');
        const l = panel.querySelector('[data-sa-list]');
        if (f && state.filters[p] !== undefined) {
            f.value = state.filters[p];
            if (state.filters[p]) _saApplyFilter(panel, state.filters[p]);
        }
        if (l && state.scrolls[p]) l.scrollTop = state.scrolls[p];
    });
}

function _saApplyFilter(panel, q) {
    const list = panel.querySelector('[data-sa-list]');
    if (!list) return;
    const needle = q.trim().toLowerCase();
    list.querySelectorAll('.subagent-grant-row').forEach(row => {
        const name = (row.dataset.saTool || '').toLowerCase();
        row.style.display = (!needle || name.includes(needle)) ? '' : 'none';
    });
}

function renderSubagentToolMatrix() {
    const host = document.getElementById('subagent-grant-panels');
    if (!host) return;
    const core = window.subagentsCore;
    if (!core || typeof core.resolveSubagentToolset !== 'function') {
        host.innerHTML = '<div class="dim subagent-grant-note">Subagent engine not loaded.</div>';
        return;
    }

    const hadState = host.dataset.saRendered === '1';
    const prev = hadState ? _saCaptureState(host) : null;

    const summaryParts = [];
    const frag = document.createDocumentFragment();

    for (const profile of _saProfiles()) {
        const hasVision = _saHasVision(profile);
        // Critic capability varies per member; use the union only for the settings preview.
        // Runtime toolsets are always recomputed from each member's own modelEntry.
        const previewVision = profile === 'critic' ? true : hasVision;
        const res = core.resolveSubagentToolset(profile, previewVision);
        const grantedSet = new Set(res.grants || []);
        const activeSet = res.active instanceof Set ? res.active : new Set(res.active || []);

        // Curated order first, then any other installed read-only tool badged 'extra'.
        const catalog = window.SUBAGENT_TOOL_CATALOG || [];
        const sorted = (res.grantable || []).slice().sort((a, b) => {
            const ai = catalog.indexOf(a.name);
            const bi = catalog.indexOf(b.name);
            if (ai !== bi) return (ai === -1 ? 999 : ai) - (bi === -1 ? 999 : bi);
            return a.name.localeCompare(b.name);
        });
        const coreNames = (res.baseline || []).slice().sort();

        const panel = document.createElement('div');
        panel.className = 'tool-section-panel subagent-grant-panel';
        panel.dataset.saProfile = profile;
        panel.innerHTML = `
            <div class="subagent-grant-panel-head">
                <span class="subagent-badge profile-${_saEsc(profile)}">${_saEsc(profile)}</span>
                <span class="dim">${activeSet.size} active</span>
                <button type="button" class="ct-icon-btn" data-sa-reset="${_saEsc(profile)}" title="Reset ${_saEsc(profile)} grants to defaults">
                    <span class="icon" style="font-size:15px;">restart_alt</span>
                </button>
            </div>
            <input type="text" class="subagent-grant-filter" data-sa-filter="${_saEsc(profile)}" placeholder="Filter tools…" autocomplete="off">
            ${profile === 'critic' ? '<p class="subagent-grant-note">Vision-dependent tools vary by critic member model; this preview uses the union of member capabilities.</p>' : _saCoreSummary(coreNames, hasVision)}
            <div class="subagent-grant-list" data-sa-list="${_saEsc(profile)}">
                ${sorted.map(e => _saGrantRow(profile, e, grantedSet, hasVision)).join('')}
            </div>
            ${sorted.length ? '' : '<div class="dim subagent-grant-note">No additional read-only tools are installed in this workspace.</div>'}
        `;
        frag.appendChild(panel);

        const blockedCount = sorted.filter(e => grantedSet.has(e.name) && _saRegistryDisabled(e.name)).length;
        summaryParts.push(`${profile}: ${activeSet.size} active${blockedCount ? `, ${blockedCount} blocked` : ''}`);
    }

    host.innerHTML = '';
    host.appendChild(frag);
    host.dataset.saRendered = '1';

    const summaryEl = document.getElementById('subagent-grant-summary');
    if (summaryEl) summaryEl.textContent = summaryParts.join(' · ');

    if (prev) _saRestoreState(host, prev);
    _saBindMatrix(host);
}

// Delegated once onto the container: rows are replaced on every change, so listeners
// must not live on them.
function _saBindMatrix(host) {
    if (host._saMatrixBound) return;
    host._saMatrixBound = true;

    host.addEventListener('click', (e) => {
        const sw = e.target.closest('.s-switch.subagent-grant-check[data-sa-grant-tool]');
        if (!sw || sw.disabled) return;
        const profile = sw.closest('[data-sa-profile]')?.dataset?.saProfile;
        const toolName = sw.dataset.saGrantTool;
        if (!profile || !toolName) return;
        const isOn = sw.getAttribute('aria-checked') !== 'true';
        const ok = window.subagentsCore?.setProfileGrant?.(profile, toolName, isOn);
        if (!ok) {
            window.showToast?.('Could not save the subagent grant.', 'error');
            return;
        }
        renderSubagentToolMatrix();
    });

    host.addEventListener('click', (e) => {
        const resetBtn = e.target.closest('[data-sa-reset]');
        if (!resetBtn) return;
        e.preventDefault();
        e.stopPropagation();
        const profile = resetBtn.dataset.saReset;
        if (!profile) return;
        if (window.subagentsCore?.resetProfileGrants?.(profile)) {
            window.showToast?.(`Reset ${profile} grants to defaults.`, 'success');
            renderSubagentToolMatrix();
        } else {
            window.showToast?.('Could not reset grants — default grant list unavailable.', 'error');
        }
    });

    host.addEventListener('input', (e) => {
        const filter = e.target.closest('[data-sa-filter]');
        if (!filter) return;
        const panel = filter.closest('[data-sa-profile]');
        if (panel) _saApplyFilter(panel, filter.value);
    });
}

// --- AST_EXPORTS_START ---
window.renderSubagentToolMatrix = renderSubagentToolMatrix;
// --- AST_EXPORTS_END ---

export { renderSubagentToolMatrix };
