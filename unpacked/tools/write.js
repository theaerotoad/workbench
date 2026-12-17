// write - tool definition.
const TOOL_META = {
    "name": "write",
    "description": "Create a new file, or fully overwrite an existing one (requires overwrite: true). For changes to an existing file, prefer edit. The result says whether the file was created or overwritten.",
    "parameters": {
        "type": "object",
        "properties": {
            "filepath": {
                "type": "string"
            },
            "content": {
                "type": "string",
                "description": "Full file content. Use an empty string to create an empty file.",
                "allowEmpty": true
            },
            "overwrite": {
                "type": "boolean",
                "description": "Required (true) to replace an existing file. Omit when creating a new file."
            }
        },
        "required": [
            "filepath",
            "content"
        ]
    },
    "modes": [
        "plan",
        "code"
    ],
    "permission": "ask",
    "toolBox": 1,
    "settings": [
        {
            "key": "previewLines",
            "label": "Preview Lines",
            "type": "number",
            "default": 12,
            "min": 0,
            "max": 200,
            "description": "How many lines of the written content are shown in the chat box."
        }
    ]
};

// --- UI helpers (display only, never sent to the model) ----------------------

function esc(s) {
    return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function pathHtml(fp) {
    const parts = String(fp || '').split('/');
    const name = parts.pop() || fp;
    const dir = parts.length ? parts.join('/') + '/' : '';
    return `<div class="tool-ui-path"><span class="tool-ui-path-dir">${esc(dir)}</span><span class="tool-ui-path-name">${esc(name)}</span></div>`;
}

function badge(text, colorVar) {
    return `<span class="tool-ui-badge" style="color:${colorVar}; background:color-mix(in srgb, ${colorVar} 15%, transparent);">${esc(text)}</span>`;
}

function errorHtml(fp, label, msg) {
    return `
        <div class="tool-ui-wrap">
            <div class="tool-ui-error-wrap">
                <div class="tool-ui-header-info">
                    <span class="icon" style="font-size:13px; color:var(--red); flex-shrink:0;">warning</span>
                    ${pathHtml(fp)}
                    ${badge(label, 'var(--red)')}
                </div>
                <span style="color:var(--dim); font-size:10px;">no changes applied</span>
            </div>
            <div class="tool-ui-error-msg">
                <span class="icon" style="font-size:12px;">error</span>
                <span>${esc(msg)}</span>
            </div>
        </div>`;
}

async function fail(api, fp, msg) {
    const clean = String(msg).replace(/^ERROR:\s*/, '');
    await api.showUI(errorHtml(fp, 'Write Failed', clean));
    return { output: `ERROR: ${clean}` };
}

function countLines(txt) {
    if (!txt) return 0;
    const n = txt.split('\n').length;
    return txt.endsWith('\n') ? n - 1 : n;
}

function normalizePath(p) {
    const rooted = stripRootPrefix(p);
    return String(rooted == null ? '' : rooted).trim().replace(/^\/+/, '');
}

function formatBytes(n) {
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

// --- Workspace-root tolerance (mirrors window.normalizeToolPath in js/modules/fs_utils.js) ----
// bash_run and py_run print the workspace root as /workspace/..., but this tool is keyed
// workspace-RELATIVE with no leading slash, so a copied path keeps `workspace` as a real path
// segment: reads 404, searches silently return zero matches, writes create phantom files.
// Deliberately narrow — the root token is only recognised behind a LEADING SLASH, so ordinary
// user directories named "workspace"/"workbench" are never touched, and neither is scratch
// space (/tmp, /home/user). Returns '' for the bare root (there is no valid non-empty reading
// of it) and records every correction so _pathNote() can tell the model. All copies of this
// block across the built-in tools are byte-identical on purpose;
// tests/test_workspace_path_normalization.py asserts it.
const _strippedPaths = [];

function stripRootPrefix(p) {
    if (typeof p !== 'string') return p;
    const s = p.trim().replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/^(?:\.\/)+/, '').replace(/^(?:\/\.)+(?=\/)/g, '');
    if (!s.startsWith('/')) return s;
    const m = /^\/workspace(?:\/([\s\S]*))?$/.exec(s);
    if (m) {
        const rest = (m[1] == null ? '' : m[1]).replace(/\/\.$/, '');
        if (rest === '' || rest === '.') return '';
        if (rest !== p) _stripNote(p, rest);
        return rest;
    }
    return s === '/' ? '' : s;
}

function _stripNote(from, to) {
    if (!_strippedPaths.some(e => e.from === from)) _strippedPaths.push({ from, to });
}

// Non-fatal notice for the model, in the existing "[note: ...]" idiom. Returns '' when nothing
// was corrected. Prepend to SUCCESSFUL output only — never to an ERROR return, so a failure
// stays the first thing the model reads.
function _pathNote() {
    if (!_strippedPaths.length) return '';
    const ex = _strippedPaths.slice(0, 3).map(e => `"${e.from}" -> "${e.to}"`).join(', ');
    const more = _strippedPaths.length > 3 ? ` (+${_strippedPaths.length - 3} more)` : '';
    return `[note: corrected ${_strippedPaths.length} bash-style path${_strippedPaths.length === 1 ? '' : 's'} \u2014 these tools take workspace-relative paths like "src/app.js", not the "/workspace/..." paths bash and py_run print. Corrected: ${ex}${more}. Use relative paths in later calls and subagent briefs.]`;
}

// --- Handler -----------------------------------------------------------------

async function handler(args, api) {
    // Correct the path once, up front: every use below (mode check, existence check, the actual
    // write) must see the same target, or the guard and the write disagree and a leading
    // "/workspace/" creates a phantom nested copy instead of the intended file.
    const fp = stripRootPrefix(args.filepath);

    if (api.mode === 'ask') return { output: "ERROR: Ask mode is strictly read-only. File modification is disabled. Switch to Code mode to apply changes." };
    if (!fp) {
        return { output: `ERROR: Invalid filepath. Pass a workspace-relative path such as "${api.planFile}" — the bare workspace root is not a file.` };
    }
    if (api.mode === 'plan' && normalizePath(fp) !== normalizePath(api.planFile)) {
        return { output: `ERROR: Plan mode can ONLY write to "${api.planFile}" (workspace-relative, with no leading slash or "/workspace/" prefix). You cannot create or modify other files until the plan is approved.` };
    }

    const header = `${fp}`;
    await api.setHeaderMsg(header);

    try {
        const content = args.content == null ? '' : String(args.content);

        // Remember what was there so the card can say "created" vs "overwritten".
        const existed = await api.fileExists(fp);
        let oldLineCount = null;
        if (existed) {
            try {
                if (!(await api.isBinary(fp))) {
                    const old = await api.readFile(fp);
                    if (typeof old === 'string' && !/^ERROR: [^\n]*$/.test(old)) oldLineCount = countLines(old.replace(/\r\n/g, '\n'));
                }
            } catch (e) { /* preview only */ }
        }

        // Guard against accidental overwrites. The plan file is exempt: plan mode rewrites it in full.
        const isPlanFile = !!api.planFile && normalizePath(fp) === normalizePath(api.planFile);
        if (existed && args.overwrite !== true && !isPlanFile) {
            return fail(api, fp, `${fp} already exists (${oldLineCount === null ? '?' : oldLineCount} line${oldLineCount === 1 ? '' : 's'}). Use edit for targeted changes, or call write again with overwrite: true to replace it.`);
        }

        const err = await api.writeFile(fp, content);
        if (err) return fail(api, fp, err);

        // --- Display -----------------------------------------------------------

        const normContent = content.replace(/\r\n/g, '\n');
        const lines = normContent === '' ? [] : normContent.split('\n');
        if (normContent.endsWith('\n')) lines.pop();
        const newLineCount = countLines(normContent);
        const bytes = new TextEncoder().encode(content).length;

        let previewLines = Number(await api.getSetting('previewLines'));
        if (!Number.isFinite(previewLines) || previewLines < 0) previewLines = 12;
        const shown = lines.slice(0, previewLines);
        const hidden = lines.length - shown.length;

        const rowsHtml = shown.map((l, i) => {
            const t = l.length > 300 ? l.slice(0, 300) + '…' : l;
            return `
                <div class="tool-ui-line-row" style="background:color-mix(in srgb, var(--green) 8%, transparent); color:var(--green);">
                    <div class="tool-ui-line-no" style="color:color-mix(in srgb, var(--green) 55%, transparent); border-right-color:color-mix(in srgb, var(--green) 20%, transparent);">${i + 1}</div>
                    <div style="width:20px; text-align:center; user-select:none; font-weight:700; color:color-mix(in srgb, var(--green) 80%, transparent); flex-shrink:0;">+</div>
                    <div class="tool-ui-line-content" style="color:inherit;">${esc(t)}</div>
                </div>`;
        }).join('');

        const moreHtml = hidden > 0
            ? `<div class="tool-ui-more" style="padding-left:62px;">… ${hidden} more line${hidden === 1 ? '' : 's'}</div>`
            : '';
        const emptyHtml = lines.length === 0
            ? `<div class="tool-ui-empty">(empty file)</div>`
            : '';
        const body = (rowsHtml || emptyHtml)
            ? `<div class="tool-ui-box">${rowsHtml}${emptyHtml}${moreHtml}</div>`
            : '';

        const statusText = existed
            ? `Overwrote file${oldLineCount !== null ? ` (was ${oldLineCount} line${oldLineCount === 1 ? '' : 's'})` : ''}`
            : 'Created new file';

        const displayHtml = `
            <div class="tool-ui-wrap">
                <div class="tool-ui-bar">
                    <div class="tool-ui-header-info">
                        <span class="icon" style="font-size:13px; color:var(--primary); flex-shrink:0;">${existed ? 'edit_document' : 'note_add'}</span>
                        ${pathHtml(fp)}
                        ${existed
                            ? badge('OVERWRITTEN', 'var(--yellow)')
                            : badge('NEW', 'var(--green)')}
                    </div>
                    <div class="tool-ui-header-stats">
                        <span style="color:var(--green); font-weight:600;">+${lines.length}</span>
                        <span style="color:var(--dim);">${formatBytes(bytes)}</span>
                    </div>
                </div>
                ${body}
                <div style="display:flex; align-items:center; justify-content:space-between; font-size:10.5px; color:var(--dim); padding:0 2px;">
                    <div style="display:flex; align-items:center; gap:4px;">
                        <span class="icon" style="font-size:12px; color:var(--green);">check_circle</span>
                        <span>${statusText}</span>
                    </div>
                    <span style="opacity:0.6;">${lines.length} line${lines.length === 1 ? '' : 's'}</span>
                </div>
            </div>`;

        await api.showUI(displayHtml);
        const pathNote = _pathNote();
        const plural = (n) => `${n} line${n === 1 ? '' : 's'}`;
        let resultText;
        if (!existed) {
            resultText = `Created ${fp} (${plural(newLineCount)})`;
        } else if (oldLineCount !== null) {
            resultText = `Overwrote existing file ${fp} (was ${plural(oldLineCount)}, now ${newLineCount})`;
        } else {
            resultText = `Overwrote existing file ${fp} (now ${plural(newLineCount)})`;
        }
        return { output: pathNote ? `${pathNote}\n\n${resultText}` : resultText, summary: header };
    } catch (e) {
        return fail(api, fp, e.message);
    }
}