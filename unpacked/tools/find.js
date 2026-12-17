// find - tool definition.
const TOOL_META = {
    "name": "find",
    "description": "Find files by filename/path pattern or extension (e.g. *.html, demo.rs, src/*.py). Patterns with a '/' match that folder at any depth unless they start with '/', which anchors to the workspace root. Shows file sizes and line counts for text files.",
    "parameters": {
        "type": "object",
        "properties": {
            "pattern": {
                "type": "string",
                "description": "Glob or substring. '*.py' matches file names anywhere; 'src/*.py' matches that folder at any depth; '/src/*.py' anchors to the workspace root; no wildcard = case-insensitive substring of the path."
            },
            "path": {
                "type": "string",
                "description": "Optional workspace-relative directory prefix to restrict the search (e.g. src/utils)."
            }
        },
        "required": [
            "pattern"
        ]
    },
    "modes": [
        "plan",
        "ask",
        "code"
    ],
    "permission": "always",
    "toolBox": 1,
    "settings": [
        {
            "key": "previewLines",
            "label": "Preview Files",
            "type": "number",
            "default": 30,
            "min": 0,
            "max": 500,
            "description": "How many file paths are shown in the chat box (the model always receives the full list)."
        },
        {
            "key": "maxStat",
            "label": "Max Stat Entries",
            "type": "number",
            "default": 200,
            "min": 0,
            "max": 5000,
            "description": "Maximum number of matched files to stat and count lines for; extra matches list the path only."
        },
        {
            "key": "lineCountMaxBytes",
            "label": "Line Count Size Cap (bytes)",
            "type": "number",
            "default": 2097152,
            "min": 0,
            "max": 52428800,
            "description": "Maximum text file size in bytes for counting lines (default 2 MB)."
        }
    ]
};

// --- Pure helpers ------------------------------------------------------------

const READ_LIMIT_DEFAULT = 500;

function countLines(txt) {
    if (!txt) return 0;
    const n = txt.split('\n').length;
    return txt.endsWith('\n') ? n - 1 : n;
}

// stripRootPrefix MUST run first: the trailing replace() drops the leading slash that is the
// only thing telling "/workspace/pkg" (bash's root) apart from "workspace/pkg" (a real folder).
function normalizePathPrefix(raw) {
    if (!raw || typeof raw !== 'string') return '';
    const rooted = stripRootPrefix(raw);
    if (rooted === '') return '';                       // the bare root: search everything
    return rooted.replace(/^\/+|\/+$/g, '');
}

function globToRegex(glob, pathScoped) {
    let re = '^';
    for (let i = 0; i < glob.length; i++) {
        const ch = glob[i];
        if (ch === '*') {
            if (glob[i + 1] === '*') {
                if (glob[i + 2] === '/') {
                    re += '(?:.*/)?';
                    i += 2;
                } else {
                    re += '.*';
                    i += 1;
                }
            } else {
                re += pathScoped ? '[^/]*' : '.*';
            }
        } else if (ch === '?') {
            re += pathScoped ? '[^/]' : '.';
        } else {
            re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
        }
    }
    re += '$';
    return new RegExp(re, 'i');
}

function compileFindPattern(rawPattern) {
    const stated = String(rawPattern || '').trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '');
    const stripped = stripRootPrefix(stated);
    // A pattern can arrive as a bash path ("/workspace/src/*.py"), which anchors against a
    // "workspace" folder that does not exist and silently matches nothing — the same failure class
    // as path=. stripRootPrefix removes only the root token, so a relative "workspace/*.py" (a real
    // folder) is untouched, and anchoring is preserved because what the caller wrote did start with
    // a slash. A bare "/workspace" strips to '' and is therefore kept as the literal search term.
    const normalized = (typeof stripped === 'string' && stripped) ? stripped : stated;
    const anchored = stated.startsWith('/');
    const clean = normalized.replace(/^\/+/, '');
    if (!clean || clean === '*' || clean === '**' || clean === '**/*') {
        return () => true;
    }
    const hasWildcard = /[*?]/.test(clean);
    const hasSlash = clean.includes('/');
    if (hasWildcard) {
        // Unanchored slash patterns match that folder at any depth ('**/' becomes '(?:.*/)?').
        // A leading '/' anchors the pattern to the workspace root (or to path= when given).
        const source = hasSlash && !anchored && !clean.startsWith('**/') ? '**/' + clean : clean;
        // Anchoring is path-scoped even without a slash: '/foo.txt' means the file at the scope
        // root, not any foo.txt at any depth, so '*' must not cross '/' (pathScoped=true).
        const re = globToRegex(source, hasSlash || anchored);
        return (fp, relPath) => {
            if (hasSlash || anchored) return anchored ? re.test(relPath) : (re.test(relPath) || re.test(fp));
            const base = fp.split('/').pop() || fp;
            return re.test(base);
        };
    }
    const needle = clean.toLowerCase();
    return (fp, relPath) => relPath.toLowerCase().includes(needle) || fp.toLowerCase().includes(needle);
}

