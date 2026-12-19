// --- abortToolRunsForSession.js ---
// [AST_MERGED]: ./js/worker.js

// Patch for visual tools disappearing when "Show code previews" is disabled
if (typeof document !== 'undefined' && !document.getElementById('fix-tool-ui-wrap')) {
    const style = document.createElement('style');
    style.id = 'fix-tool-ui-wrap';
    style.textContent = `body.hide-code-preview .tool-ui-wrap { display: block !important; }`;
    document.head.appendChild(style);
}

function abortToolRunsForSession(sid, reason = 'Aborted by user') {
    const isMainPool = (e) => (e.poolKey || 'main') === 'main';
    const mine = [...toolWorkerPending].filter(([, e]) => isMainPool(e) && e.sessionId === sid);
    if (!mine.length) return;

    for (const [runId, e] of mine) {
        toolWorkerPending.delete(runId);        // later api calls from the dead run get refused
        clearTimeout(e.timeoutId);
        if (e._cleanupAbort) e._cleanupAbort();
        try { e.abortCtrl && e.abortCtrl.abort(); } catch (_) {}   // cancels host-side fetches
        if (e.box) e.box.dataset.aborted = 'true';
        e.reject(Object.assign(new Error(reason), { aborted: true }));
    }

    // One shared 'main' worker: other sessions' main-pool runs die with it, so fail them cleanly instead of hanging.
    // Isolated pools (e.g. 'subagent:*') are left untouched.
    for (const [runId, e] of [...toolWorkerPending]) {
        if (!isMainPool(e)) continue;
        toolWorkerPending.delete(runId);
        clearTimeout(e.timeoutId);
        if (e._cleanupAbort) e._cleanupAbort();
        try { e.abortCtrl && e.abortCtrl.abort(); } catch (_) {}
        if (e.box) e.box.dataset.aborted = 'true';
        e.reject(new Error('Tool worker was restarted because another session was stopped. Please retry.'));
    }

    terminateWorkerPool('main', { failPending: false }); // kills JS, Pyodide, everything in the 'main' pool
    reapDeadPendingUI();
}

// --- AST_EXPORTS_START ---
window.abortToolRunsForSession = abortToolRunsForSession;
// --- AST_EXPORTS_END ---

// --- buildToolErrorTooltip.js ---
function buildToolErrorTooltip(iconEl, detail) {
    const tip = getSharedToolErrorTip();
    const d = truncateFailureDetail(detail);
    iconEl.addEventListener('mouseenter', () => {
        tip.textContent = d || '(no details)';
        const r = iconEl.getBoundingClientRect();
        tip.style.left = '0px';
        tip.style.top = '0px';
        tip.classList.add('visible');
        const w = tip.offsetWidth, h = tip.offsetHeight;
        let left = r.right - w + 4;
        let top = r.bottom + 4;
        if (left < 12) left = 12;
        if (top + h > window.innerHeight - 12) top = window.innerHeight - h - 12;
        tip.style.left = left + 'px';
        tip.style.top = top + 'px';
    });
    iconEl.addEventListener('mouseleave', () => {
        tip.classList.remove('visible');
    });
}

// --- AST_EXPORTS_START ---
window.buildToolErrorTooltip = buildToolErrorTooltip;
// --- AST_EXPORTS_END ---

