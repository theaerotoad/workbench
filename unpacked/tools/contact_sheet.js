// contact_sheet - numbered thumbnail overview tool.
const TOOL_META = {
    "name": "contact_sheet",
    "description": "Overview many images at once: renders a numbered, labelled thumbnail grid for a directory or explicit file list as one image. Use this first to browse folders, then preview_image for detail. Paginate with offset. Animated SVGs show their first frame only.",
    "parameters": {
        "type": "object",
        "properties": {
            "path": { "type": "string", "description": "Directory to browse, or the workspace root when omitted." },
            "pattern": { "type": "string", "description": "Optional filename glob using * and ?, such as *.jpg." },
            "recursive": { "type": "boolean", "description": "Include images in subdirectories.", "default": false },
            "files": { "type": "array", "description": "Optional explicit image paths; overrides path and pattern.", "items": { "type": "string" } },
            "offset": { "type": "integer", "description": "Zero-based pagination offset.", "default": 0 },
            "limit": { "type": "integer", "description": "Images on this page, up to the configured maximum." }
        }
    },
    "modes": ["plan", "ask", "code"],
    "permission": "always",
    "toolBox": 1,
    "expanded": true,
    "require_vision": true,
    "settings": [
        { "key": "maxTiles", "label": "Max Tiles", "type": "number", "default": 24, "min": 4, "max": 64, "description": "Maximum images in one contact sheet." },
        { "key": "thumbSize", "label": "Thumbnail Size", "type": "number", "default": 256, "min": 96, "max": 512, "description": "Width and height of each square thumbnail tile." },
        { "key": "format", "label": "Image Encoding", "type": "select", "options": ["jpeg", "png", "auto"], "default": "jpeg", "description": "Encoding used for the combined sheet." },
        { "key": "jpegQuality", "label": "JPEG Quality (%)", "type": "number", "default": 80, "min": 30, "max": 100, "description": "Used for jpeg and auto encoding." }
    ]
};
function contactGlob(s) { return new RegExp('^' + String(s).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i'); }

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

function errorHtml(src, msg) {
    return `
        <div class="tool-ui-wrap">
            <div class="tool-ui-error-wrap">
                <div class="tool-ui-header-info">
                    <span class="icon" style="font-size:13px; color:var(--red); flex-shrink:0;">warning</span>
                    ${pathHtml(src)}
                    ${badge('Contact Sheet Failed', 'var(--red)')}
                </div>
            </div>
            <div class="tool-ui-error-msg">
                <span class="icon" style="font-size:12px;">error</span>
                <span>${esc(msg)}</span>
            </div>
        </div>`;
}

async function fail(api, src, msg) {
    const clean = String(msg).replace(/^ERROR:\s*/, '');
    await api.showUI(errorHtml(src, clean));
    return { output: `ERROR: ${clean}` };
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

async function handler(args, api) {
    const all = Array.isArray(args.files) ? args.files : (await api.listFiles()).filter(f => /\.(png|jpe?g|gif|bmp|webp|svg|ico)$/i.test(typeof f === 'string' ? f : f.path));
    const paths = all.map(f => typeof f === 'string' ? f : f.path).filter(Boolean).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    // stripRootPrefix first (see its comment) so "/workspace/imgs" scopes to imgs/ instead of a
    // phantom "workspace/imgs", while a real folder named "workspace" still works.
    const prefix = String(stripRootPrefix(String(args.path == null ? '' : args.path))).replace(/^\/+|\/+$/g, '');
    const filtered = Array.isArray(args.files) ? paths : paths.filter(fp => (!prefix || fp.startsWith(prefix + '/')) && (args.recursive || !fp.slice(prefix ? prefix.length + 1 : 0).includes('/')) && (!args.pattern || contactGlob(args.pattern).test(fp.split('/').pop())));
    const max = Math.min(64, Math.max(4, Number(await api.getSetting('maxTiles')) || 24));
    const offset = Math.max(0, Number(args.offset) || 0);
    const limitGiven = args.limit !== undefined && args.limit !== null && args.limit !== '';
    const limit = Math.min(max, Math.max(1, Number(args.limit) || max));
    const usingFiles = Array.isArray(args.files);
    // Echo the resolved scope, not the raw argument, so the card and the retry hint the tool
    // prints both name the directory that was actually searched.
    const src = usingFiles ? `${filtered.length} listed file(s)` : (prefix || '/');
    const page = filtered.slice(offset, offset + limit);
    if (!page.length) {
        return fail(api, src, offset && filtered.length
            ? `offset ${offset} is past the last image (${filtered.length} found under ${src}).`
            : `no images found under ${src}`);
    }
    await api.setHeaderMsg(`Building contact sheet: ${page.length} images...`);
    const sheet = await api.contactSheet(page, { thumb: Number(await api.getSetting('thumbSize')) || 256, format: await api.getSetting('format'), quality: (Number(await api.getSetting('jpegQuality')) || 80) / 100 });
    if (sheet?.error) return fail(api, src, sheet.error);
    if (!sheet?.dataUrl) return fail(api, src, 'contact sheet could not be built.');
    const lines = [];
    const pathNote = _pathNote();
    if (pathNote) lines.push(pathNote);
    if (limitGiven && Number(args.limit) > max) lines.push(`[note: limit capped at ${max} (maxTiles setting).]`);
    lines.push(`Contact sheet of ${src} (images ${offset + 1}-${offset + page.length} of ${filtered.length}; tiles ${sheet.tileWidth}px):`);
    if (sheet.tileWidth < 128) lines.push('[note: tiles were shrunk to fit 1568px; use a smaller limit for more detail.]');
    let errored = 0;
    (sheet.tiles || []).forEach((t, i) => {
        let line = `${i + 1}. ${t.filepath}`;
        if (t.sourceWidth && t.sourceHeight) line += ` (${t.sourceWidth}x${t.sourceHeight})`;
        if (t.noIntrinsicSize) line += ' [no intrinsic size; drawn to tile]';
        if (t.animated) line += ' [animated SVG: first frame only]';
        if (t.error) { errored++; line += ` ERROR: ${String(t.error).replace(/^ERROR:\s*/, '')}`; }
        lines.push(line);
    });
    if (errored) lines.push(`[note: ${errored} of ${page.length} tile(s) could not be shown (marked red).]`);
    const nextOffset = offset + page.length;
    if (nextOffset < filtered.length) {
        if (usingFiles) {
            lines.push(`More images: call contact_sheet again with the same files list and offset=${nextOffset}`);
        } else {
            const parts = [];
            if (args.path) parts.push(`path="${args.path}"`);
            if (args.pattern) parts.push(`pattern="${args.pattern}"`);
            if (args.recursive === true) parts.push('recursive=true');
            if (limitGiven) parts.push(`limit=${limit}`);
            parts.push(`offset=${nextOffset}`);
            lines.push(`More images: call contact_sheet(${parts.join(', ')})`);
        }
    } else {
        lines.push('This is the last page.');
    }
    lines.push('Use preview_image on specific files for full detail.');
    const label = `contact sheet ${offset + 1}-${offset + page.length}`;

    // --- Display card (never sent to the model) ---
    const rangeText = `${offset + 1}–${offset + page.length} of ${filtered.length}`;
    const capped = limitGiven && Number(args.limit) > max;
    const more = nextOffset < filtered.length;
    // The chat's click handler opens `.tool-preview-image-thumb[data-attachment-id]` in an editor tab
    // and rebuilds the image from the <img>, so the id only has to be unique.
    const attId = `csheet_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    const footerParts = [`${page.length} image${page.length === 1 ? '' : 's'}`, `tiles ${sheet.tileWidth}px`, '1 sheet sent'];
    const displayHtml = `
        <div class="tool-ui-wrap">
            <div class="tool-ui-bar">
                <div class="tool-ui-header-info">
                    <span class="icon" style="font-size:13px; color:var(--primary); flex-shrink:0;">grid_view</span>
                    ${usingFiles ? `<div class="tool-ui-path"><span class="tool-ui-path-name">${esc(src)}</span></div>` : pathHtml(src)}
                    ${badge(rangeText, 'var(--primary)')}
                    ${errored ? badge(`${errored} failed`, 'var(--red)') : ''}
                    ${capped ? badge(`capped at ${max}`, 'var(--yellow)') : ''}
                    ${more ? badge('more pages', 'var(--yellow)') : ''}
                </div>
                <div class="tool-ui-header-stats">
                    <span style="color:var(--dim); font-size:10px; flex-shrink:0;">${sheet.width}×${sheet.height}</span>
                </div>
            </div>
            <div style="padding:6px 2px;">
                <div class="tool-preview-image-thumb" data-attachment-id="${attId}" title="Click to open in a tab: ${esc(label)}">
                    <img src="${sheet.dataUrl}" alt="${esc(label)}" style="max-width:480px; max-height:420px; border-radius:6px; border:1px solid var(--border); display:block;">
                </div>
            </div>
            <div style="display:flex; align-items:center; justify-content:space-between; font-size:10.5px; color:var(--dim); padding:0 2px;">
                <div style="display:flex; align-items:center; gap:4px;">
                    <span class="icon" style="font-size:12px; color:var(--green);">check_circle</span>
                    <span>${esc(footerParts.join(' · '))}</span>
                </div>
            </div>
        </div>`;
    await api.showUI(displayHtml);

    return { output: lines.join('\n'), summary: `Contact sheet: ${src} (${page.length} of ${filtered.length})`, images: [{ url: sheet.dataUrl, label }], image: sheet.dataUrl };
}
