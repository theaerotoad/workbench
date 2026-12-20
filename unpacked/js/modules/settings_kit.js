/**
 * Settings Design Kit — pure HTML-string builders and small wiring helpers
 * for the Settings modal. No app state, no storage writes: callers pass
 * their own persistence callbacks (AppConfig.set, setToolPermission, ...).
 *
 * Builders emit `data-s-*` attributes so tests and callers can locate
 * controls without depending on ids. All dynamic values are escaped
 * through escapeHtml().
 *
 * Load order: registered in index.template.html before tools_ui.js,
 * viewers_ui.js, chat_models.js and tool_detail_ui.js.
 */

function escapeHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, c => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
    }[c]));
}

function sSection(opts = {}) {
    const idAttr = opts.id ? ` id="${escapeHtml(opts.id)}"` : '';
    const cls = 's-section' + (opts.danger ? ' s-section--danger' : '');
    const header = opts.label
        ? `<div class="s-section-header">${opts.icon ? `<span class="icon">${escapeHtml(opts.icon)}</span>` : ''}<span>${escapeHtml(opts.label)}</span>${opts.actions ? `<span class="s-section-header-actions">${opts.actions}</span>` : ''}</div>`
        : '';
    return `<section${idAttr} class="${cls}">${header}<div class="s-section-body">${opts.body || ''}</div></section>`;
}

function sField(opts = {}) {
    const classes = ['s-field'];
    if (opts.stacked) classes.push('s-field--stacked');
    if (opts.row) classes.push('s-field--row');
    const label = opts.label
        ? (opts.for ? `<label class="s-field-label" for="${escapeHtml(opts.for)}">${escapeHtml(opts.label)}</label>`
            : `<span class="s-field-label">${escapeHtml(opts.label)}</span>`)
        : '';
    const hint = opts.hint ? `<p class="s-field-hint">${opts.hint}</p>` : '';
    return `<div class="${classes.join(' ')}">${label}${opts.control || ''}${hint}</div>`;
}

function sSwitch(opts = {}) {
    const idAttr = opts.id ? ` id="${escapeHtml(opts.id)}"` : '';
    const checked = !!opts.checked;
    const labelAttr = opts.ariaLabel ? ` aria-label="${escapeHtml(opts.ariaLabel)}"` : '';
    const onchangeAttr = opts.onchangeId ? ` data-s-onchange="${escapeHtml(opts.onchangeId)}"` : '';
    // opts.attrs is trusted, pre-escaped attribute markup (e.g. data-s-setting-key)
    // inserted verbatim into the button tag, for callers that need extra hooks.
    return `<button type="button"${idAttr} class="s-switch${checked ? ' s-switch--on' : ''}" role="switch" aria-checked="${checked}"${labelAttr}${onchangeAttr}${opts.attrs || ''}><span class="s-switch-track"><span class="s-switch-thumb"></span></span>${opts.label ? `<span class="s-switch-text">${escapeHtml(opts.label)}</span>` : ''}</button>`;
}

function sSegmented(opts = {}) {
    const idAttr = opts.id ? ` id="${escapeHtml(opts.id)}"` : '';
    const onchangeAttr = opts.onchangeId ? ` data-s-onchange="${escapeHtml(opts.onchangeId)}"` : '';
    const segments = (opts.options || []).map(opt => {
        const value = typeof opt === 'string' ? opt : opt.value;
        const label = typeof opt === 'string' ? opt : (opt.label || opt.value);
        const active = value === opts.value;
        const cls = ['s-segment'];
        if (active) cls.push('s-segment--active');
        if (value === 'never') cls.push('s-segment--never');
        return `<button type="button" class="${cls.join(' ')}" data-s-value="${escapeHtml(value)}">${escapeHtml(label)}</button>`;
    }).join('');
    return `<span${idAttr} class="s-segmented" role="group"${opts.ariaLabel ? ` aria-label="${escapeHtml(opts.ariaLabel)}"` : ''}${onchangeAttr}>${segments}</span>`;
}

function sNumberField(opts = {}) {
    const idAttr = opts.id ? ` id="${escapeHtml(opts.id)}"` : '';
    const minAttr = opts.min !== undefined ? ` min="${escapeHtml(String(opts.min))}"` : '';
    const maxAttr = opts.max !== undefined ? ` max="${escapeHtml(String(opts.max))}"` : '';
    const stepAttr = opts.step !== undefined ? ` step="${escapeHtml(String(opts.step))}"` : '';
    const unitAttr = opts.unit ? ` data-s-unit="${escapeHtml(opts.unit)}"` : '';
    const control = `<input type="number" class="s-input"${idAttr} value="${escapeHtml(String(opts.value ?? ''))}"${minAttr}${maxAttr}${stepAttr}${unitAttr}${opts.disabled ? ' disabled' : ''}>`;
    return sField({ label: opts.label, hint: opts.hint, control, row: !opts.stacked, for: opts.id });
}