// --- describeToolAction.js ---
function describeToolAction(name, args) {
    args = args || {};
    switch (name) {
        case 'read': return `Read ${args.filepath || ''}`;
        case 'edit': return `Edit ${args.filepath || ''}`;
        case 'write': return `Write ${args.filepath || ''}`;
        case 'grep': return `Search pattern "${args.pattern || ''}"`;
        case 'find': return `Find files "${args.pattern || ''}"`;
        case 'rename': {
            const fp = args.filepath || '';
            const target = args.new_name || '';
            const resolved = typeof window.resolveRenamePaths === 'function'
                ? window.resolveRenamePaths(fp, target)
                : null;
            if (resolved && !resolved.error) {
                const src = resolved.oldPath;
                const dst = resolved.newPath;
                const srcDir = src.includes('/') ? src.slice(0, src.lastIndexOf('/')) : '';
                const dstDir = dst.includes('/') ? dst.slice(0, dst.lastIndexOf('/')) : '';
                if (srcDir !== dstDir) return `Move ${src} to ${dst}`;
                return `Rename ${src} to ${target}`;
            }
            const isMove = String(target).replace(/\\/g, '/').includes('/');
            return `${isMove ? 'Move' : 'Rename'} ${fp} to ${target}`;
        }
        case 'delete': {
            const raw = String(args.filepath || '').trim().replace(/\\/g, '/');
            const normFp = raw.replace(/\/{2,}/g, '/').replace(/^(\.\/)+/, '').replace(/^\/+|\/+$/g, '');
            const displayPath = normFp || args.filepath || '';
            const meta = normFp && window.registry?.meta?.[normFp];
            const prefix = normFp ? normFp + '/' : '';
            let fileCount = 0;
            let hasChildren = false;
            if (prefix && window.registry?.meta) {
                for (const k of Object.keys(window.registry.meta)) {
                    if (k.startsWith(prefix)) {
                        hasChildren = true;
                        if (window.registry.meta[k]?.kind === 'file') fileCount++;
                    }
                }
            }
            const isDir = (meta && meta.kind === 'directory') || (!meta && hasChildren);
            if (isDir) {
                const countText = `${fileCount} file${fileCount === 1 ? '' : 's'}`;
                return args.recursive
                    ? `Delete directory ${displayPath} (${countText}, recursive)`
                    : `Delete directory ${displayPath} (${countText})`;
            }
            return args.recursive ? `Delete ${displayPath} (recursive)` : `Delete ${displayPath}`;
        }
        case 'preview_image':
        case 'PreviewImage': {
            if (Array.isArray(args.files) && args.files.length) {
                return `Preview ${args.files.length} image(s): ${args.files.map(f => f && f.filepath).join(', ')}`;
            }
            const hasCrop = [args.x, args.y, args.width, args.height].some(v => v !== undefined && v !== null);
            return `Preview ${args.filepath || ''}${hasCrop ? ` (region ${args.x || 0},${args.y || 0} ${args.width || '?'}x${args.height || '?'})` : ''}`;
        }
        case 'contact_sheet': return `Contact sheet ${args.files ? args.files.length + ' file(s)' : (args.path || '/')}${args.pattern ? ' ' + args.pattern : ''}${args.offset ? ' from #' + (args.offset + 1) : ''}`;
        case 'view_pdf': {
            const parts = [];
            if (args.pages) parts.push(`pages ${args.pages}`);
            if (args.mode && args.mode !== 'text') parts.push(`mode=${args.mode}`);
            const suffix = parts.length ? ` (${parts.join(', ')})` : '';
            return `View PDF ${args.filepath || ''}${suffix}`;
        }
        case 'view_office': {
            const parts = [];
            if (args.pages) parts.push(`pages ${args.pages}`);
            if (args.mode && args.mode !== 'text') parts.push(`mode=${args.mode}`);
            const suffix = parts.length ? ` (${parts.join(', ')})` : '';
            return `View Office ${args.filepath || ''}${suffix}`;
        }
        case 'subagent': {
            const act = (args.action || 'run').toLowerCase();
            if (act === 'status') return `Check subagent status${args.subagent_id ? ` (${args.subagent_id})` : ''}`;
            if (act === 'wait') return `Wait for subagents${Array.isArray(args.subagent_ids) && args.subagent_ids.length ? ` (${args.subagent_ids.join(', ')})` : ''}`;
            if (act === 'cancel') return `Cancel subagent ${args.subagent_id || ''}`.trim();
            const prof = args.profile || 'subagent';
            const brief = String(args.rationale || args.task || '').trim();
            const short = brief.length > 70 ? brief.slice(0, 67) + '…' : brief;
            return `Run ${prof} subagent${args.async ? ' (async)' : ''}${short ? `: ${short}` : ''}`;
        }
        default: {
            const preview = summarizeToolArgs(args);
            return `Run ${name}${preview ? `: ${preview}` : ''}`;
        }
    }
}

// --- AST_EXPORTS_START ---
window.describeToolAction = describeToolAction;
// --- AST_EXPORTS_END ---