function formatSize(bytes) {
    if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return '';
    if (bytes < 1024) return `${bytes} B`;
    const kb = bytes / 1024;
    if (kb < 1024) {
        const num = kb >= 100 ? Math.round(kb) : parseFloat(kb.toFixed(1));
        return `${num} KB`;
    }
    const mb = kb / 1024;
    if (mb < 1024) {
        const num = mb >= 100 ? Math.round(mb) : parseFloat(mb.toFixed(1));
        return `${num} MB`;
    }
    const gb = mb / 1024;
    return `${parseFloat(gb.toFixed(1))} GB`;
}

function formatMetaSummary(entry, readLimit = READ_LIMIT_DEFAULT, lineCountMaxBytes = null) {
    if (!entry.statted) return '';
    const sizeStr = formatSize(entry.size);
    if (entry.isBinary) {
        return sizeStr ? `binary, ${sizeStr}` : 'binary';
    }
    if (entry.lineCount !== null) {
        const lineStr = `${entry.lineCount.toLocaleString('en-US')} line${entry.lineCount === 1 ? '' : 's'}`;
        const parts = sizeStr ? `${lineStr}, ${sizeStr}` : lineStr;
        if (entry.lineCount > readLimit) {
            return `${parts} — read returns ≤${readLimit} lines per call`;
        }
        return parts;
    }
    if (entry.lineCountSkipped) {
        const capStr = lineCountMaxBytes != null ? formatSize(lineCountMaxBytes) : 'size cap';
        return sizeStr ? `${sizeStr}, line count skipped (>${capStr})` : `line count skipped (>${capStr})`;
    }
    return sizeStr;
}

function formatFindLine(entry, readLimit, lineCountMaxBytes) {
    const meta = formatMetaSummary(entry, readLimit, lineCountMaxBytes);
    return meta ? `${entry.fp}  (${meta})` : entry.fp;
}

function isErrorResult(txt) {
    return typeof txt !== 'string' || (txt.length < 500 && /^ERROR: [^\n]*$/.test(txt));
}

// --- UI helpers (display only, never sent to the model) ----------------------

function esc(s) {
//    return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function pathHtml(fp) {
    const parts = String(fp || '').split('/');
    const name = parts.pop() || fp;
    const dir = parts.length ? parts.join('/') + '/' : '';
    return `<span class="tool-ui-path-dir">${esc(dir)}</span><span class="tool-ui-path-name">${esc(name)}</span>`;
}