function sTextField(opts = {}) {
    const idAttr = opts.id ? ` id="${escapeHtml(opts.id)}"` : '';
    const control = `<input type="${opts.type === 'password' ? 'password' : 'text'}" class="s-input"${idAttr} value="${escapeHtml(String(opts.value ?? ''))}"${opts.placeholder ? ` placeholder="${escapeHtml(opts.placeholder)}"` : ''}${opts.disabled ? ' disabled' : ''}>`;
    return sField({ label: opts.label, hint: opts.hint, control, stacked: opts.stacked, row: !opts.stacked, for: opts.id });
}

function sSelect(opts = {}) {
    const idAttr = opts.id ? ` id="${escapeHtml(opts.id)}"` : '';
    const options = (opts.options || []).map(o => {
        const value = typeof o === 'string' ? o : o.value;
        const label = typeof o === 'string' ? o : (o.label || o.value);
        return `<option value="${escapeHtml(value)}"${value === opts.value ? ' selected' : ''}>${escapeHtml(label)}</option>`;
    }).join('');
    const control = `<select class="s-select"${idAttr}${opts.disabled ? ' disabled' : ''}>${options}</select>`;
    return sField({ label: opts.label, hint: opts.hint, control, stacked: opts.stacked, row: !opts.stacked, for: opts.id });
}

function sSlider(opts = {}) {
    const idAttr = opts.id ? ` id="${escapeHtml(opts.id)}"` : '';
    const labelId = opts.id ? `${opts.id}-label` : '';
    const label = opts.label
        ? `<label class="s-field-label" for="${escapeHtml(opts.id || '')}">${escapeHtml(opts.label)}</label>`
        : '';
    const control = `<span class="s-slider"><input type="range" class="s-input"${idAttr} min="${escapeHtml(String(opts.min))}" max="${escapeHtml(String(opts.max))}" step="${escapeHtml(String(opts.step ?? 1))}" value="${escapeHtml(String(opts.value))}"><span class="s-slider-value"${labelId ? ` id="${escapeHtml(labelId)}"` : ''}${opts.unit ? ` data-s-unit="${escapeHtml(opts.unit)}"` : ''}>${escapeHtml(String(opts.value))}${escapeHtml(opts.unit || '')}</span></span>`;
    return `<div class="s-field s-field--row">${label}${control}</div>`;
}

function sButton(opts = {}) {
    const kind = opts.kind === 'primary' || opts.kind === 'ghost' || opts.kind === 'danger' ? opts.kind : '';
    const cls = ['s-button'];
    if (kind) cls.push(`s-button--${kind}`);
    const idAttr = opts.id ? ` id="${escapeHtml(opts.id)}"` : '';
    const onclickAttr = opts.onclickId ? ` data-s-onclick="${escapeHtml(opts.onclickId)}"` : '';
    const titleAttr = opts.title ? ` title="${escapeHtml(opts.title)}"` : '';
    return `<button type="button"${idAttr} class="${cls.join(' ')}"${onclickAttr}${titleAttr}>${opts.icon ? `<span class="icon">${escapeHtml(opts.icon)}</span>` : ''}<span>${escapeHtml(opts.label || '')}</span></button>`;
}

function sBadge(opts = {}) {
    const kind = opts.kind ? ` s-badge--${escapeHtml(opts.kind)}` : '';
    const titleAttr = opts.title ? ` title="${escapeHtml(opts.title)}"` : '';
    const icon = opts.icon ? `<span class="icon">${escapeHtml(opts.icon)}</span>` : '';
    return `<span class="s-badge${kind}"${titleAttr}>${icon}${escapeHtml(opts.label || '')}</span>`;
}

function sListRow(opts = {}) {
    const idAttr = opts.id ? ` id="${escapeHtml(opts.id)}"` : '';
    return `<div${idAttr} class="s-list-row">${opts.leading || ''}<span class="s-list-row-name">${escapeHtml(opts.name || '')}</span>${opts.badges || ''}${opts.trailing || ''}</div>`;
}

function sEmptyState(text) {
    return `<div class="s-empty">${text}</div>`;
}

function sBanner(opts = {}) {
    const kind = opts.kind === 'warning' || opts.kind === 'danger' ? opts.kind : 'info';
    const icon = opts.icon || (kind === 'danger' ? 'error' : kind === 'warning' ? 'warning' : 'info');
    return `<div class="s-banner s-banner--${kind}"><span class="icon">${escapeHtml(icon)}</span><span>${opts.message || ''}</span></div>`;
}

function sSubtabs(opts = {}) {
    const idAttr = opts.id ? ` id="${escapeHtml(opts.id)}"` : '';
    const tabs = (opts.tabs || []).map(tab => {
        const active = tab.pane === opts.active;
        return `<button type="button" class="s-subtab${active ? ' s-subtab--active' : ''}" data-pane="${escapeHtml(tab.pane)}">${tab.icon ? `<span class="icon">${escapeHtml(tab.icon)}</span>` : ''}<span>${escapeHtml(tab.label)}</span></button>`;
    }).join('');
    return `<span${idAttr} class="s-subtabs" role="tablist">${tabs}</span>`;
}