// --- executeTool.js ---
async function executeTool(name, args, sessionId, runningBox) {
    const tool = toolRegistry[name];
    if (!tool) {
        const output = `ERROR: Unknown tool ${name}`;
        return { output, summary: summarizeToolError(output) };
    }
    if (tool.error) {
        const output = `ERROR: Tool "${name}" is broken: ${tool.error}`;
        return { output, summary: summarizeToolError(output) };
    }

    // Defense in depth: such tools aren't offered to text-only models, but a model can still
    // hallucinate a call (or the model may have been switched while a call was in flight).
    if (!isToolAvailableForVision(tool)) {
        const output = `ERROR: Tool "${name}" requires a vision-capable model, but the selected model does not support vision.`;
        return { output, summary: summarizeToolError(output) };
    }

    // write's overwrite guard, checked BEFORE asking permission so the user isn't prompted to approve
    // a call that would only fail. Mirrors tools/write.js (which still enforces it as the source of truth).
    // Skipped in plan/ask mode so write.js reports its mode restriction instead.
    const curMode = window.state && window.state.mode;
    if (name === 'write' && curMode !== 'plan' && curMode !== 'ask' && args && args.overwrite !== true && typeof args.filepath === 'string') {
        try {
            // The same root-normalization rule the tool itself applies (see fs_utils.normalizeToolPath),
            // so this pre-flight check tests the file write() will actually touch rather than a
            // phantom nested "workspace/…" copy of it.
            const normPath = (p) => {
                const r = typeof window.normalizeToolPath === 'function' ? window.normalizeToolPath(p) : null;
                const s = String((r && r.path) || p || '').trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/^\/+/, '');
                return r && r.bareRoot ? String(p || '') : s;
            };
            const fp = args.filepath;
            const isPlanFile = normPath(fp) === normPath(window.PLAN_FILE);
            const existsFn = window.TOOL_API_METHODS && window.TOOL_API_METHODS.fileExists;
            if (!isPlanFile && typeof existsFn === 'function' && await existsFn(name, [fp])) {
                const output = `ERROR: ${fp} already exists. Use edit for targeted changes, or call write again with overwrite: true to replace it.`;
                return { output, summary: summarizeToolError(output) };
            }
        } catch (_) { /* fall through: write.js enforces the guard itself */ }
    }

    const perm = await checkPermission(name, describeToolAction(name, args), sessionId);
    if (!perm.allowed) {
        const output = `ERROR: ${perm.error}`;
        return { output, summary: summarizeToolError(output) };
    }

    if (name === 'subagent' && window.subagentsCore && typeof window.subagentsCore.executeSubagentTool === 'function') {
        try {
            return await window.subagentsCore.executeSubagentTool(args, sessionId, runningBox);
        } catch (e) {
            const output = `ERROR: Subagent failed: ${e.message || String(e)}`;
            return { output, summary: summarizeToolError(output) };
        }
    }

    try {
        const result = await runToolInWorker(name, tool, args, sessionId, runningBox);
        const output = result.output === undefined ? '(no output)' : String(result.output);
        const out = { output };
        if (result.displayHtml) out.displayHtml = result.displayHtml;
        if (result.summary) out.summary = result.summary;
        else if (output.startsWith('ERROR:')) out.summary = summarizeToolError(output);

        // Multimodal: accept legacy `image` (string) and/or new `images` array.
        // `images` items: a data-URL string, or { url, label? }.
        const images = [];
        if (Array.isArray(result.images)) {
            for (const it of result.images) {
                if (!it) continue;
                if (typeof it === 'string') images.push({ url: it });
                else if (typeof it.url === 'string') images.push({ url: it.url, label: it.label });
            }
        }
        if (images.length === 0 && typeof result.image === 'string' && result.image) {
            images.push({ url: result.image });
        }
        if (images.length) {
            out.__imagesDataUrls = images;          // new: [{ url, label? }, ...]
            out.__imageDataUrl = images[0].url;     // legacy single-image compat
        }
        return out;
    } catch(e) {
        const output = `ERROR: Tool "${name}" failed: ${e.message}`;
        return { output, summary: summarizeToolError(output) };
    }
}

// --- AST_EXPORTS_START ---
window.executeTool = executeTool;
// --- AST_EXPORTS_END ---

// --- extractPartialJSONStringField.js ---
function extractPartialJSONStringField(partialJson, fieldName) {
    if (!partialJson) return null;
    const keyPat = `"${fieldName}"`;
    const keyIdx = partialJson.indexOf(keyPat);
    if (keyIdx === -1) return null;

    let i = keyIdx + keyPat.length;
    while (i < partialJson.length && partialJson[i] !== ':') i++;
    if (i >= partialJson.length) return null;
    i++;
    while (i < partialJson.length && /\s/.test(partialJson[i])) i++;
    if (i >= partialJson.length || partialJson[i] !== '"') return null;
    i++;

    let out = '';
    while (i < partialJson.length) {
        const ch = partialJson[i];
        if (ch === '"') {
            return out;
        }
        if (ch === '\\') {
            const next = partialJson[i + 1];
            if (next === undefined) {
                return out;
            }
            switch (next) {
                case 'n': out += '\n'; i += 2; break;
                case 't': out += '\t'; i += 2; break;
                case 'r': out += '\r'; i += 2; break;
                case '"': out += '"'; i += 2; break;
                case '\\': out += '\\'; i += 2; break;
                case '/': out += '/'; i += 2; break;
                case 'b': out += '\b'; i += 2; break;
                case 'f': out += '\f'; i += 2; break;
                case 'u': {
                    const hex = partialJson.slice(i + 2, i + 6);
                    if (hex.length < 4) return out;
                    out += String.fromCharCode(parseInt(hex, 16));
                    i += 6;
                    break;
                }
                default:
                    out += next; i += 2; break;
            }
            continue;
        }
        out += ch;
        i++;
    }
    return out;
}