function badge(text, colorVar) {
    return `<span class="tool-ui-badge" style="color:${colorVar}; background:color-mix(in srgb, ${colorVar} 15%, transparent);">${esc(text)}</span>`;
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
    const prefix = normalizePathPrefix(args.path);
    const matcher = compileFindPattern(args.pattern);
    const allFiles = await api.listFiles();

    const scopedFiles = prefix
        ? allFiles.filter(f => f === prefix || f.startsWith(prefix + '/'))
        : allFiles;

    const matches = scopedFiles.filter(f => {
        const rel = prefix && f.startsWith(prefix + '/') ? f.slice(prefix.length + 1) : f;
        return matcher(f, rel);
    });

    let maxStat = Number(await api.getSetting('maxStat'));
    if (!Number.isFinite(maxStat) || maxStat < 0) maxStat = 200;

    let lineCountMaxBytes = Number(await api.getSetting('lineCountMaxBytes'));
    if (!Number.isFinite(lineCountMaxBytes) || lineCountMaxBytes < 0) lineCountMaxBytes = 2097152;

    const scopeLabel = prefix ? `${args.pattern} in ${prefix}` : args.pattern;
    await api.setHeaderMsg(`Finding "${scopeLabel}" (${matches.length} matched)`);

    const canStat = typeof api.statFile === 'function';
    const entries = matches.map(fp => ({
        fp,
        statted: false,
        size: null,
        isBinary: false,
        lineCount: null,
        lineCountSkipped: false
    }));

    let readLimit = READ_LIMIT_DEFAULT;
    if (typeof api.getToolSetting === 'function') {
        try {
            const v = Number(await api.getToolSetting('read', 'maxLines'));
            if (Number.isFinite(v) && v >= 1) readLimit = v;
        } catch (e) { /* older host without getToolSetting: keep default */ }
    }

    const statCount = Math.min(entries.length, maxStat);
    const BATCH = 24;
    for (let i = 0; i < statCount; i += BATCH) {
        const slice = entries.slice(i, Math.min(i + BATCH, statCount));
        await Promise.all(slice.map(async (entry) => {
            const st = canStat ? await api.statFile(entry.fp) : null;
            if (!st) return;
            entry.statted = true;
            entry.size = typeof st.size === 'number' ? st.size : null;
            entry.isBinary = !!st.isBinary;
            if (!entry.isBinary && entry.size !== null && entry.size > lineCountMaxBytes) {
                entry.lineCountSkipped = true;
            }
            if (!entry.isBinary && entry.size !== null && entry.size <= lineCountMaxBytes) {
                const bin = await api.isBinary(entry.fp);
                if (bin) {
                    entry.isBinary = true;
                    return;
                }
                const txt = await api.readFile(entry.fp);
                if (!isErrorResult(txt)) {
                    entry.lineCount = countLines(txt);
                }
            }
        }));
    }

    const summary = prefix
        ? `"${args.pattern}" in ${prefix}: ${matches.length} file(s)`
        : `"${args.pattern}": ${matches.length} file(s)`;
    let output;
    if (entries.length) {
        output = entries.map(e => formatFindLine(e, readLimit, lineCountMaxBytes)).join('\n');
        if (entries.length > maxStat) {
            output = `[sizes/line counts shown for the first ${maxStat} of ${entries.length} files; narrow with path= or a more specific pattern]\n\n${output}`;
        }
    } else {
        const pat = String(args.pattern || '');
        output = pat.includes('/') || pat.includes('\\')
            ? `(no files matched; "dir/*.ext" matches that folder at any depth, a leading "/" anchors to the workspace root)`
            : `(no files matched "${pat}")`;
    }

    // A corrected path matters most when the result is empty: without the note a bad prefix
    // looks like "nothing matched" rather than "nothing exists at that path".
    const pathNote = _pathNote();
    if (pathNote) output = `${pathNote}\n\n${output}`;

    // --- Display ---------------------------------------------------------------

    let previewLimit = Number(await api.getSetting('previewLines'));
    if (!Number.isFinite(previewLimit) || previewLimit < 0) previewLimit = 30;
    const shown = entries.slice(0, previewLimit);
    const hidden = entries.length - shown.length;

    let rowsHtml = shown.map(entry => {
        const meta = formatMetaSummary(entry, readLimit, lineCountMaxBytes);
        const exceedsReadLimit = entry.lineCount !== null && entry.lineCount > readLimit;
        return `
        <div class="tool-ui-line-row" style="align-items:center; justify-content:space-between; padding:0 8px; gap:8px;">
            <div style="display:flex; align-items:center; gap:6px; min-width:0; overflow:hidden;">
                <span class="icon" style="font-size:12px; color:var(--dim); flex-shrink:0;">${entry.isBinary ? 'deployed_code' : 'draft'}</span>
                <div class="tool-ui-path">${pathHtml(entry.fp)}</div>
            </div>
            ${meta ? `<span style="color:${exceedsReadLimit ? 'var(--yellow)' : 'var(--dim)'}; font-size:10px; white-space:nowrap; flex-shrink:0;">${esc(meta)}</span>` : ''}
        </div>`;
    }).join('');
    if (hidden > 0) {
        rowsHtml += `<div class="tool-ui-more">… ${hidden} more file${hidden === 1 ? '' : 's'} (full list was sent to the model)</div>`;
    }
    if (!entries.length) {
        rowsHtml = `<div class="tool-ui-empty">(no files matched)</div>`;
    }

    const displayHtml = `
        <div class="tool-ui-wrap">
            <div class="tool-ui-bar">
                <div class="tool-ui-header-info">
                    <span class="icon" style="font-size:13px; color:var(--primary); flex-shrink:0;">find_in_page</span>
                    <div class="tool-ui-path" style="color:var(--fg); font-weight:600;">${esc(args.pattern)}</div>
                    ${prefix ? badge(prefix, 'var(--primary)') : ''}
                </div>
                <div class="tool-ui-header-stats">
                    <span style="color:${matches.length ? 'var(--green)' : 'var(--dim)'}; font-weight:600;">${matches.length} file${matches.length === 1 ? '' : 's'}</span>
                </div>
            </div>
            <div class="tool-ui-box">${rowsHtml}</div>
            <div style="display:flex; align-items:center; justify-content:space-between; font-size:10.5px; color:var(--dim); padding:0 2px;">
                <div style="display:flex; align-items:center; gap:4px;">
                    <span class="icon" style="font-size:12px; color:var(--green);">check_circle</span>
                    <span>Matched against ${scopedFiles.length} file${scopedFiles.length === 1 ? '' : 's'}${entries.length > maxStat ? ` (stats for first ${maxStat})` : ''}</span>
                </div>
            </div>
        </div>`;

    await api.showUI(displayHtml);
    return { output, summary };
}
