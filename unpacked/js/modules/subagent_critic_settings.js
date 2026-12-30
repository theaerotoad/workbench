// Settings > Subagents > Critic review.
// The ordered model UUID list is app configuration, not the models.json role-default
// envelope. Listeners are delegated once and rendering is safe to repeat on tab visits.

function _criticEsc(value) {
    return typeof window.escapeHTML === 'function'
        ? window.escapeHTML(String(value ?? ''))
        : String(value ?? '').replace(/[&<>'"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[c]));
}

function _criticConfiguredModels() {
    const raw = window.AppConfig?.get('subagent-critic-models', []);
    if (!Array.isArray(raw)) return [];
    return raw.map(id => String(id || '').trim()).filter(Boolean);
}

function _criticSetModels(models) {
    window.AppConfig?.set('subagent-critic-models', models.map(id => String(id || '').trim()).filter(Boolean));
    renderSubagentCriticSettings();
}

function renderSubagentCriticSettings() {
    const list = document.getElementById('settings-subagent-critic-models');
    if (!list) return;
    const models = _criticConfiguredModels();
    list.innerHTML = models.length ? models.map((id, index) => {
        const entry = typeof window.findModelEntryById === 'function' ? window.findModelEntryById(id) : null;
        const stale = !entry || (entry.type || 'llm') !== 'llm';
        const label = entry ? (entry.displayName || entry.name || id) : 'Unknown or non-LLM model';
        const provider = entry?.providerName || 'Model settings need repair';
        return `<div class="subagent-critic-model-row${stale ? ' is-stale' : ''}" data-critic-index="${index}" data-critic-id="${_criticEsc(id)}">
            <span class="dim" style="min-width:20px;">${index + 1}.</span>
            <span class="subagent-critic-model-main">
                <span class="subagent-critic-model-label">${_criticEsc(label)}${stale ? ' — stale/invalid' : ''}</span>
                <span class="dim subagent-critic-model-provider">${_criticEsc(provider)} · ${_criticEsc(id)}</span>
            </span>
            <button type="button" class="ct-icon-btn" data-critic-action="up" title="Move critic model up" ${index === 0 ? 'disabled' : ''}><span class="icon">arrow_upward</span></button>
            <button type="button" class="ct-icon-btn" data-critic-action="down" title="Move critic model down" ${index === models.length - 1 ? 'disabled' : ''}><span class="icon">arrow_downward</span></button>
            <button type="button" class="ct-icon-btn" data-critic-action="remove" title="Remove critic model"><span class="icon">close</span></button>
        </div>`;
    }).join('') : '<div class="dim subagent-grant-note">No models configured. One critic will use the ordinary default subagent model.</div>';

    const parallel = window.AppConfig?.get('subagent-critic-allow-parallel', 'false') === 'true';
    const toggle = document.getElementById('settings-subagent-critic-allow-parallel');
    if (toggle) {
        toggle.classList.toggle('s-switch--on', parallel);
        toggle.setAttribute('aria-checked', String(parallel));
    }
    const row = document.getElementById('settings-subagent-critic-max-concurrent-row');
    const input = document.getElementById('settings-subagent-critic-max-concurrent');
    if (row) row.style.opacity = parallel ? '' : '0.5';
    if (input) {
        input.disabled = !parallel;
        input.value = window.AppConfig?.get('subagent-critic-max-concurrent', '2') || '2';
    }
}

function _bindSubagentCriticSettings() {
    const list = document.getElementById('settings-subagent-critic-models');
    if (list && !list._criticBound) {
        list._criticBound = true;
        list.addEventListener('click', event => {
            const button = event.target.closest('[data-critic-action]');
            const row = event.target.closest('[data-critic-index]');
            if (!button || !row) return;
            event.preventDefault();
            event.stopPropagation();
            const index = Number(row.dataset.criticIndex);
            const models = _criticConfiguredModels();
            const action = button.dataset.criticAction;
            if (action === 'remove') models.splice(index, 1);
            if (action === 'up' && index > 0) [models[index - 1], models[index]] = [models[index], models[index - 1]];
            if (action === 'down' && index < models.length - 1) [models[index + 1], models[index]] = [models[index], models[index + 1]];
            _criticSetModels(models);
        });
    }

    const add = document.getElementById('settings-subagent-critic-add');
    if (add && !add._criticBound) {
        add._criticBound = true;
        add.addEventListener('click', event => {
            event.preventDefault();
            event.stopPropagation();
            if (typeof window.openToolModelPicker !== 'function') {
                window.showToast?.('Model picker is not available yet.', 'error');
                return;
            }
            window.openToolModelPicker(add, '', (id) => {
                if (!id) return;
                // Read at pick time, not picker-open time: another settings update may
                // have changed the ordered list while the picker was open.
                const models = _criticConfiguredModels();
                if (!models.includes(id)) models.push(id);
                _criticSetModels(models);
            }, { types: ['llm'] });
        });
    }

    const toggle = document.getElementById('settings-subagent-critic-allow-parallel');
    if (toggle && !toggle._criticBound) {
        toggle._criticBound = true;
        toggle.addEventListener('click', event => {
            event.preventDefault();
            event.stopPropagation();
            const next = toggle.getAttribute('aria-checked') !== 'true';
            window.AppConfig?.set('subagent-critic-allow-parallel', next ? 'true' : 'false');
            renderSubagentCriticSettings();
        });
    }

    const input = document.getElementById('settings-subagent-critic-max-concurrent');
    if (input && !input._criticBound) {
        input._criticBound = true;
        input.addEventListener('change', () => {
            const parsed = parseInt(input.value, 10);
            const value = Number.isFinite(parsed) ? Math.min(Math.max(parsed, 2), 8) : 2;
            input.value = String(value);
            window.AppConfig?.set('subagent-critic-max-concurrent', String(value));
        });
    }
}

function initSubagentCriticSettings() {
    renderSubagentCriticSettings();
    _bindSubagentCriticSettings();
}

function _bootSubagentCriticSettings() {
    initSubagentCriticSettings();
}
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', _bootSubagentCriticSettings, { once: true });
} else {
    _bootSubagentCriticSettings();
}

// --- AST_EXPORTS_START ---
window.renderSubagentCriticSettings = renderSubagentCriticSettings;
window.initSubagentCriticSettings = initSubagentCriticSettings;
// --- AST_EXPORTS_END ---

export { renderSubagentCriticSettings, initSubagentCriticSettings };