// --- AST_EXPORTS_START ---
window.extractPartialJSONStringField = extractPartialJSONStringField;
// --- AST_EXPORTS_END ---

// --- getSharedToolErrorTip.js ---
function getSharedToolErrorTip() {
    if (_sharedToolErrorTip) return _sharedToolErrorTip;
    const tip = document.createElement('div');
    tip.className = 'tool-error-tooltip';
    document.body.appendChild(tip);
    _sharedToolErrorTip = tip;
    return tip;
}

// --- AST_EXPORTS_START ---
window.getSharedToolErrorTip = getSharedToolErrorTip;
// --- AST_EXPORTS_END ---

// --- getToolTimeoutMs.js ---
function getToolTimeoutMs() {
    const sec = parseInt(AppConfig.get('tool-timeout', '120'), 10);
    if (!Number.isFinite(sec) || sec <= 0) return TOOL_TIMEOUT_DEFAULT_MS;
    return Math.min(Math.max(sec, 5), 3600) * 1000;
}

// --- AST_EXPORTS_START ---
window.getToolTimeoutMs = getToolTimeoutMs;
// --- AST_EXPORTS_END ---

// --- liveRenderToolBody.js ---
// Streams a transient HTML frame into a RUNNING tool box (api.showUI(html, {live:true})).
// The frame is never stored: the tool's final displayHtml replaces it when the run ends.
// Elements marked data-live-scroll keep their scroll position, or stay pinned to the bottom if they were there.
function liveRenderToolBody(entry, html) {
    if (window.AppConfig && window.AppConfig.get('show-code-preview', 'true') === 'false') {
        const tName = entry && entry.toolName;
        if (tName && ['read', 'edit', 'write', 'grep', 'find', 'rename', 'delete'].includes(tName)) return;
    }
    const box = entry && entry.box;
    if (!box || !box.isConnected || !box.classList.contains('running-tool-box')) return;
    const body = box.querySelector('.tool-box-body');
    if (!body) return;
    const prev = [...body.querySelectorAll('[data-live-scroll]')].map(el => ({
        top: el.scrollTop,
        pinned: el.scrollHeight - el.scrollTop - el.clientHeight < 24
    }));
    const liveTarget = body.querySelector('.tool-live-frame') || body;
    liveTarget.innerHTML = normalizeBlockHTML(String(html));
    body.querySelectorAll('[data-live-scroll]').forEach((el, i) => {
        const st = prev[i];
        el.scrollTop = (!st || st.pinned) ? el.scrollHeight : st.top;
    });
    smartScroll();
}

// --- AST_EXPORTS_START ---
window.liveRenderToolBody = liveRenderToolBody;
// --- AST_EXPORTS_END ---

// --- markToolGroupFailed.js ---
function markToolGroupFailed(container, toolName, detail) {
    if (!container) return;
    const header = container.querySelector('.tool-group-header');
    if (!header) return;
    if (!container.classList.contains('failed')) container.classList.add('failed');
    const failures = container._toolGroupFailures || (container._toolGroupFailures = []);
    failures.push({ tool: toolName || 'tool', detail: truncateFailureDetail(detail) });

    // Newer group headers carry a single result icon (check/error) managed by
    // the runner's finalizeToolGroupResult; failures just tint it red there,
    // so skip the legacy indicator entirely for those headers. The legacy
    // .tool-group-fail-indicator path only applies to headers without one.
    if (header.querySelector('.tool-group-result-icon')) return;
    let indicator = header.querySelector('.tool-group-fail-indicator');
    if (!indicator) {
        indicator = document.createElement('span');
        indicator.className = 'icon tool-group-fail-indicator';
        indicator.textContent = 'error';
        header.appendChild(indicator);
        indicator.addEventListener('mouseenter', () => {
            const tip = indicator.querySelector('.tool-group-fail-tooltip');
            if (tip) tip.classList.add('visible');
        });
        indicator.addEventListener('mouseleave', () => {
            const tip = indicator.querySelector('.tool-group-fail-tooltip');
            if (tip) tip.classList.remove('visible');
        });
    }

    let itemsHtml = '';
    failures.forEach(f => {
        itemsHtml += `<div class="tip-item"><span class="tip-tool-name">${escapeHTML(f.tool)}</span> ${escapeHTML(f.detail || '(no details)')}</div>`;
    });
    const oldTip = indicator.querySelector('.tool-group-fail-tooltip');
    if (oldTip) oldTip.remove();
    indicator.insertAdjacentHTML('beforeend', `<div class="tool-group-fail-tooltip">${itemsHtml}</div>`);
}