function sSettingRow(opts = {}) {
    // One row for a tool/viewer-declared setting: label + description, then a
    // kit control. Callers wire the control themselves (data-s-setting-key).
    const labelHtml = `<div class="s-field-label" title="${escapeHtml(opts.description || '')}"><span>${escapeHtml(opts.label || opts.key)}</span>${opts.description ? `<span class="s-field-hint">${escapeHtml(opts.description)}</span>` : ''}</div>`;
    let control = '';
    const keyAttr = ` data-s-setting-key="${escapeHtml(opts.key)}"`;
    if (opts.type === 'boolean') {
        control = sSwitch({ id: opts.id, checked: !!opts.value, ariaLabel: opts.label || opts.key, onchangeId: opts.onchangeId, attrs: keyAttr });
    } else if (opts.type === 'select') {
        control = `<select class="s-select"${opts.id ? ` id="${escapeHtml(opts.id)}"` : ''}${keyAttr}>${(opts.options || []).map(o => `<option value="${escapeHtml(o)}"${o === opts.value ? ' selected' : ''}>${escapeHtml(o)}</option>`).join('')}</select>`;
    } else if (opts.type === 'model') {
        control = `<button type="button" class="ct-model-btn"${opts.id ? ` id="${escapeHtml(opts.id)}"` : ''}${keyAttr}><span class="msb-name"></span><span class="msb-provider"></span><span class="icon msb-caret">expand_more</span></button>`;
    } else if (opts.type === 'number') {
        control = `<input type="number" class="s-input"${opts.id ? ` id="${escapeHtml(opts.id)}"` : ''} value="${escapeHtml(String(opts.value ?? ''))}"${opts.min !== undefined ? ` min="${opts.min}"` : ''}${opts.max !== undefined ? ` max="${opts.max}"` : ''}${opts.step !== undefined ? ` step="${escapeHtml(String(opts.step))}"` : ''}${keyAttr}>`;
    } else {
        control = `<input type="text" class="s-input"${opts.id ? ` id="${escapeHtml(opts.id)}"` : ''} value="${escapeHtml(String(opts.value ?? ''))}"${keyAttr}>`;
    }
    const cls = opts.type === 'boolean' ? 's-field s-field--row' : 's-field s-field--stacked';
    return `<div class="${cls}">${labelHtml}${control}</div>`;
}

// --- Wiring helpers (callers own persistence) ---

function wireSettingsSwitch(root, id, onChange) {
    const el = (root || document).querySelector(`#${CSS.escape(id)}`) || (root || document).getElementById(id);
    if (!el) return;
    el.addEventListener('click', () => {
        const isOn = el.getAttribute('aria-checked') !== 'true';
        el.setAttribute('aria-checked', String(isOn));
        el.classList.toggle('s-switch--on', isOn);
        onChange(isOn);
    });
}

function wireSettingsSegmented(root, id, onChange) {
    const el = (root || document).querySelector(`#${CSS.escape(id)}`) || (root || document).getElementById(id);
    if (!el) return;
    el.querySelectorAll('.s-segment').forEach(seg => {
        seg.addEventListener('click', () => {
            el.querySelectorAll('.s-segment').forEach(s => s.classList.remove('s-segment--active'));
            seg.classList.add('s-segment--active');
            onChange(seg.dataset.sValue);
        });
    });
}

function wireSettingsSlider(root, id, onChange) {
    const el = (root || document).querySelector(`#${CSS.escape(id)}`) || (root || document).getElementById(id);
    if (!el) return;
    el.addEventListener('input', () => {
        const label = el.parentElement ? el.parentElement.querySelector('.s-slider-value') : null;
        if (label) label.textContent = `${el.value}${label.dataset.sUnit || ''}`;
        onChange(el.value);
    });
}

// --- AST_EXPORTS_START ---
window.escapeHtml = escapeHtml;
window.sSection = sSection;
window.sField = sField;
window.sSwitch = sSwitch;
window.sSegmented = sSegmented;
window.sNumberField = sNumberField;
window.sTextField = sTextField;
window.sSelect = sSelect;
window.sSlider = sSlider;
window.sButton = sButton;
window.sBadge = sBadge;
window.sListRow = sListRow;
window.sEmptyState = sEmptyState;
window.sBanner = sBanner;
window.sSubtabs = sSubtabs;
window.sSettingRow = sSettingRow;
window.wireSettingsSwitch = wireSettingsSwitch;
window.wireSettingsSegmented = wireSettingsSegmented;
window.wireSettingsSlider = wireSettingsSlider;
// --- AST_EXPORTS_END ---

export {
    escapeHtml, sSection, sField, sSwitch, sSegmented, sNumberField, sTextField,
    sSelect, sSlider, sButton, sBadge, sListRow, sEmptyState, sBanner, sSubtabs,
    sSettingRow, wireSettingsSwitch, wireSettingsSegmented, wireSettingsSlider
};