// --- AST_EXPORTS_START ---
window.markToolGroupFailed = markToolGroupFailed;
// --- AST_EXPORTS_END ---

// --- rehydrateToolErrorTooltips.js ---
function rehydrateToolErrorTooltips() {
    document.querySelectorAll('.tool-box.error-box').forEach(box => {
        const iconEl = box.querySelector('.tool-error-icon');
        if (!iconEl || iconEl._tipRehydrated) return;
        const outEl = box.querySelector('.tool-box-body .tool-output-text');
        let detail = outEl ? outEl.textContent : '';
        detail = detail.replace(/^\s*\[result\]\s*/i, '');
        iconEl._tipRehydrated = true;
        buildToolErrorTooltip(iconEl, detail);
    });
    document.querySelectorAll('.tool-group.failed .tool-group-fail-indicator').forEach(indicator => {
        if (indicator._tipRehydrated) return;
        indicator._tipRehydrated = true;
        indicator.addEventListener('mouseenter', () => {
            const tip = indicator.querySelector('.tool-group-fail-tooltip');
            if (tip) tip.classList.add('visible');
        });
        indicator.addEventListener('mouseleave', () => {
            const tip = indicator.querySelector('.tool-group-fail-tooltip');
            if (tip) tip.classList.remove('visible');
        });
    });
}

// --- AST_EXPORTS_START ---
window.rehydrateToolErrorTooltips = rehydrateToolErrorTooltips;
// --- AST_EXPORTS_END ---

// --- renderPendingToolPreview.js ---
function renderPendingToolPreview(toolBuffer, sessionId) {
    const sid = sessionId || state.activeSessionId;
    if (sid !== state.activeSessionId) return;
    const entries = Object.values(toolBuffer).filter(t => t.name);
    if (!entries.length) return;

    const last = entries[entries.length - 1];
    const rawArgs = last.args || '';

    let preview = extractPartialJSONStringField(rawArgs, 'content');
    if (preview === null) preview = extractPartialJSONStringField(rawArgs, 'replace_block');
    if (preview === null) preview = extractPartialJSONStringField(rawArgs, 'code');
    if (preview === null) preview = extractPartialJSONStringField(rawArgs, 'command');
    if (preview === null) preview = rawArgs;
    if (!preview) return;

    const lastLine = preview.trim().split('\n').pop();
    if (lastLine) updateSpinnerText(`${last.name}: ${lastLine}`, sid);
}

// --- AST_EXPORTS_START ---
window.renderPendingToolPreview = renderPendingToolPreview;
// --- AST_EXPORTS_END ---

// --- formatToolArgsHTML.js ---
function formatToolArgsHTML(args) {
    let formattedJson = '';
    let countLabel = '';
    let isEmpty = false;

    if (args && typeof args === 'object') {
        const keys = Object.keys(args);
        if (keys.length === 0) {
            isEmpty = true;
            countLabel = '0 args';
            formattedJson = '{}';
        } else {
            countLabel = `${keys.length} ${keys.length === 1 ? 'arg' : 'args'}`;
            try {
                formattedJson = JSON.stringify(args, null, 2);
            } catch (_) {
                formattedJson = String(args);
            }
        }
    } else if (typeof args === 'string' && args.trim()) {
        try {
            const parsed = JSON.parse(args);
            if (parsed && typeof parsed === 'object') {
                const keys = Object.keys(parsed);
                if (keys.length === 0) {
                    isEmpty = true;
                    countLabel = '0 args';
                    formattedJson = '{}';
                } else {
                    countLabel = `${keys.length} ${keys.length === 1 ? 'arg' : 'args'}`;
                    formattedJson = JSON.stringify(parsed, null, 2);
                }
            } else {
                countLabel = '1 arg';
                formattedJson = JSON.stringify(parsed, null, 2);
            }
        } catch (_) {
            countLabel = 'raw';
            formattedJson = args;
        }
    } else {
        isEmpty = true;
        countLabel = '0 args';
        formattedJson = '{}';
        args = {};
    }

    return `
        <details class="tool-args-details${isEmpty ? ' is-empty' : ''}">
            <summary class="tool-args-summary">
                <span class="icon icon-chevron">expand_more</span>
                <span class="tool-args-label">Arguments</span>
                <span class="tool-args-count">${countLabel}</span>
                <button type="button" class="btn-copy-args" title="Copy arguments JSON" onclick="copyToolArgs(this, event)">
                    <span class="icon">content_copy</span>
                </button>
            </summary>
            <div class="tool-args-content">
                <pre class="tool-args-code">${escapeHTML(formattedJson)}</pre>
            </div>
        </details>
    `;
}

// --- AST_EXPORTS_START ---
window.formatToolArgsHTML = formatToolArgsHTML;
// --- AST_EXPORTS_END ---

// --- copyToolArgs.js ---
function copyToolArgs(btn, ev) {
    if (ev) {
        ev.stopPropagation();
        ev.preventDefault();
    }
    const details = btn ? btn.closest('.tool-args-details') : null;
    if (!details) return;
    const code = details.querySelector('.tool-args-code');
    if (!code) return;
    const text = code.textContent || '';
    if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(() => {
            if (typeof showToast === 'function') {
                showToast('Tool arguments copied', 'info', 1500);
            }
        }).catch(() => {});
    }
}

// --- AST_EXPORTS_START ---
window.copyToolArgs = copyToolArgs;
// --- AST_EXPORTS_END ---

// --- renderRunningToolBox.js ---
function renderRunningToolBox(toolName, args, container = null, sessionId, opts = {}) {
    const sid = sessionId || state.activeSessionId;
    const forceContainer = !!(opts && opts.forceContainer && container);
    if (!forceContainer && sid !== state.activeSessionId) return null;

    const box = document.createElement('div');
    box.className = 'tool-box done-box running-tool-box';

    let summaryText = "";


    const isBuiltinBadge = ['read', 'edit', 'write', 'grep', 'find', 'rename', 'delete'].includes(toolName);

    box.innerHTML = normalizeBlockHTML(`
        <div class="tool-box-header" style="cursor:default;">
            <span class="icon icon-chevron">expand_more</span>
            <span class="tool-badge ${isBuiltinBadge ? toolName : 'custom-tool'}">${escapeHTML(toolName)}</span>
            <span class="tool-summary">${escapeHTML(summaryText)}</span>
            <span class="spinner-icon running-tool-spinner" style="font-size:12px; margin-left:auto;">${frames[0]}</span>
            <span class="dim running-tool-label" style="font-size:11px;">running...</span>
        </div>
        <div class="tool-box-body">
            ${formatToolArgsHTML(args)}
            <div class="tool-live-frame"></div>
        </div>
    `);

    const gen = forceContainer ? null : getGenState(sid);
    const target = container ? (container.querySelector('.tool-group-body') || container) : term;
    if (!forceContainer && !container && gen && gen.spinEl && gen.spinEl.parentNode === term) {
        term.insertBefore(box, gen.spinEl);
    } else {
        target.appendChild(box);
    }

    const spinnerGlyph = box.querySelector('.running-tool-spinner');
    let runningFrame = 0;
    box._runningSpinnerInterval = setInterval(() => {
        if (!spinnerGlyph || (!forceContainer && !spinnerGlyph.isConnected) || (forceContainer && (!box.classList.contains('running-tool-box') || box.dataset.aborted === 'true'))) {
            clearInterval(box._runningSpinnerInterval);
            box._runningSpinnerInterval = null;
            return;
        }
        runningFrame = (runningFrame + 1) % frames.length;
        spinnerGlyph.innerText = frames[runningFrame];
    }, 80);

    if (!forceContainer) {
        reorderSpinnerToBottom(sid);
        smartScroll();
    }
    return box;
}

// --- AST_EXPORTS_START ---
window.renderRunningToolBox = renderRunningToolBox;
// --- AST_EXPORTS_END ---

// --- renderToolCallBox.js ---
function renderToolCallBox(toolName, args, resultOutput, isDone = false, isError = false, container = null, existingBox = null, sessionId, displayHtml = null, customSummary = null, opts = {}) {
    const sid = sessionId || state.activeSessionId;
    const forceContainer = !!(opts && opts.forceContainer && container);
    const gen = forceContainer ? null : getGenState(sid);
    stopRunningToolBox(existingBox);
    const box = existingBox || document.createElement('div');
    const isExpanded = isDone;
    box.className = `tool-box ${isExpanded ? 'done-box' : 'collapsed'} ${isError ? 'error-box' : ''}`;

    // A tool can set the header live (setHeaderMsg) and/or return a final summary;
    // either wins over the host's arg-based fallback.
    let summaryText = typeof customSummary === 'string' && customSummary
        ? customSummary
        : (isError ? (summarizeToolError(resultOutput) || "") : "");

    if (window.AppConfig && window.AppConfig.get('show-code-preview', 'true') === 'false') {
        if (['read', 'edit', 'write', 'grep', 'find', 'rename', 'delete'].includes(toolName)) {
            displayHtml = null;
        }
    }

    let innerContentHTML = '';

    if (displayHtml) {
        // Rich UI-only markup (e.g. HTML/image previews). This is never what was sent to
        // the model as the tool result — that's resultOutput, kept separate on purpose so
        // large rendered payloads don't get fed back into context.
        innerContentHTML = displayHtml;
    } else {
        innerContentHTML = `
            <div class="tool-output-text${isError ? ' error-output-text' : ''}">${escapeHTML(resultOutput || '(empty response)')}</div>
        `;
    }

    const statusIcon = isError ? 'error' : 'check';
    const statusColor = isError ? 'var(--red)' : 'var(--dim)';
    const isBuiltinBadge = ['read', 'edit', 'write', 'grep', 'find', 'rename', 'delete'].includes(toolName);

    box.innerHTML = normalizeBlockHTML(`
        <div class="tool-box-header">
            <span class="icon icon-chevron">expand_more</span>
            <span class="icon ${isError ? 'tool-error-icon' : ''}" style="font-size:14px; color:${statusColor};">${statusIcon}</span>
            <span class="tool-badge ${isBuiltinBadge ? toolName : 'custom-tool'}">${escapeHTML(toolName)}</span>
            <span class="tool-summary">${escapeHTML(summaryText)}</span>
        </div>
        <div class="tool-box-body">
            ${formatToolArgsHTML(args)}
            ${innerContentHTML}
        </div>
    `);
    if (isError) {
        const iconEl = box.querySelector('.tool-error-icon');
        if (iconEl) buildToolErrorTooltip(iconEl, resultOutput);
    }

    const target = container ? (container.querySelector('.tool-group-body') || container) : term;
    if (existingBox && (existingBox.isConnected || (forceContainer && existingBox.parentNode))) {
        // Updated in place inside its existing parent (including detached subagent roots).
    } else if (!forceContainer && !container && gen && gen.spinEl && gen.spinEl.parentNode === term) {
        term.insertBefore(box, gen.spinEl);
    } else {
        target.appendChild(box);
    }
    box.querySelectorAll('.tool-output-text').forEach(el => { el.scrollTop = el.scrollHeight; });
    if (!forceContainer) {
        reorderSpinnerToBottom(sid);
        smartScroll();
    }
    return box;
}

// --- AST_EXPORTS_START ---
window.renderToolCallBox = renderToolCallBox;
// --- AST_EXPORTS_END ---

// --- safeRenderToolCallBox.js ---
function safeRenderToolCallBox(toolName, args, resultOutput, isDone = false, isError = false, container = null, existingBox = null, sessionId, displayHtml = null, customSummary = null, opts = {}) {
    if (window.AppConfig && window.AppConfig.get('show-code-preview', 'true') === 'false') {
        if (['read', 'edit', 'write', 'grep', 'find', 'rename', 'delete'].includes(toolName)) {
            displayHtml = null;
        }
    }
    const sid = sessionId || state.activeSessionId;
    const forceContainer = !!(opts && opts.forceContainer && container);
    if (!forceContainer && sid !== state.activeSessionId) {
        const isBuiltinBadge = ['read', 'edit', 'write', 'grep', 'find', 'rename', 'delete'].includes(toolName);
        const errorIcon = isError ? '<span class="icon" style="font-size:14px; color:var(--red);">error</span>' : '';
        const fallbackSummary = typeof customSummary === 'string' && customSummary
            ? customSummary
            : (isError ? (summarizeToolError(resultOutput) || '') : JSON.stringify(args || {}).slice(0, 60));
        const html = `<div class="tool-box done-box ${isError ? 'error-box' : ''}">
            <div class="tool-box-header">
                <span class="icon icon-chevron">expand_more</span>
                ${errorIcon}
                <span class="tool-badge ${isBuiltinBadge ? toolName : 'custom-tool'}">${escapeHTML(toolName || 'tool')}</span>
                <span class="tool-summary">${escapeHTML(fallbackSummary)}</span>
            </div>
            <div class="tool-box-body">
                ${formatToolArgsHTML(args)}
                <div class="tool-output-text ${isError ? 'error-output-text' : ''}">${escapeHTML(String(resultOutput ?? '(no output)'))}</div>
            </div>
        </div>`;
        print(html, "", sid);
        return null;
    }
    try {
        return renderToolCallBox(toolName, args, resultOutput, isDone, isError, container, existingBox, sid, displayHtml, customSummary, opts);
    } catch (renderErr) {
        console.error('renderToolCallBox failed, falling back to plain output:', renderErr);
        try {
            stopRunningToolBox(existingBox);
            const box = existingBox || document.createElement('div');
            box.className = `tool-box done-box ${isError ? 'error-box' : ''}`;
            box.innerHTML = normalizeBlockHTML(`
                <div class="tool-box-header">
                    <span class="icon icon-chevron">expand_more</span>
                    <span class="icon tool-error-icon" style="font-size:14px; color:var(--red);">error</span>
                    <span class="tool-badge custom-tool">${escapeHTML(toolName || 'tool')}</span>
                    <span class="tool-summary">(display error)</span>
                </div>
                <div class="tool-box-body">
                    ${formatToolArgsHTML(args)}
                    <div class="tool-output-text error-output-text">${escapeHTML(String(resultOutput ?? '(no output)'))}</div>
                </div>
            `);
            if (isError) {
                const iconEl = box.querySelector('.tool-error-icon');
                if (iconEl) buildToolErrorTooltip(iconEl, resultOutput);
            }
            if (!existingBox) {
                const gen = forceContainer ? null : getGenState(sid);
                const target = container ? (container.querySelector('.tool-group-body') || container) : term;
                if (!forceContainer && !container && gen && gen.spinEl && gen.spinEl.parentNode === term) {
                    term.insertBefore(box, gen.spinEl);
                } else {
                    target.appendChild(box);
                }
            }
            return box;
        } catch (fallbackErr) {
            console.error('safeRenderToolCallBox fallback also failed:', fallbackErr);
            return null;
        }
    }
}

// --- AST_EXPORTS_START ---
window.safeRenderToolCallBox = safeRenderToolCallBox;
// --- AST_EXPORTS_END ---

// --- stopRunningToolBox.js ---
function stopRunningToolBox(box) {
    if (box && box._runningSpinnerInterval) {
        clearInterval(box._runningSpinnerInterval);
        box._runningSpinnerInterval = null;
    }
}

// --- AST_EXPORTS_START ---
window.stopRunningToolBox = stopRunningToolBox;
// --- AST_EXPORTS_END ---

// --- summarizeToolArgs.js ---
function summarizeToolArgs(args) {
    const firstVal = Object.values(args || {})[0];
    return typeof firstVal === 'string'
        ? firstVal.slice(0, 70)
        : JSON.stringify(args || {}).slice(0, 60);
}

// --- AST_EXPORTS_START ---
window.summarizeToolArgs = summarizeToolArgs;
// --- AST_EXPORTS_END ---

// --- summarizeToolError.js ---
// Turns a raw "ERROR: ..." output string into a short, header-friendly summary.
// Keeps the header from either duplicating the full body text verbatim or falling
// back to a generic arg dump when a tool actually failed.
function summarizeToolError(errText) {
    if (!errText) return null;
    const stripped = String(errText).replace(/^ERROR:\s*/i, '').trim();
    if (!stripped) return null;
    const firstLine = stripped.split('\n')[0];
    return firstLine.length > 120 ? firstLine.slice(0, 117) + '…' : firstLine;
}

// --- AST_EXPORTS_START ---
window.summarizeToolError = summarizeToolError;
// --- AST_EXPORTS_END ---

// --- truncateFailureDetail.js ---
function truncateFailureDetail(detail) {
    if (typeof detail !== 'string') return '';
    let s = detail.replace(/\s+/g, ' ').trim();
    if (!s) return '';
    return s.length > 120 ? s.slice(0, 117) + '…' : s;
}

// --- AST_EXPORTS_START ---
window.truncateFailureDetail = truncateFailureDetail;
// --- AST_EXPORTS_END ---
