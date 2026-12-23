// --- applySearchReplace.js ---
// Applies a search/replace edit, preserving the file's LF/CRLF style and falling back to a trim-insensitive line match.
// Rejects ambiguous multi-matches unless opts.occurrence (1-based or 'all') or opts.replaceAll is specified.
// Returns { content, lineNumber, matchCount, replacedCount, matchLines }; throws on 0 matches or ambiguity.
function applySearchReplace(original, searchBlock, replaceBlock, opts = {}) {
    // Treat the file as CRLF if it contains any CRLF pair, otherwise LF.
    const usesCRLF = String(original == null ? '' : original).includes('\r\n');

    // Normalize all inputs to bare LF so matching is EOL-agnostic.
    const normalize = s => String(s == null ? '' : s).replace(/\r\n/g, '\n');

    // Convert a normalized (LF-only) result back to the file's EOL style.
    const toFileEol = s => usesCRLF ? s.replace(/\n/g, '\r\n') : s;

    const orig   = normalize(original);
    const sBlock = normalize(searchBlock);
    const rBlock = normalize(replaceBlock);

    if (sBlock === '') {
        throw new Error("search_block cannot be empty.");
    }

    const rawOcc = (opts && typeof opts === 'object') ? opts.occurrence : opts;
    const replaceAllFlag = !!(opts && typeof opts === 'object' && (opts.replaceAll === true || opts.replace_all === true));
    if (replaceAllFlag && rawOcc !== undefined && rawOcc !== null && rawOcc !== '' && rawOcc !== 'all') {
        throw new Error("Cannot specify both occurrence and replace_all.");
    }
    const replaceAll = replaceAllFlag || rawOcc === 'all';
    let occNum = null;
    if (!replaceAll && rawOcc !== undefined && rawOcc !== null && rawOcc !== '') {
        const n = Number(rawOcc);
        if (!Number.isInteger(n) || n < 1) {
            throw new Error(`Invalid occurrence "${rawOcc}": must be a positive integer (1-based) or "all".`);
        }
        occNum = n;
    }

    const selectMatches = (matches) => {
        const linesList = matches.map(m => m.line).join(', ');
        if (replaceAll) return matches;
        if (occNum !== null) {
            if (occNum > matches.length) {
                throw new Error(`search_block only matches ${matches.length} location${matches.length === 1 ? '' : 's'} (lines ${linesList}); cannot replace occurrence ${occNum}.`);
            }
            return [matches[occNum - 1]];
        }
        if (matches.length > 1) {
            throw new Error(`search_block matches ${matches.length} locations (lines ${linesList}). Add more context, pass occurrence (1-${matches.length}), or set replace_all: true.`);
        }
        return matches;
    };

    // Fast path: exact match; indexOf + slice keeps '$' in the replacement literal.
    const exactMatches = [];
    let searchFrom = 0;
    while (true) {
        const idx = orig.indexOf(sBlock, searchFrom);
        if (idx === -1) break;
        const line = orig.slice(0, idx).split('\n').length;
        exactMatches.push({ idx, line });
        searchFrom = idx + sBlock.length;
    }

    if (exactMatches.length > 0) {
        const targets = selectMatches(exactMatches);
        let res = '';
        let cursor = 0;
        for (const m of targets) {
            res += orig.slice(cursor, m.idx) + rBlock;
            cursor = m.idx + sBlock.length;
        }
        res += orig.slice(cursor);
        return {
            content: toFileEol(res),
            lineNumber: targets[0].line,
            matchCount: exactMatches.length,
            replacedCount: targets.length,
            matchLines: targets.map(m => m.line)
        };
    }

    // Fallback: line-by-line trim-aware match for indentation or trailing-whitespace drift.
    const origLines = orig.split('\n');
    const sLines    = sBlock.split('\n');
    const rLines    = rBlock.split('\n');
    const fileIndent = detectIndentation(origLines);

    const trimMatches = [];
    for (let i = 0; i <= origLines.length - sLines.length; i++) {
        let match = true;
        for (let j = 0; j < sLines.length; j++) {
            if (origLines[i + j].trim() !== sLines[j].trim()) {
                match = false;
                break;
            }
        }
        if (match) {
            trimMatches.push({ lineIdx: i, line: i + 1 });
            i += sLines.length - 1;
        }
    }

    if (trimMatches.length > 0) {
        const targets = selectMatches(trimMatches);
        const sLead = sLines[0].match(/^\s*/)[0];
        const outLines = [];
        let cursor = 0;

        for (const m of targets) {
            for (let k = cursor; k < m.lineIdx; k++) outLines.push(origLines[k]);
            const origLead = origLines[m.lineIdx].match(/^\s*/)[0];
            const adjustedRLines = rLines.map((line) => {
                if (!line.trim()) return '';
                const curLead = line.match(/^\s*/)[0];
                const lineContent = line.slice(curLead.length);

                let relativeIndent = '';
                if (curLead.startsWith(sLead)) {
                    relativeIndent = curLead.slice(sLead.length);
                } else {
                    relativeIndent = curLead;
                }

                if (fileIndent.type === 'tab') {
                    relativeIndent = relativeIndent.replace(/ {4}/g, '\t').replace(/ {2}/g, '\t');
                }

                return origLead + relativeIndent + lineContent;
            });
            outLines.push(...adjustedRLines);
            cursor = m.lineIdx + sLines.length;
        }
        for (let k = cursor; k < origLines.length; k++) outLines.push(origLines[k]);

        return {
            content: toFileEol(outLines.join('\n')),
            lineNumber: targets[0].line,
            matchCount: trimMatches.length,
            replacedCount: targets.length,
            matchLines: targets.map(m => m.line)
        };
    }

    throw new Error("Could not find search_block in target file.");
}

// --- AST_EXPORTS_START ---
window.applySearchReplace = applySearchReplace;
// --- AST_EXPORTS_END ---

// --- attachAssistantCopyAction.js ---
function attachAssistantCopyAction(div, rawText) {
    if (!div || !document.body.contains(div)) return;
    const text = String(rawText || '');
    if (!text.trim()) return;
    div.setAttribute('data-raw-msg', text);
    if (div.querySelector('.assistant-msg-actions') || div.querySelector('.btn-prompt-action.copy')) return;

    const btnHTML = `<button class="btn-prompt-action artifact" title="Extract to File (LLM)" onclick="window.extractMessageArtifact(this)"><span class="icon" style="font-size:13px;">auto_awesome</span></button>` +
                    `<button class="btn-prompt-action copy" title="Copy message" onclick="window.copyAssistantMsg(this)"><span class="icon" style="font-size:13px;">content_copy</span></button>`;

    const actions = document.createElement('div');
    actions.className = 'prompt-actions assistant-msg-actions';
    actions.innerHTML = btnHTML;
    div.appendChild(actions);
}

// --- AST_EXPORTS_START ---
window.attachAssistantCopyAction = attachAssistantCopyAction;
// --- AST_EXPORTS_END ---

// --- cleanupText.js ---
// Keep in sync with js/worker.js (cleanupText)
function cleanupText(text, opts = {}) {
    if (text === undefined) return '';
    let s = String(text);

    const sampleLen = Math.min(s.length, 4096);
    const sample = s.slice(0, sampleLen);
    const nullCount = (sample.match(/\u0000/g) || []).length;
    const nonPrintableCount = (sample.match(/[^\x09\x0A\x0D\x20-\x7E\u00A0-\uFFFF]/g) || []).length;
    const replacementCount = (sample.match(/\uFFFD/g) || []).length;
    const looksBinary = sampleLen > 0 && (
        nullCount > 0 ||
        (nonPrintableCount / sampleLen) > 0.05 ||
        (replacementCount / sampleLen) > 0.02
    );
    if (looksBinary) {
        return '[binary content omitted: this file does not appear to be text]';
    }

    const MAX_LINE_CHARS = 2000;
    const MAX_TOTAL_CHARS = 100000;
    s = s.split('\n').map(line => {
        if (line.length > MAX_LINE_CHARS) {
            return line.slice(0, MAX_LINE_CHARS) + ` […line truncated, ${line.length - MAX_LINE_CHARS} more chars]`;
        }
        return line;
    }).join('\n');
    if (s.length > MAX_TOTAL_CHARS) {
        s = s.slice(0, MAX_TOTAL_CHARS) + `\n\n[…output truncated: ${s.length - MAX_TOTAL_CHARS} more characters omitted]`;
    }

    if (!(opts && opts.preserveTrailingWhitespace)) s = s.replace(/[ \t]+$/gm, '');
    return s.replace(/^\n+|\n+$/g, '');
}

// --- AST_EXPORTS_START ---
window.cleanupText = cleanupText;
// --- AST_EXPORTS_END ---

// --- detectIndentation.js ---
function detectIndentation(lines) {
    for (const line of lines) {
        if (line.startsWith('\t')) return { type: 'tab', char: '\t' };
        if (line.startsWith('    ')) return { type: 'space4', char: '    ' };
        if (line.startsWith('  ')) return { type: 'space2', char: '  ' };
    }
    return { type: 'space4', char: '    ' };
}

// --- AST_EXPORTS_START ---
window.detectIndentation = detectIndentation;
// --- AST_EXPORTS_END ---

// --- renderMermaidBlock.js ---
const mermaidSvgCache = new Map();
const mermaidPendingRenders = new Set();
const mermaidQueue = [];
let isMermaidQueueRunning = false;
let mermaidProcessTimer = null;

function unescapeHTML(str) {
    return String(str || '')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&apos;/g, "'")
        .replace(/&amp;/g, '&');
}

function hashString(str) {
    let hash = 5381;
    for (let i = 0; i < str.length; i++) {
        hash = ((hash << 5) + hash) + str.charCodeAt(i);
        hash |= 0;
    }
    return Math.abs(hash).toString(36);
}
window.hashString = hashString;

function getMermaidTheme() {
    // Single source of truth for the mermaid theme name; the observer below
    // and the initialize() call must both read it so three themes cannot
    // drift apart. All three return values are real mermaid theme names.
    // 'neutral' (warm grey) suits the brown medium theme; mermaid's 'dark' is
    // a cold navy-grey. If 'neutral' ever reads wrong against brown, dropping
    // back to 'dark' here is a one-word change.
    const cls = document.documentElement.classList;
    if (cls.contains('theme-medium')) return 'neutral';
    return cls.contains('theme-light') ? 'default' : 'dark';
}
window.getMermaidTheme = getMermaidTheme;

function queueMermaidRender(blockId, rawCode, theme) {
    const cacheKey = `${theme}:${rawCode}`;
    if (mermaidSvgCache.has(cacheKey) || mermaidPendingRenders.has(blockId)) {
        return;
    }
    mermaidPendingRenders.add(blockId);
    mermaidQueue.push({ blockId, rawCode, theme, cacheKey });
    scheduleMermaidProcessing();
}

function scheduleMermaidProcessing() {
    if (mermaidProcessTimer) return;
    mermaidProcessTimer = setTimeout(() => {
        mermaidProcessTimer = null;
        processMermaidQueue();
    }, 16);
}

async function processMermaidQueue() {
    if (isMermaidQueueRunning) return;
    if (!mermaidQueue.length) return;

    if (!window.mermaid) {
        if (!window._mermaidLoadAttempts) window._mermaidLoadAttempts = 0;
        window._mermaidLoadAttempts++;
        if (window._mermaidLoadAttempts > 40) {
            while (mermaidQueue.length > 0) {
                const { blockId } = mermaidQueue.shift();
                mermaidPendingRenders.delete(blockId);
                document.querySelectorAll(`.mermaid-box[data-mermaid-id="${blockId}"]`).forEach(box => {
                    box.classList.add('show-code');
                    const rendered = box.querySelector('.mermaid-rendered');
                    if (rendered) {
                        rendered.innerHTML = '<span class="dim" style="font-size:11px;padding:8px;">Mermaid library unavailable</span>';
                    }
                });
            }
            return;
        }
        scheduleMermaidProcessing();
        return;
    }
    window._mermaidLoadAttempts = 0;

    isMermaidQueueRunning = true;
    try {
        while (mermaidQueue.length > 0) {
            const { blockId, rawCode, theme, cacheKey } = mermaidQueue.shift();
            mermaidPendingRenders.delete(blockId);

            let res = mermaidSvgCache.get(cacheKey);
            if (!res) {
                const renderId = 'm-' + Math.random().toString(36).slice(2, 8) + Date.now().toString(36);
                try {
                    window.mermaid.initialize({
                        startOnLoad: false,
                        // Pass the theme through: 'neutral' must reach mermaid
                        // as 'neutral', which the old default/dark binary folded
                        // down to 'dark'.
                        theme: theme || 'dark',
                        securityLevel: 'strict',
                        fontFamily: 'inherit'
                    });

                    const renderPromise = window.mermaid.render(renderId, rawCode);
                    const timeoutPromise = new Promise((_, reject) =>
                        setTimeout(() => reject(new Error('Rendering timed out')), 6000)
                    );
                    const { svg, bindFunctions } = await Promise.race([renderPromise, timeoutPromise]);
                    res = { svg, bindFunctions };
                    mermaidSvgCache.set(cacheKey, res);
                } catch (err) {
                    const msg = (err && (err.str || err.message)) || String(err || 'Failed to render diagram');
                    res = { error: msg };
                    mermaidSvgCache.set(cacheKey, res);
                } finally {
                    const stray1 = document.getElementById(renderId);
                    if (stray1 && stray1.parentElement === document.body) stray1.remove();
                    const stray2 = document.getElementById('d' + renderId);
                    if (stray2 && stray2.parentElement === document.body) stray2.remove();
                }
            }

            const targets = document.querySelectorAll(`.mermaid-box[data-mermaid-id="${blockId}"]`);
            targets.forEach(box => {
                const container = box.querySelector('.mermaid-rendered');
                if (!container) return;

                if (res.svg) {
                    container.innerHTML = res.svg;
                    if (typeof res.bindFunctions === 'function') {
                        try { res.bindFunctions(container); } catch (e) {}
                    }
                } else if (res.error) {
                    box.classList.add('show-code');
                    container.innerHTML = `<div class="mermaid-error"><span class="icon" style="font-size:14px;color:var(--red);">error</span><span>${escapeHTML(res.error)}</span></div>`;
                }
            });

            if (targets.length && typeof window.smartScroll === 'function') {
                window.smartScroll();
            }
        }
    } finally {
        isMermaidQueueRunning = false;
        if (mermaidQueue.length > 0) {
            scheduleMermaidProcessing();
        }
    }
}

function renderMermaidBlock(escapedCode) {
    const rawCode = unescapeHTML(escapedCode).trim();
    if (!rawCode) {
        return `<div class="code-box mermaid-box">
            <div class="code-header">
                <span class="tool-badge">mermaid</span>
            </div>
            <div class="mermaid-rendered"><span class="dim" style="font-size:11px;">(empty diagram)</span></div>
        </div>`;
    }

    const theme = getMermaidTheme();
    const cacheKey = `${theme}:${rawCode}`;
    const blockId = 'mmd-' + hashString(cacheKey);
    const cached = mermaidSvgCache.get(cacheKey);

    if (cached && cached.svg) {
        return `<div class="code-box mermaid-box" data-mermaid-id="${blockId}">
            <div class="code-header">
                <span class="tool-badge">mermaid</span>
                <div style="display:flex; gap:4px;">
                    <button class="btn-toggle-mermaid" type="button" title="Toggle code / preview" onclick="this.closest('.mermaid-box').classList.toggle('show-code')"><span class="icon" style="font-size:13px;">code</span></button>
                    <button class="btn-copy-code" type="button" title="Copy code"><span class="icon" style="font-size:13px;">content_copy</span></button>
                </div>
            </div>
            <div class="mermaid-rendered">${cached.svg}</div>
            <div class="code-box-content mermaid-code-view"><pre><code>${escapedCode}</code></pre></div>
        </div>`;
    }

    if (cached && cached.error) {
        return `<div class="code-box mermaid-box show-code" data-mermaid-id="${blockId}">
            <div class="code-header">
                <span class="tool-badge">mermaid</span>
                <div style="display:flex; gap:4px;">
                    <button class="btn-toggle-mermaid" type="button" title="Toggle code / preview" onclick="this.closest('.mermaid-box').classList.toggle('show-code')"><span class="icon" style="font-size:13px;">code</span></button>
                    <button class="btn-copy-code" type="button" title="Copy code"><span class="icon" style="font-size:13px;">content_copy</span></button>
                </div>
            </div>
            <div class="mermaid-error"><span class="icon" style="font-size:14px;color:var(--red);">error</span><span>${escapeHTML(cached.error)}</span></div>
            <div class="mermaid-rendered" style="display:none;"></div>
            <div class="code-box-content mermaid-code-view"><pre><code>${escapedCode}</code></pre></div>
        </div>`;
    }

    queueMermaidRender(blockId, rawCode, theme);

    return `<div class="code-box mermaid-box" data-mermaid-id="${blockId}">
        <div class="code-header">
            <span class="tool-badge">mermaid</span>
            <div style="display:flex; gap:4px;">
                <button class="btn-toggle-mermaid" type="button" title="Toggle code / preview" onclick="this.closest('.mermaid-box').classList.toggle('show-code')"><span class="icon" style="font-size:13px;">code</span></button>
                <button class="btn-copy-code" type="button" title="Copy code"><span class="icon" style="font-size:13px;">content_copy</span></button>
            </div>
        </div>
        <div class="mermaid-rendered">
            <div class="mermaid-loading">
                <span class="icon spinner-icon" style="font-size:13px;">sync</span>
                <span>Rendering diagram...</span>
            </div>
        </div>
        <div class="code-box-content mermaid-code-view"><pre><code>${escapedCode}</code></pre></div>
    </div>`;
}

if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined' && !window._mermaidThemeObserver) {
    // Read through getMermaidTheme() rather than re-testing the class, so a
    // dark -> medium -> light cycle is seen as two distinct transitions and the
    // cache key (which embeds this string) never serves a stale-theme SVG.
    window._lastMermaidTheme = getMermaidTheme();
    window._mermaidThemeObserver = new MutationObserver(() => {
        const curTheme = getMermaidTheme();
        if (window._lastMermaidTheme !== curTheme) {
            window._lastMermaidTheme = curTheme;
            document.querySelectorAll('.mermaid-box').forEach(box => {
                const codeEl = box.querySelector('.mermaid-code-view pre code');
                if (!codeEl) return;
                const rawCode = unescapeHTML(codeEl.innerHTML).trim();
                if (!rawCode) return;
                const cacheKey = `${curTheme}:${rawCode}`;
                const newBlockId = 'mmd-' + hashString(cacheKey);
                box.setAttribute('data-mermaid-id', newBlockId);
                const cached = mermaidSvgCache.get(cacheKey);
                const rendered = box.querySelector('.mermaid-rendered');
                if (rendered) {
                    if (cached && cached.svg) {
                        rendered.innerHTML = cached.svg;
                        if (typeof cached.bindFunctions === 'function') {
                            try { cached.bindFunctions(rendered); } catch (e) {}
                        }
                    } else {
                        rendered.innerHTML = '<div class="mermaid-loading"><span class="icon spinner-icon" style="font-size:13px;">sync</span><span>Rendering diagram...</span></div>';
                        queueMermaidRender(newBlockId, rawCode, curTheme);
                    }
                }
            });
        }
    });
    window._mermaidThemeObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['class']
    });
}

// --- AST_EXPORTS_START ---
window.renderMermaidBlock = renderMermaidBlock;
// --- AST_EXPORTS_END ---

// --- renderSvgBlock.js ---
function renderSvgBlock(escapedCode) {
    const rawCode = unescapeHTML(escapedCode).trim();
    if (!rawCode.toLowerCase().startsWith('<svg')) {
        return `<div class="code-box svg-box show-code">
            <div class="code-header">
                <span class="tool-badge">svg</span>
                <div style="display:flex; gap:4px; margin-left:auto;">
                    <button class="btn-toggle-svg" type="button" title="Toggle code / preview" onclick="this.closest('.svg-box').classList.toggle('show-code')"><span class="icon" style="font-size:13px;">code</span></button>
                    <button class="btn-copy-code" type="button" title="Copy code"><span class="icon" style="font-size:13px;">content_copy</span></button>
                </div>
            </div>
            <div class="svg-error"><span class="icon" style="font-size:14px;color:var(--red);">error</span><span>Invalid SVG: Must start with <svg</span></div>
            <div class="code-box-content svg-code-view"><pre><code>${escapedCode}</code></pre></div>
        </div>`;
    }

    return `<div class="code-box svg-box">
        <div class="code-header">
            <span class="tool-badge">svg</span>
            <div style="display:flex; gap:4px; margin-left:auto;">
                <button class="btn-toggle-svg" type="button" title="Toggle code / preview" onclick="this.closest('.svg-box').classList.toggle('show-code')"><span class="icon" style="font-size:13px;">code</span></button>
                <button class="btn-copy-code" type="button" title="Copy code"><span class="icon" style="font-size:13px;">content_copy</span></button>
            </div>
        </div>
        <div class="svg-rendered">${rawCode}</div>
        <div class="code-box-content svg-code-view"><pre><code>${escapedCode}</code></pre></div>
    </div>`;
}

// --- AST_EXPORTS_START ---
window.renderSvgBlock = renderSvgBlock;
// --- AST_EXPORTS_END ---

// --- resolveRelativePath.js ---
function resolveRelativePath(baseFileOrDir, relPath, opts = {}) {
    if (!relPath) return '';
    if (/^(?:https?:|data:|blob:|\/\/)/i.test(relPath)) return relPath;

    let cleanRel = relPath;
    if (!opts || !opts.alreadyCleaned) {
        cleanRel = cleanRel.split('?')[0].split('#')[0];
        try { cleanRel = decodeURIComponent(cleanRel); } catch (e) {}
    }

    const isRootRelative = cleanRel.startsWith('/') || cleanRel.startsWith('\\');
    cleanRel = cleanRel.replace(/^[/\\]+/, '');

    let dirParts = [];
    if (baseFileOrDir && !isRootRelative) {
        const parts = baseFileOrDir.split('/').filter(Boolean);
        parts.pop();
        dirParts = parts;
    }

    const segments = cleanRel.split(/[/\\]+/).filter(Boolean);
    const resolved = [...dirParts];
    for (const seg of segments) {
        if (seg === '.') continue;
        if (seg === '..') {
            if (resolved.length > 0) resolved.pop();
        } else {
            resolved.push(seg);
        }
    }
    return resolved.join('/');
}

// --- AST_EXPORTS_START ---
window.resolveRelativePath = resolveRelativePath;
// --- AST_EXPORTS_END ---

// --- splitYamlArray.js ---
// Split a YAML inline array value ("[a, b]" / '["[[x]]", y]') on top-level
// commas, but do NOT split inside [[...]] wiki spans or quoted strings.
// Strips the outer brackets and per-item quotes. Returns trimmed items.
function splitYamlArray(value) {
    let inner = String(value || '').trim();
    // Strip the outer array brackets, but NOT when the value starts with "[["
    // (a wiki span) — in that case the outer "[" is part of the first item.
    if (inner.startsWith('[') && !inner.startsWith('[[')) inner = inner.slice(1);
    if (inner.endsWith(']') && !inner.endsWith(']]')) inner = inner.slice(0, -1);
    const items = [];
    let cur = '';
    let wikiDepth = 0;
    let quote = null;
    for (let i = 0; i < inner.length; i++) {
        const ch = inner[i];
        if (quote) {
            cur += ch;
            if (ch === quote) quote = null;
            continue;
        }
        if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
        if (ch === '[' && inner[i + 1] === '[') { wikiDepth++; cur += '[['; i++; continue; }
        if (ch === ']' && inner[i + 1] === ']' && wikiDepth > 0) { wikiDepth--; cur += ']]'; i++; continue; }
        if (ch === ',' && wikiDepth === 0) {
            items.push(cur.trim());
            cur = '';
            continue;
        }
        cur += ch;
    }
    if (cur.trim()) items.push(cur.trim());
    return items.map(s => s.replace(/^['"]|['"]$/g, ''));
}

// --- renderFrontmatterTable.js ---
// Parse a leading YAML frontmatter block (---\n...\n---) and render it as a
// two-column key/value table. Values are passed through inlineMarkdown so wiki
// links and ordinary links inside frontmatter become clickable anchors.
// Returns { html, rest } where rest is the document body with the frontmatter
// stripped, or null if no frontmatter block was found.
function renderFrontmatterTable(text, basePath, opts) {
    const m = String(text).match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n?([\s\S]*)$/);
    if (!m) return null;
    const fmText = m[1];
    const rest = m[2];

    // Minimal YAML key/value parser: handles `key: value`, quoted strings,
    // inline arrays `[a, b, c]`, and block scalars `>` / `|`. Not a full YAML
    // parser — nested maps and lists of objects are rendered as raw text.
    const entries = [];
    const lines = fmText.split(/\r?\n/);
    let currentKey = null;
    let currentValue = [];
    for (const line of lines) {
        const kv = line.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
        if (kv) {
            if (currentKey !== null) entries.push([currentKey, currentValue.join(' ').trim()]);
            currentKey = kv[1];
            currentValue = kv[2] ? [kv[2]] : [];
        } else if (currentKey !== null && /^\s+/.test(line)) {
            currentValue.push(line.trim());
        }
    }
    if (currentKey !== null) entries.push([currentKey, currentValue.join(' ').trim()]);

    if (!entries.length) return null;   // empty frontmatter: skip the table

    let table = '<table class="md-table md-frontmatter-table"><tbody>';
    for (const [key, rawVal] of entries) {
        let val = rawVal;
        // Strip block-scalar indicators and surrounding quotes.
        if (val.startsWith('>') || val.startsWith('|')) val = val.slice(1).trim();
        val = val.replace(/^['"]|['"]$/g, '').trim();
        // Inline YAML arrays ("[a, b]" / '["[[x]]", y]'): split into items
        // respecting [[...]] spans and quoted strings, render each through
        // inlineMarkdown (so links work), rejoin with ", ". The outer brackets
        // are stripped by splitYamlArray itself (it handles the full "[...]").
        if (/^\[.*\]$/.test(val)) {
            const items = splitYamlArray(val);
            const rendered = items.map(it => inlineMarkdown(it, basePath, opts)).join(', ');
            table += `<tr><th>${escapeHTML(key)}</th><td>${rendered}</td></tr>`;
            continue;
        }
        // Scalar values go through inlineMarkdown so links work.
        const rendered = inlineMarkdown(val, basePath, opts);
        table += `<tr><th>${escapeHTML(key)}</th><td>${rendered}</td></tr>`;
    }
    table += '</tbody></table>';
    return { html: table, rest };
}

// --- AST_EXPORTS_START ---
window.renderFrontmatterTable = renderFrontmatterTable;
window.splitYamlArray = splitYamlArray;
// --- AST_EXPORTS_END ---

// --- formatMarkdownSnippet.js ---
function formatMarkdownSnippet(text, basePath = "", opts = {}) {
    if (!text) return "";
    let cleanText = String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');

    // Render leading YAML frontmatter as a table (GitHub-style) when present.
    let frontmatterHtml = '';
    if (opts && opts.renderFrontmatter) {
        const fm = renderFrontmatterTable(cleanText, basePath, opts);
        if (fm) {
            frontmatterHtml = fm.html;
            cleanText = fm.rest;
        }
    }

    let html = escapeHTML(cleanText);

    const codeBlocks = [];
    html = html.replace(/```[ \t]*(\w*)[ \t]*\n?([\s\S]*?)```/g, (match, lang, code) => {
        const idx = codeBlocks.length;
        const normalizedLang = (lang || '').trim().toLowerCase();
        if (normalizedLang === 'mermaid') {
            codeBlocks.push(renderMermaidBlock(code));
        } else if (normalizedLang === 'svg') {
            codeBlocks.push(renderSvgBlock(code));
        } else {
            codeBlocks.push(`<div class="code-box">
                <div class="code-header">
                    <span class="tool-badge">${escapeHTML(lang || 'code')}</span>
                    <div style="display:flex; gap:4px; margin-left:auto;">
                        <button class="icon-btn" style="color:var(--dim); padding:4px;" title="Save as File" onclick="window.saveCodeArtifact(this)"><span class="icon" style="font-size:13px;">save</span></button>
                        <button class="btn-copy-code" title="Copy code"><span class="icon" style="font-size:13px;">content_copy</span></button>
                    </div>
                </div>
                <div class="code-box-content"><pre><code>${code}</code></pre></div>
            </div>`);
        }
        return `\u0000CODEBLOCK${idx}\u0000`;
    });

    if (html.includes('```')) {
        const lastIndex = html.lastIndexOf('```');
        const afterLast = html.slice(lastIndex + 3);
        const newlineIdx = afterLast.indexOf('\n');
        const lang = newlineIdx !== -1 ? afterLast.slice(0, newlineIdx) : '';
        const code = newlineIdx !== -1 ? afterLast.slice(newlineIdx + 1) : '';
        const idx = codeBlocks.length;
        codeBlocks.push(`<div class="code-box">
            <div class="code-header">
                <span class="tool-badge">${escapeHTML(lang || 'code')} (generating...)</span>
            </div>
            <div class="code-box-content"><pre><code>${code}</code></pre></div>
        </div>`);
        html = html.slice(0, lastIndex) + `\u0000CODEBLOCK${idx}\u0000`;
    }

    const inlineCodes = [];
    html = html.replace(/`([^`\n]+)`/g, (match, code) => {
        const idx = inlineCodes.length;
        inlineCodes.push(`<span class="md-inline-code">${code}</span>`);
        return `\u0000ICODE${idx}\u0000`;
    });

    const mathBlocks = [];
    html = html.replace(/\$\$([\s\S]+?)\$\$/g, (match, math) => {
        const idx = mathBlocks.length;
        if (window.katex) {
            try {
                let tex = math.replace(/</g, '<').replace(/>/g, '>').replace(/&/g, '&').replace(/"/g, '"').replace(/'/g, "'");
                mathBlocks.push(window.katex.renderToString(tex, { displayMode: true, throwOnError: false }));
            } catch (e) {
                mathBlocks.push(`<span style="color:var(--red);" title="KaTeX error: ${e.message}">${match}</span>`);
            }
        } else {
            mathBlocks.push(match);
        }
        return `\u0000MATH${idx}\u0000`;
    });

    html = html.replace(/\$([^\s$][^$\n]*?[^\s$]|[^\s$])\$/g, (match, math) => {
        const idx = mathBlocks.length;
        if (window.katex) {
            try {
                let tex = math.replace(/</g, '<').replace(/>/g, '>').replace(/&/g, '&').replace(/"/g, '"').replace(/'/g, "'");
                mathBlocks.push(window.katex.renderToString(tex, { displayMode: false, throwOnError: false }));
            } catch (e) {
                mathBlocks.push(`<span style="color:var(--red);" title="KaTeX error: ${e.message}">${match}</span>`);
            }
        } else {
            mathBlocks.push(match);
        }
        return `\u0000MATH${idx}\u0000`;
    });

    // Restore safe inline HTML tags that are commonly used in Markdown (e.g., inside tables or text).
    // Only tags without attributes are unescaped to prevent XSS.
    html = html.replace(/<(\/?(?:br|ul|li|ol|b|i|u|strong|em|hr|table|thead|tbody|tr|th|td|kbd|details|summary|sup|sub|p|span|div)\s*\/?)>/gi, '<$1>');

    const lines = html.split('\n');
    const out = [];
    let listStack = [];
    let inBlockquote = false;
    let paragraphBuf = [];

    function closeLists(toIndent = -1) {
        while (listStack.length && listStack[listStack.length - 1].indent > toIndent) {
            const top = listStack.pop();
            if (top.liOpen) out.push('</li>');
            out.push(`</${top.type}>`);
        }
    }
    function flushParagraph() {
        if (paragraphBuf.length) {
            out.push(`<p>${paragraphBuf.join('<br>')}</p>`);
            paragraphBuf = [];
        }
    }
    function closeBlockquote() {
        if (inBlockquote) { out.push('</blockquote>'); inBlockquote = false; }
    }

    function isTableRow(line) { return /^\s*\|.*\|\s*$/.test(line) || (/\|/.test(line) && line.trim().length); }
    function isTableSeparator(line) { return /^\s*\|?(\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?\s*$/.test(line); }
    function splitTableRow(line) {
        let l = line.trim();
        if (l.startsWith('|')) l = l.slice(1);
        if (l.endsWith('|')) l = l.slice(0, -1);
        return l.split('|').map(c => c.trim());
    }

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];

        if (i + 1 < lines.length && isTableRow(line) && isTableSeparator(lines[i + 1])) {
            flushParagraph(); closeLists(); closeBlockquote();
            const headerCells = splitTableRow(line);
            const aligns = splitTableRow(lines[i + 1]).map(c => {
                const l = c.startsWith(':'), r = c.endsWith(':');
                return l && r ? 'center' : r ? 'right' : l ? 'left' : '';
            });
            let j = i + 2;
            const rows = [];
            while (j < lines.length && isTableRow(lines[j]) && lines[j].trim()) {
                rows.push(splitTableRow(lines[j]));
                j++;
            }
            let tableHTML = '<table class="md-table"><thead><tr>';
            headerCells.forEach((c, ci) => { tableHTML += `<th${aligns[ci] ? ` style="text-align:${aligns[ci]}"` : ''}>${inlineMarkdown(c, basePath, opts)}</th>`; });
            tableHTML += '</tr></thead><tbody>';
            rows.forEach(r => {
                tableHTML += '<tr>';
                r.forEach((c, ci) => { tableHTML += `<td${aligns[ci] ? ` style="text-align:${aligns[ci]}"` : ''}>${inlineMarkdown(c, basePath, opts)}</td>`; });
                tableHTML += '</tr>';
            });
            tableHTML += '</tbody></table>';
            out.push(tableHTML);
            i = j - 1;
            continue;
        }

        if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
            flushParagraph(); closeLists(); closeBlockquote();
            out.push('<hr>');
            continue;
        }

        const headingMatch = line.match(/^(#{1,6})\s+(.*)$/);
        if (headingMatch) {
            flushParagraph(); closeLists(); closeBlockquote();
            const level = headingMatch[1].length;
            out.push(`<h${level} class="md-heading">${inlineMarkdown(headingMatch[2], basePath, opts)}</h${level}>`);
            continue;
        }

        const bqMatch = line.match(/^\s*>\s?(.*)$/);
        if (bqMatch) {
            flushParagraph(); closeLists();
            if (!inBlockquote) { out.push('<blockquote>'); inBlockquote = true; }
            out.push(`<div>${inlineMarkdown(bqMatch[1], basePath, opts)}</div>`);
            continue;
        } else {
            closeBlockquote();
        }

        const ulMatch = line.match(/^(\s*)[-*+]\s+(.*)$/);
        const olMatch = line.match(/^(\s*)\d+[.)]\s+(.*)$/);
        if (ulMatch || olMatch) {
            flushParagraph();
            const [, indentStr, content] = ulMatch || olMatch;
            const indent = Math.floor(indentStr.length / 2);
            const type = ulMatch ? 'ul' : 'ol';

            while (listStack.length && (listStack[listStack.length - 1].indent > indent ||
                   (listStack[listStack.length - 1].indent === indent && listStack[listStack.length - 1].type !== type))) {
                const top = listStack.pop();
                if (top.liOpen) out.push('</li>');
                out.push(`</${top.type}>`);
                if (listStack.length) listStack[listStack.length - 1].liOpen = true;
            }

            if (!listStack.length || listStack[listStack.length - 1].indent < indent) {
                out.push(`<${type}>`);
                listStack.push({ type, indent, liOpen: false });
            } else {
                if (listStack[listStack.length - 1].liOpen) out.push('</li>');
            }
            // GFM-style task list items: "- [x] done" / "- [ ] open". Read-only
            // (disabled input) — checking a box here would require writing state
            // back into the source markdown, which this renderer never does.
            // The text is already escapeHTML()'d at this point, so the literal
            // "[ ]" prefix is safe to match and strip.
            const taskMatch = content.match(/^\[([ xX])\]\s+(.*)$/);
            if (taskMatch && type === 'ul') {
                const checked = taskMatch[1].toLowerCase() === 'x';
                out.push(`<li class="md-task-item"><input type="checkbox" class="md-task-checkbox" disabled${checked ? ' checked' : ''}><span>${inlineMarkdown(taskMatch[2], basePath, opts)}</span>`);
            } else {
                out.push(`<li>${inlineMarkdown(content, basePath, opts)}`);
            }
            listStack[listStack.length - 1].liOpen = true;
            continue;
        } else {
            closeLists();
        }

        if (!line.trim()) {
            flushParagraph();
            continue;
        }

        if (/^\u0000CODEBLOCK\d+\u0000$/.test(line.trim())) {
            flushParagraph();
            out.push(line.trim());
            continue;
        }

        paragraphBuf.push(inlineMarkdown(line, basePath, opts));
    }
    flushParagraph();
    closeLists();
    closeBlockquote();

    html = out.join('');

    html = html.replace(/\u0000ICODE(\d+)\u0000/g, (m, i) => inlineCodes[Number(i)]);
    html = html.replace(/\u0000CODEBLOCK(\d+)\u0000/g, (m, i) => codeBlocks[Number(i)]);
    html = html.replace(/\u0000MATH(\d+)\u0000/g, (m, i) => mathBlocks[Number(i)]);

    return frontmatterHtml + html;
}

// --- AST_EXPORTS_START ---
window.formatMarkdownSnippet = formatMarkdownSnippet;
// --- AST_EXPORTS_END ---

// Split a workspace-file link target into { path, spec }.
//   "docs/note.md"      -> { path:"docs/note.md", spec:"" }
//   "docs/note.md:42"   -> { path:"docs/note.md", spec:{type:'line',value:'42'} }
//   "docs/note.md:42-80"-> { path:"docs/note.md", spec:{type:'line',value:'42-80'} }
//   "docs/note.md#head" -> { path:"docs/note.md", spec:{type:'heading',value:'head'} }
//   "docs/note.md#L42"  -> { path:"docs/note.md", spec:{type:'line',value:'42'} }
function _safeDecodeURIComponent(str) {
    if (typeof str !== 'string' || !str.includes('%')) return str;
    try { return decodeURIComponent(str); } catch (_) { return str; }
}

function extractFileLinkTarget(url) {
    if (typeof url !== 'string') return { path: '', spec: '' };
    let path = url.trim();
    if (path.startsWith('<') && path.endsWith('>') && path.length > 2) {
        path = path.slice(1, -1).trim();
    }
    let heading = '';
    let line = '';
    const hashIdx = path.indexOf('#');
    if (hashIdx !== -1) {
        heading = _safeDecodeURIComponent(path.slice(hashIdx + 1));
        path = path.slice(0, hashIdx);
    }
    if (heading) {
        heading = heading.replace(/^#+\s*/, '').trim();
    }
    // Support :12, :12-40, :12:5 (line:col), and :L12 / :L12-L40 line suffixes.
    const lineSuffix = path.match(/:L?(\d+)(?:-L?(\d+)|:\d+)?$/i);
    if (lineSuffix) {
        line = lineSuffix[2] ? `${lineSuffix[1]}-${lineSuffix[2]}` : lineSuffix[1];
        path = path.slice(0, lineSuffix.index);
    }
    // Support GitHub-style line fragments like file.js#L42 or file.js#L42-L80.
    if (!line && heading) {
        const ghLine = heading.match(/^L(\d+)(?:-L?(\d+))?$/i);
        if (ghLine) {
            line = ghLine[2] ? `${ghLine[1]}-${ghLine[2]}` : ghLine[1];
            heading = '';
        }
    }
    path = _safeDecodeURIComponent(path);
    if (!path) return { path: '', spec: '' };
    let spec = '';
    if (line) spec = { type: 'line', value: line };
    else if (heading) spec = { type: 'heading', value: heading };
    return { path, spec };
}

window.extractFileLinkTarget = extractFileLinkTarget;

// --- resolveWikiLinkTarget.js ---
// Synchronous [[target]] resolver for Markdown previews. Returns
// { path, spec } for the single best workspace Markdown match, or null when the
// reference is empty/external/escaping-the-root, has no match, or ties at the
// best rank. Never does async I/O: resolution reads the workspace index in
// window.registry.meta so streaming re-renders stay stable.
const _WIKI_MARKDOWN_SUFFIX_RE = /\.(md|markdown|mdown|mkd)$/i;
const _WIKI_MD_SUFFIXES = ['md', 'markdown', 'mdown', 'mkd'];

function _wikiIsExternalRef(ref) {
    return /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(ref);
}

function _wikiCandidatePaths(ref) {
    const out = [];
    const seen = new Set();
    const add = (p) => {
        if (p && !seen.has(p)) { seen.add(p); out.push(p); }
    };
    add(ref);
    const hasMarkdownSuffix = _WIKI_MARKDOWN_SUFFIX_RE.test(ref);
    if (!hasMarkdownSuffix) {
        add(ref + '.md');
        for (const ext of _WIKI_MD_SUFFIXES) add(`${ref}.${ext}`);
    }
    return out;
}

// Rank for a bare-name match. Ties at the best rank make the reference literal
// instead of silently opening an arbitrary file.
function _wikiBareRank(candDir, baseDir) {
    if (candDir === baseDir) return { tier: 0, dist: 0, depth: 0, path: '' };
    const baseParts = baseDir ? baseDir.split('/').filter(Boolean) : [];
    const candParts = candDir ? candDir.split('/').filter(Boolean) : [];
    if (candParts.length < baseParts.length
        && baseParts.every((seg, i) => seg === candParts[i])) {
        // Ancestor of the current folder: nearest first.
        return { tier: 1, dist: baseParts.length - candParts.length, depth: candParts.length, path: '' };
    }
    if (candParts.length > baseParts.length
        && candParts.every((seg, i) => seg === baseParts[i])) {
        // Descendant of the current folder: shallowest first.
        return { tier: 2, dist: candParts.length - baseParts.length, depth: candParts.length, path: '' };
    }
    let common = 0;
    while (common < baseParts.length && common < candParts.length
        && baseParts[common] === candParts[common]) common++;
    return { tier: 3, dist: (baseParts.length - common) + (candParts.length - common), depth: candParts.length, path: '' };
}

function _wikiRankLess(a, b) {
    if (a.tier !== b.tier) return a.tier - b.tier;
    if (a.dist !== b.dist) return a.dist - b.dist;
    if (a.depth !== b.depth) return a.depth - b.depth;
    return a.path < b.path ? -1 : (a.path > b.path ? 1 : 0);
}

function resolveWikiLinkTarget(rawTarget, basePath) {
    if (typeof rawTarget !== 'string') return null;
    const decoded = unescapeHTML(rawTarget).trim();
    if (!decoded) return null;

    // Strip #heading / :line suffixes FIRST: the raw "notes:42" would otherwise
    // look like a URL scheme to _wikiIsExternalRef and be rejected.
    const ds = extractFileLinkTarget(decoded);
    const ref = (ds.path || '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
    if (!ref || _wikiIsExternalRef(ref)) return null;

    const registryMeta = (typeof window !== 'undefined' && window.registry && window.registry.meta) || null;
    if (!registryMeta) return null;

    const baseDir = (() => {
        const parts = String(basePath || '').split('/').filter(Boolean);
        parts.pop();
        return parts.join('/');
    })();

    const candidates = _wikiCandidatePaths(ref);
    const explicitPath = /^[./]/.test(ref) || ref.includes('/');

    if (explicitPath) {
        // Look the candidate paths up in the registry; try the ref as written
        // first, then the resolved path when it differs (e.g. [[./x]], [[/x]],
        // or [[../folder/file]] from a nested file).
        const resolved = resolveRelativePath(String(basePath || ''), ref, { alreadyCleaned: true });
        const lookupOrder = [];
        const seenLookup = new Set();
        for (const cand of [...candidates, ...(resolved && resolved !== ref ? candidates.map(c => resolveRelativePath(String(basePath || ''), c, { alreadyCleaned: true })) : [])]) {
            if (!cand || seenLookup.has(cand) || cand.startsWith('../') || cand === '..') continue;
            seenLookup.add(cand);
            lookupOrder.push(cand);
        }
        for (const cand of lookupOrder) {
            const entry = registryMeta[cand];
            if (entry && entry.kind === 'file' && !entry.virtual && _WIKI_MARKDOWN_SUFFIX_RE.test(cand)) {
                return { path: cand, spec: ds.spec };
            }
        }
        return null;
    }

    // Bare name: scan visible Markdown files and rank deterministically.
    const baseName = baseDir ? baseDir.split('/').pop() : '';
    let best = null;
    for (const [p, entry] of Object.entries(registryMeta)) {
        if (!entry || entry.kind !== 'file' || entry.virtual) continue;
        if (!_WIKI_MARKDOWN_SUFFIX_RE.test(p)) continue;
        const parts = p.split('/');
        const name = parts.pop();
        if (name !== baseName && !candidates.includes(name)) continue;
        const candDir = parts.join('/');
        const rank = _wikiBareRank(candDir, baseDir);
        if (!best) {
            best = { path: p, rank };
        } else {
            const less = _wikiRankLess(rank, best.rank);
            if (less < 0) {
                best = { path: p, rank };
            } else if (less === 0) {
                return null;   // tie at the best rank: leave the wiki text literal
            }
        }
    }
    return best ? { path: best.path, spec: ds.spec } : null;
}

// --- AST_EXPORTS_START ---
window.resolveWikiLinkTarget = resolveWikiLinkTarget;
// --- AST_EXPORTS_END ---

// Parse the target inside (...) of a Markdown link or image.
// formatMarkdownSnippet() runs escapeHTML() before inlineMarkdown(), so < > " '
// arrive as &lt; &gt; &quot; &#39;. Accept both escaped and literal forms.
function _parseMarkdownTarget(rawTarget) {
    const t = String(rawTarget || '').trim();
    if (!t) return { url: '', title: '' };

    let url = t;
    let title = '';

    const angleMatch = t.match(
        /^(?:<((?:[^&\n]|&(?!gt;))*?)>|<([^>\n]*?)>)(?:\s+(?:"([\s\S]*?)"|'([\s\S]*?)'|"([^"]*)"|'([^']*)'))?$/
    );
    if (angleMatch) {
        url = angleMatch[1] ?? angleMatch[2] ?? '';
        title = angleMatch[3] ?? angleMatch[4] ?? angleMatch[5] ?? angleMatch[6] ?? '';
    } else {
        // Only strip a trailing quoted title when the URL doesn't already contain
        // a '#' fragment with spaces (e.g. story.md#What is "Good").
        if (t.includes('#')) {
            url = t;
            title = '';
        } else {
            const titleMatch = t.match(
                /^(.+?)\s+(?:"([\s\S]*?)"|'([\s\S]*?)'|"([^"]*)"|'([^']*)')$/
            );
            if (titleMatch) {
                url = titleMatch[1];
                title = titleMatch[2] ?? titleMatch[3] ?? titleMatch[4] ?? titleMatch[5] ?? '';
            }
        }
    }

    url = unescapeHTML(url).trim();
    title = unescapeHTML(title);
    return { url, title };
}

// Target grammar supporting <...>-wrapped paths (with spaces / arbitrary parens)
// as well as bare paths with spaces and one level of balanced parentheses.
const _MD_TARGET_PART =
    '(?:\\s*(?:<(?:[^&\\n]|&(?!gt;))*?>|<[^>\\n]*?>)(?:\\s+(?:"[^\\n]*?"|\'[^\\n]*?\'|"[^"\\n]*"|\'[^\'\\n]*\'))?\\s*|(?:[^()\\n]|\\([^()\\n]*\\))+)';
const _MD_IMAGE_RE = new RegExp(`!\\[([^\\]\\n]*)\\]\\((${_MD_TARGET_PART})\\)`, 'g');
const _MD_LINK_RE = new RegExp(`\\[((?:\\[[^\\]\\n]*\\]|[^\\]\\n])+)\\]\\((${_MD_TARGET_PART})\\)`, 'g');

// --- inlineMarkdown.js ---
function inlineMarkdown(text, basePath = "", opts = {}) {
    let s = text;
    // Stash generated HTML tags so later emphasis rules (*, _, ~~) never corrupt
    // href / src / data-file-path attributes containing underscores or tildes.
    const htmlTags = [];
    const stashTag = (tagHtml) => {
        const idx = htmlTags.length;
        htmlTags.push(tagHtml);
        return `\u0000MDTAG${idx}\u0000`;
    };

    // Ordinary image/link passes, parameterized over the input so the wiki pass
    // can protect spans first and then re-run these on the remainder.
    const applyImageLinkPasses = (input) => {
        // Parse images: ![alt](url "title")
        input = input.replace(_MD_IMAGE_RE, (m, alt, target) => {
            const { url, title } = _parseMarkdownTarget(target);
            if (!url) return m;
            if (/^[\s\x00-\x1f]*javascript:/i.test(url)) return m;

            const isWebOrData = /^(?:https?:|data:image\/|blob:|\/\/)/i.test(url);
            const titleAttr = title ? ` title="${escapeHTML(title)}"` : '';
            const altAttr = escapeHTML(unescapeHTML(alt || ''));

            if (isWebOrData) {
                return stashTag(`<img class="md-image" src="${escapeHTML(url)}" alt="${altAttr}"${titleAttr} loading="lazy" referrerpolicy="no-referrer" onerror="this.classList.add('md-image-error');" />`);
            } else {
                const fileBase = basePath || '';
                const resolvedPath = resolveRelativePath(fileBase, url);
                const baseAttr = fileBase ? ` data-base-path="${escapeHTML(fileBase)}"` : '';
                const resolvedAttr = resolvedPath ? ` data-resolved-path="${escapeHTML(resolvedPath)}"` : '';
                const cachedUrl = (resolvedPath && typeof window.getCachedImageBlobUrl === 'function')
                    ? window.getCachedImageBlobUrl(resolvedPath)
                    : null;
                if (cachedUrl) {
                    return stashTag(`<img class="md-image" src="${escapeHTML(cachedUrl)}" data-src="${escapeHTML(url)}"${resolvedAttr}${baseAttr} data-resolved="true" alt="${altAttr}"${titleAttr} loading="lazy" onerror="window.onMarkdownImageError && window.onMarkdownImageError(this)" />`);
                }
                const placeholder = 'data:image/svg+xml,%3Csvg xmlns=\'http://www.w3.org/2000/svg\' viewBox=\'0 0 1 1\'%3E%3C/svg%3E';
                return stashTag(`<img class="md-image md-image-loading" src="${placeholder}" data-src="${escapeHTML(url)}"${resolvedAttr}${baseAttr} alt="${altAttr}"${titleAttr} loading="lazy" onerror="window.onMarkdownImageError && window.onMarkdownImageError(this)" />`);
            }
        });

        // Links: [label](url "title") — external, in-doc anchor, OR workspace file.
        input = input.replace(_MD_LINK_RE, (m, label, target) => {
            const { url: rawUrl, title } = _parseMarkdownTarget(target);
            if (!rawUrl) return m;
            if (/^[\s\x00-\x1f]*javascript:/i.test(rawUrl)) return m;

            const titleAttr = title ? ` title="${escapeHTML(title)}"` : '';

            // External / protocol links keep the previous behavior (open in new tab).
            if (/^(?:https?:|mailto:|data:|\/\/)/i.test(rawUrl)) {
                const openTag = `<a href="${escapeHTML(rawUrl)}" target="_blank" rel="noopener noreferrer" class="md-link"${titleAttr}>`;
                return `${stashTag(openTag)}${label}${stashTag('</a>')}`;
            }
            // Pure in-document anchor.
            if (rawUrl.startsWith('#')) {
                const openTag = `<a href="${escapeHTML(rawUrl)}" class="md-link md-anchor"${titleAttr}>`;
                return `${stashTag(openTag)}${label}${stashTag('</a>')}`;
            }

            // Deep-link target: file:12 / file:12-40 / file#L12 (go to line / top of range)
            // or file#heading (go to heading in the rendered doc).
            const ds = extractFileLinkTarget(rawUrl);
            const url = ds.path;
            const spec = ds.spec;
            if (!url) return m;

            // Workspace file link (resolve relative to the rendered doc's folder).
            const resolved = resolveRelativePath(basePath, url, { alreadyCleaned: true });
            const filePath = resolved || url;
            const hrefAttr = escapeHTML(encodeURI(filePath));
            const rawAttr = escapeHTML(url);
            const resAttr = escapeHTML(filePath);
            let specAttr = '';
            if (spec) {
                const sp = escapeHTML(JSON.stringify({ type: spec.type, value: spec.value }));
                specAttr = ` data-target="${sp}"`;
            }
            const openTag = `<a href="${hrefAttr}" class="md-link md-file-link" data-file-path="${resAttr}" data-raw-path="${rawAttr}"${specAttr}${titleAttr}>`;
            return `${stashTag(openTag)}${label}${stashTag('</a>')}`;
        });
        return input;
    };

    // Wiki links: [[target]] / [[target|label]] — only when opted in (Markdown
    // file preview). Code fences/spans are already stashed by formatMarkdownSnippet().
    if (opts && opts.wikiLinks) {
        // Protected-span scanner: wiki text that is part of an ordinary
        // link/image construct (a label such as [see [[Note]]](other.md), or a
        // trailing target such as [[Note]](other.md)) is left literal so the
        // link/image passes below can handle the whole construct without
        // nesting anchors. Standalone [[...]] occurrences become wiki anchors
        // here, before the ordinary link pass runs.
        const WIKI_RE = /\[\[([^\[\]\n]*)\]\]/g;
        const segments = [];   // { text, wiki } — wiki segments hold converted anchors
        let pos = 0;
        let match;
        WIKI_RE.lastIndex = 0;
        while ((match = WIKI_RE.exec(s)) !== null) {
            const inner = match[1];
            const before = s.slice(pos, match.index);
            const after = s.slice(match.index + match[0].length);

            const pipeIdx = inner.indexOf('|');
            const rawTarget = (pipeIdx === -1 ? inner : inner.slice(0, pipeIdx)).trim();
            const rawLabel = pipeIdx === -1 ? '' : inner.slice(pipeIdx + 1).trim();

            // Part of an ordinary link/image construct? The construct may span
            // text before the wiki span (its label) and/or a "(target)" after
            // it. Protect the wiki span when the preceding text opens an
            // UNCLOSED link/image label (a lone unmatched "[" or "!" that the
            // ordinary link/image pass could later complete, e.g.
            // "[see [[Note]]](other.md)"), or when a "(target)" directly follows
            // (e.g. "[[Note]](other.md)"). Prose like "[[Note]] and [[Other]]"
            // has no unmatched bracket before the span, so it still converts.
            let protectedSpan = false;
            if (before) {
                const trimmedBefore = before.replace(/\s+$/, '');
                // Scan backward for an UNCLOSED link/image label opener. A
                // trailing ")" (end of a completed "](target)") or a matched "]"
                // means the preceding construct is finished prose, so stop —
                // e.g. "![alt](img.png) and [[Note]]" must still convert.
                let depth = 0;
                let stopped = false;
                for (let i = trimmedBefore.length - 1; i >= 0 && !stopped; i--) {
                    const ch = trimmedBefore[i];
                    if (ch === ')') { stopped = true; continue; }   // completed construct ends the text
                    if (ch === ']') { depth++; continue; }
                    if (ch === '[') {
                        if (depth === 0) { protectedSpan = true; }
                        else { depth--; }
                        stopped = true;
                    }
                }
            }
            if (!protectedSpan && after) {
                // Only a DIRECTLY-ATTACHED "(target)" (no whitespace) completes
                // a [[Note]](target) construct. Whitespace before the paren is
                // prose — e.g. the citation style "[[bastani-2025]] (p. 5)" —
                // and must not suppress conversion.
                if (after.startsWith('(')) protectedSpan = true;
            }

            if (protectedSpan || !rawTarget) {
                // Leave literal: append as plain text for the link/image passes.
                if (match.index > pos) segments.push({ text: s.slice(pos, match.index), wiki: false });
                segments.push({ text: match[0], wiki: false });
                pos = match.index + match[0].length;
                continue;
            }

            const resolved = resolveWikiLinkTarget(rawTarget, basePath);
            if (!resolved) {
                // Unresolved: keep the wiki text literal.
                if (match.index > pos) segments.push({ text: s.slice(pos, match.index), wiki: false });
                segments.push({ text: match[0], wiki: false });
                pos = match.index + match[0].length;
                continue;
            }

            const filePath = resolved.path;
            const spec = resolved.spec;
            const hrefAttr = escapeHTML(encodeURI(filePath));
            const rawAttr = escapeHTML(rawTarget);
            const resAttr = escapeHTML(filePath);
            let specAttr = '';
            if (spec) {
                const sp = escapeHTML(JSON.stringify({ type: spec.type, value: spec.value }));
                specAttr = ` data-target="${sp}"`;
            }
            // Generated tags are stashed, so emphasis rules cannot corrupt them.
            const anchor = stashTag(`<a href="${hrefAttr}" class="md-link md-file-link md-wiki-link" data-file-path="${resAttr}" data-raw-path="${rawAttr}" data-wiki-link="true"${specAttr}>`)
                + escapeHTML(rawLabel || rawTarget) + stashTag('</a>');

            if (match.index > pos) segments.push({ text: s.slice(pos, match.index), wiki: false });
            segments.push({ text: anchor, wiki: true });
            pos = match.index + match[0].length;
        }
        if (pos < s.length) segments.push({ text: s.slice(pos), wiki: false });

        // Rebuild: run the ordinary image/link passes over the plain segments
        // only, then join with the already-converted wiki anchors.
        s = segments.map(seg => (seg.wiki ? seg.text : applyImageLinkPasses(seg.text))).join('');
    } else {
        s = applyImageLinkPasses(s);
    }

    s = s.replace(/\*\*\*([^*\n]+)\*\*\*/g, '<strong><em>$1</em></strong>');
    s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, '<em>$1</em>');
    s = s.replace(/__([^_\n]+)__/g, '<strong>$1</strong>');
    s = s.replace(/(^|[^\w])_([^_\n]+)_(?![\w])/g, (m, pre, inner) => `${pre}<em>${inner}</em>`);
    s = s.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
    if (htmlTags.length) {
        s = s.replace(/\u0000MDTAG(\d+)\u0000/g, (m, i) => htmlTags[Number(i)]);
    }
    return s;
}

// --- AST_EXPORTS_START ---
window.inlineMarkdown = inlineMarkdown;
// --- AST_EXPORTS_END ---

// --- onMarkdownImageError.js ---
function onMarkdownImageError(img) {
    if (!img) return;
    const rawSrc = img.getAttribute('data-src') || img.getAttribute('data-resolved-path');
    if (rawSrc && !/^(?:https?:|data:image\/|\/\/)/i.test(rawSrc)) {
        if (img.src && img.src.startsWith('blob:') && typeof window.invalidateImageBlobCache === 'function') {
            window.invalidateImageBlobCache(img.src);
        }
        img.removeAttribute('data-resolved');
        img.classList.remove('md-image-error');
        img.classList.add('md-image-loading');
        const placeholder = 'data:image/svg+xml,%3Csvg xmlns=\'http://www.w3.org/2000/svg\' viewBox=\'0 0 1 1\'%3E%3C/svg%3E';
        if (img.src !== placeholder) {
            img.src = placeholder;
            scheduleChatImageResolution();
            return;
        }
    }
    img.classList.remove('md-image-loading');
    img.classList.add('md-image-error');
}

// --- AST_EXPORTS_START ---
window.onMarkdownImageError = onMarkdownImageError;
// --- AST_EXPORTS_END ---

// --- rehydrateMarkdownImages.js ---
function rehydrateMarkdownImages(container) {
    if (!container) return;
    const placeholder = 'data:image/svg+xml,%3Csvg xmlns=\'http://www.w3.org/2000/svg\' viewBox=\'0 0 1 1\'%3E%3C/svg%3E';
    const imgs = container.querySelectorAll('img');
    let needsResolve = false;

    imgs.forEach(img => {
        const dataSrc = img.getAttribute('data-src');
        const src = img.getAttribute('src') || '';
        const isDeadBlob = src.startsWith('blob:');
        const resolved = img.getAttribute('data-resolved');

        if (dataSrc || isDeadBlob) {
            const target = dataSrc || img.getAttribute('data-resolved-path') || img.getAttribute('alt');
            if (target && !/^(?:https?:|data:image\/|\/\/)/i.test(target)) {
                if (!img.getAttribute('data-src')) img.setAttribute('data-src', target);
                if (isDeadBlob || resolved === 'failed' || resolved === 'true' || resolved === 'pending') {
                    img.removeAttribute('data-resolved');
                    img.classList.remove('md-image-error');
                    img.classList.add('md-image-loading');
                    img.src = placeholder;
                    needsResolve = true;
                }
            }
        }
    });

    if (needsResolve) {
        scheduleChatImageResolution();
    }
}

// --- AST_EXPORTS_START ---
window.rehydrateMarkdownImages = rehydrateMarkdownImages;
// --- AST_EXPORTS_END ---

// --- resolveMarkdownImages.js ---
async function resolveMarkdownImages(container, basePath = '', force = false) {
    if (!container) return;
    const selector = force
        ? 'img[data-src]'
        : 'img[data-src]:not([data-resolved="true"]):not([data-resolved="pending"])';
    const images = container.querySelectorAll(selector);
    if (!images.length) return;

    for (const img of images) {
        const rawSrc = img.getAttribute('data-src');
        if (!rawSrc) continue;

        if (/^(?:https?:|data:|blob:|\/\/)/i.test(rawSrc)) {
            img.src = rawSrc;
            img.classList.remove('md-image-loading');
            img.classList.remove('md-image-error');
            img.setAttribute('data-resolved', 'true');
            continue;
        }

        img.setAttribute('data-resolved', 'pending');
        const fileBase = img.getAttribute('data-base-path') || basePath || '';
        const targetPath = img.getAttribute('data-resolved-path') || resolveRelativePath(fileBase, rawSrc);

        try {
            let url = null;
            if (window.readImageBlobUrl) {
                url = await window.readImageBlobUrl(targetPath);
            }
            if (!url && window.readImageDataUrl) {
                url = await window.readImageDataUrl(targetPath);
            }
            if (!url && window.vfsReadBlob) {
                const blob = await window.vfsReadBlob(targetPath);
                if (blob) {
                    url = URL.createObjectURL(blob);
                }
            }

            if (url) {
                img.src = url;
                img.classList.remove('md-image-loading');
                img.classList.remove('md-image-error');
                img.setAttribute('data-resolved', 'true');
            } else {
                const wsReady = (typeof rootHandle !== 'undefined' && rootHandle) || (typeof vfs !== 'undefined' && vfs);
                if (!wsReady) {
                    img.removeAttribute('data-resolved');
                    setTimeout(() => scheduleChatImageResolution(), 400);
                } else {
                    img.classList.remove('md-image-loading');
                    img.classList.add('md-image-error');
                    img.alt = `[Image not found: ${rawSrc}]`;
                    img.setAttribute('data-resolved', 'failed');
                }
            }
        } catch (e) {
            console.warn('Failed to resolve markdown image:', targetPath, e);
            const wsReady = (typeof rootHandle !== 'undefined' && rootHandle) || (typeof vfs !== 'undefined' && vfs);
            if (!wsReady) {
                img.removeAttribute('data-resolved');
                setTimeout(() => scheduleChatImageResolution(), 400);
            } else {
                img.classList.remove('md-image-loading');
                img.classList.add('md-image-error');
                img.alt = `[Failed to load image: ${rawSrc}]`;
                img.setAttribute('data-resolved', 'failed');
            }
        }
    }
}

// --- AST_EXPORTS_START ---
window.resolveMarkdownImages = resolveMarkdownImages;
// --- AST_EXPORTS_END ---

let mdImageDebounceTimer = null;
function scheduleChatImageResolution() {
    if (mdImageDebounceTimer) return;
    mdImageDebounceTimer = setTimeout(() => {
        mdImageDebounceTimer = null;
        const chatEl = document.getElementById('chat');
        if (chatEl) {
            resolveMarkdownImages(chatEl, '');
        }
    }, 50);
}

if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined' && !window._mdImageObserver) {
    window._mdImageObserver = new MutationObserver((mutations) => {
        let hasNewImages = false;
        for (const m of mutations) {
            for (const node of m.addedNodes) {
                if (node.nodeType === 1) {
                    if (node.tagName === 'IMG' && node.hasAttribute('data-src') && !node.hasAttribute('data-resolved')) {
                        hasNewImages = true;
                        break;
                    }
                    if (node.querySelector && node.querySelector('img[data-src]:not([data-resolved])')) {
                        hasNewImages = true;
                        break;
                    }
                }
            }
            if (hasNewImages) break;
        }
        if (hasNewImages) {
            scheduleChatImageResolution();
        }
    });

    const setupChatImageObserver = () => {
        const chatEl = document.getElementById('chat');
        if (chatEl) {
            scheduleChatImageResolution();
            window._mdImageObserver.observe(chatEl, { childList: true, subtree: true });
        } else {
            setTimeout(setupChatImageObserver, 50);
        }
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', setupChatImageObserver);
    } else {
        setupChatImageObserver();
    }
}

// --- Markdown file-link clicks → open the workspace file in the right viewer.
// Delegated, capture-phase listener so it covers BOTH the #chat stream and the
// editor #markdown-preview-container, and survives DOM rebuilds.
if (typeof document !== 'undefined' && !window._mdFileLinkObserver) {
    window._mdFileLinkObserver = true;
    document.addEventListener('click', (e) => {
        const anchor = e.target && e.target.closest ? e.target.closest('a.md-anchor') : null;
        if (anchor && anchor.closest('#markdown-preview-container')) {
            const href = anchor.getAttribute('href') || '';
            const frag = href.startsWith('#') ? href.slice(1) : '';
            if (frag) {
                e.preventDefault();
                const md = document.getElementById('markdown-preview-container');
                if (md && typeof window.scrollToMarkdownHeading === 'function') {
                    window.scrollToMarkdownHeading(md, frag);
                }
                return;
            }
        }
        const a = e.target && e.target.closest ? e.target.closest('a.md-file-link') : null;
        if (!a) return;
        e.preventDefault();
        let path = a.getAttribute('data-file-path') || a.getAttribute('data-raw-path');
        const isWikiLink = a.classList.contains('md-wiki-link') || a.hasAttribute('data-wiki-link');
        if (!path) return;
        if (isWikiLink) {
            if (typeof window.openFileInCurrentTab !== 'function') return;
        } else if (typeof window.openFileTab !== 'function') return;
        path = path.trim();
        if (path.startsWith('<') && path.endsWith('>') && path.length > 2) {
            path = path.slice(1, -1).trim();
        }
        if (path.includes('%') && !(typeof registry !== 'undefined' && registry?.meta?.[path])) {
            try { path = decodeURIComponent(path); } catch (_) {}
        }
        // Optional deep-link target: data-target = JSON { type, value }.
        let opts = {};
        const rawTarget = a.getAttribute('data-target');
        if (rawTarget) {
            try {
                const t = JSON.parse(rawTarget);
                if (t && t.type === 'line') {
                    opts.line = parseInt(String(t.value), 10);
                } else if (t && t.type === 'heading' && t.value) {
                    opts.heading = t.value;
                }
            } catch (_) { /* ignore malformed target */ }
        }
        if (isWikiLink) {
            // Modified clicks are fully ignored for wiki links: no browser-tab
            // follow (blocked below) and no app navigation.
            if (e.button > 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
            // Wiki links replace the current file tab instead of adding one.
            try {
                window.openFileInCurrentTab(path, { ...opts, viewMode: 'render' });
            } catch (err) {
                if (typeof showToast === 'function') showToast(`Could not open ${path}: ${err.message}`, 'error');
                else window.openFileTab(path, opts);   // fallback: new tab beats nothing
            }
            return;
        }
        window.openFileTab(path, opts);   // switchTab routes to the right viewer by type
    }, true);

    // Never let modifier/auxiliary clicks follow a wiki anchor's href in a
    // browser tab; navigation is handled by the app above.
    const _wikiClickShouldBlock = (e) => {
        const el = e.target && e.target.closest ? e.target.closest('a.md-wiki-link') : null;
        if (!el) return false;
        return e.type === 'auxclick' || e.button > 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey;
    };
    document.addEventListener('auxclick', (e) => {
        if (_wikiClickShouldBlock(e)) e.preventDefault();
    }, true);
    document.addEventListener('click', (e) => {
        if (_wikiClickShouldBlock(e)) e.preventDefault();
    }, true);
}

// --- moveCopyActionIntoStatsRow.js ---
function moveCopyActionIntoStatsRow(targetDiv, statsRow) {
    const actionsRow = targetDiv.querySelector('.assistant-msg-actions');
    if (!actionsRow) return;
    // The stamp lives inside the actions row; carry it into the stats row so it
    // rides the same line as the copy/extract buttons when that row is removed.
    const stamp = actionsRow.querySelector('.msg-stamp');
    if (stamp) statsRow.insertBefore(stamp, statsRow.firstChild);
    const artifactBtn = actionsRow.querySelector('.btn-prompt-action.artifact');
    if (artifactBtn) {
        artifactBtn.style.marginLeft = 'auto';
        statsRow.appendChild(artifactBtn);
    }
    const copyBtn = actionsRow.querySelector('.btn-prompt-action.copy');
    if (copyBtn) {
        if (!artifactBtn) copyBtn.style.marginLeft = 'auto';
        statsRow.appendChild(copyBtn);
    }
    actionsRow.remove();
}

// --- AST_EXPORTS_START ---
window.moveCopyActionIntoStatsRow = moveCopyActionIntoStatsRow;
// --- AST_EXPORTS_END ---

// --- normalizeBlockHTML.js ---
function normalizeBlockHTML(html) {
    if (!html) return html;
    return html
        .replace(/>\s+</g, '><')
        .trim();
}

function _mdImageStableKey(img) {
    if (!img) return '';
    return img.getAttribute('data-resolved-path')
        || img.getAttribute('data-src')
        || img.getAttribute('src')
        || '';
}

// Incrementally reconcile a streaming markdown container so completed top-level
// blocks stay untouched and already-loaded (or in-flight) <img> elements in a
// changing block are transplanted instead of recreated, eliminating flicker.
function patchMarkdownStream(container, html) {
    if (!container) return;
    const nextHtml = html || '';
    if (container._lastStreamHTML === nextHtml) return;
    container._lastStreamHTML = nextHtml;

    const tpl = document.createElement('template');
    tpl.innerHTML = nextHtml;
    const newNodes = Array.from(tpl.content.childNodes);
    const oldNodes = Array.from(container.childNodes);

    let firstDiff = 0;
    const minLen = Math.min(oldNodes.length, newNodes.length);
    while (firstDiff < minLen) {
        const oldN = oldNodes[firstDiff];
        const newN = newNodes[firstDiff];
        if (oldN.nodeType === 1 && newN.nodeType === 1) {
            if (oldN._rawMdHtml !== undefined && oldN._rawMdHtml === newN.outerHTML) {
                firstDiff++;
                continue;
            }
        } else if (oldN.nodeType === 3 && newN.nodeType === 3 && oldN.nodeValue === newN.nodeValue) {
            firstDiff++;
            continue;
        }
        break;
    }

    const imgPool = new Map();
    for (let i = firstDiff; i < oldNodes.length; i++) {
        const oldN = oldNodes[i];
        if (oldN.nodeType !== 1) continue;
        const imgs = oldN.tagName === 'IMG' ? [oldN] : Array.from(oldN.querySelectorAll('img'));
        for (const img of imgs) {
            const key = _mdImageStableKey(img);
            if (!key) continue;
            const res = img.getAttribute('data-resolved');
            const isReusable = res === 'true' || res === 'pending' || (!img.hasAttribute('data-src') && img.complete);
            if (!isReusable) continue;
            if (!imgPool.has(key)) imgPool.set(key, []);
            imgPool.get(key).push(img);
        }
    }

    const toInsert = [];
    for (let i = firstDiff; i < newNodes.length; i++) {
        const newN = newNodes[i];
        if (newN.nodeType === 1) {
            newN._rawMdHtml = newN.outerHTML;
            if (imgPool.size > 0) {
                if (newN.tagName === 'IMG') {
                    const key = _mdImageStableKey(newN);
                    const list = key ? imgPool.get(key) : null;
                    if (list && list.length) {
                        const existingImg = list.shift();
                        if (newN.hasAttribute('alt')) existingImg.setAttribute('alt', newN.getAttribute('alt'));
                        if (newN.hasAttribute('title')) existingImg.setAttribute('title', newN.getAttribute('title'));
                        existingImg._rawMdHtml = newN._rawMdHtml;
                        toInsert.push(existingImg);
                        continue;
                    }
                } else {
                    const newImgs = newN.querySelectorAll('img');
                    for (const newImg of newImgs) {
                        const key = _mdImageStableKey(newImg);
                        const list = key ? imgPool.get(key) : null;
                        if (list && list.length) {
                            const existingImg = list.shift();
                            if (newImg.hasAttribute('alt')) existingImg.setAttribute('alt', newImg.getAttribute('alt'));
                            if (newImg.hasAttribute('title')) existingImg.setAttribute('title', newImg.getAttribute('title'));
                            newImg.replaceWith(existingImg);
                        }
                    }
                }
            }
        }
        toInsert.push(newN);
    }

    for (let i = oldNodes.length - 1; i >= firstDiff; i--) {
        if (oldNodes[i].parentNode === container) {
            container.removeChild(oldNodes[i]);
        }
    }
    const frag = document.createDocumentFragment();
    for (const node of toInsert) {
        frag.appendChild(node);
    }
    container.appendChild(frag);
}

// --- AST_EXPORTS_START ---
window.normalizeBlockHTML = normalizeBlockHTML;
window.patchMarkdownStream = patchMarkdownStream;
// --- AST_EXPORTS_END ---

// --- print.js ---
function print(html, cls = "", sessionId) {
    const sid = sessionId || state.activeSessionId;
    const isLive = sid === state.activeSessionId;

    if (!isLive) {
        const s = state.sessions[sid];
        if (s) {
            s.chatHTML = (s.chatHTML || '') + `<div class="log-entry ${cls}">${normalizeBlockHTML(html)}</div>`;
        }
        return null;
    }

    const el = document.createElement('div');
    el.className = `log-entry ${cls}`;
    el.innerHTML = normalizeBlockHTML(html);

    const gen = getGenState(sid);
    if (gen.spinEl && gen.spinEl.parentNode === term) {
        term.insertBefore(el, gen.spinEl);
    } else {
        term.appendChild(el);
    }

    smartScroll();
    return el;
}

// --- AST_EXPORTS_START ---
window.print = print;
// --- AST_EXPORTS_END ---

// --- formatDurationShort.js ---
// Compact duration for the stats row and the per-message stamp.
function formatDurationShort(sec) {
    const s = Math.max(0, Number(sec) || 0);
    return s >= 60 ? `${Math.floor(s / 60)}m ${Math.round(s % 60)}s` : `${s.toFixed(1)}s`;
}

// --- reasonIconFor.js / reasonLabelFor.js ---
// Single source for finish_reason presentation, shared by the stats pill and
// the subtle per-message stamp so the two can never disagree.
const _REASON_META = {
    stop: ['check_circle', 'EOS stop'],
    length: ['timer', 'max length'],
    tool_calls: ['build', 'tool calls'],
    content_filter: ['block', 'content filter'],
    abort: ['cancel', 'aborted'],
    error: ['error', 'error'],
    unknown: ['warning', 'unknown (server omitted)'],
    '': ['warning', 'no finish_reason']
};
function _reasonMeta(reason) {
    if (reason === null || reason === undefined) return _REASON_META[''];
    return _REASON_META[reason] || ['help', String(reason)];
}
function reasonIconFor(reason) { return _reasonMeta(reason)[0]; }
function reasonLabelFor(reason) { return _reasonMeta(reason)[1]; }

// --- renderGenStats.js ---
function renderGenStats(sessionId) {
    const sid = sessionId || state.activeSessionId;
    const gen = getGenState(sid);
    if (!gen.genStartTime) return;
    if (gen.genStatsRendered) return;
    gen.genStatsRendered = true;

    // Stamp the finished turn onto the message card itself (distinct from the
    // stats row below, which startSpinner() wipes on the next spinner). Reads
    // the persisted _meta first so a reload can never re-derive a wrong time.
    const stampTarget = gen.currentAssistantDiv;
    if (stampTarget && typeof window.applyMsgStamp === 'function') {
        const list = (typeof sessionCtx === 'function' ? sessionCtx(sid).messages : null) || [];
        let meta = null;
        for (let i = list.length - 1; i >= 0; i--) {
            if (list[i] && list[i].role === 'assistant' && list[i]._meta) { meta = list[i]._meta; break; }
        }
        window.applyMsgStamp(stampTarget, {
            role: 'assistant',
            tstart: (meta && meta.tstart) || gen.genSessionStartMs || null,
            tdone: (meta && meta.tdone) || Date.now(),
            model: (meta && meta.model) || null,
            provider: (meta && meta.provider) || null,
            reason: gen.genFinishReason || (meta && meta.reason) || null
        });
    }

    const elapsed = ((gen.genEndTime || performance.now()) - gen.genStartTime) / 1000;
    let tks;
    if (gen.genServerTks != null) {
        tks = gen.genServerTks.toFixed(1);
    } else {
        // NOTE: these two are different bases — actualGenTokenCount is billed by the provider,
        // genTokenCount is a chars/4 estimate accumulated in task_runner.js. The tk/s pill is
        // therefore not comparable across providers. Fixing it (mark the estimate, or drop the
        // pill when unmeasured) is a main-agent follow-up, out of scope for the subagent fix.
        const tokenCount = gen.actualGenTokenCount != null ? gen.actualGenTokenCount : gen.genTokenCount;
        tks = tokenCount > 0 && elapsed > 0 ? (tokenCount / elapsed).toFixed(1) : null;
    }
    gen.genTks = tks;

    const saTokCount = Number(gen.subagentTokens) || 0;
    const saEstOnly = Number(gen.subagentTokensEstimated) || 0;
    const saReadChars = Number(gen.subagentReadChars) || 0;
    gen.subagentTokens = 0;
    gen.subagentTokensEstimated = 0;
    gen.subagentReadChars = 0;
    const saTokLabel = saTokCount >= 1000000
        ? `${(saTokCount / 1000000).toFixed(1)}M`
        : (saTokCount >= 1000 ? `${(saTokCount / 1000).toFixed(1)}k` : String(Math.round(saTokCount)));
    const saCharsLabel = saReadChars >= 1000000
        ? `${(saReadChars / 1000000).toFixed(1)}Mc`
        : (saReadChars >= 1000 ? `${(saReadChars / 1000).toFixed(1)}kc` : `${Math.round(saReadChars)}c`);
    // `est.` marks a pill whose total came from the chars/4 fallback rather than the
    // provider, so an estimate is never quoted as a measured cost.
    const saEstSuffix = (saEstOnly > 0 && saEstOnly === saTokCount) ? ' est.' : '';
    const saTitle = `Tokens used by subagents during this turn${saEstSuffix}`
        + (saReadChars ? ` · ${saCharsLabel} read from tools` : '');
    const subagentPill = saTokCount > 0
        ? `<span class="gen-stat-pill subagent-tokens" title="${escapeHTML(saTitle)}"><span class="icon" style="font-size:11px;">account_tree</span>+Subagents: ${saTokLabel}${saEstSuffix} tok</span>`
        : '';

    // The finish_reason pill was dropped: the per-message stamp already carries a
    // reason icon with a tooltip, so the labelled pill was redundant clutter.
    const tksPill = tks ? `<span class="gen-stat-pill tks"><span class="icon" style="font-size:11px;">speed</span>${tks} tk/s</span>` : '';
    const continueBtn = gen.genFinishReason === 'abort' || gen.genFinishReason === 'error' || gen.genFinishReason === 'stop'
        ? `<button class="gen-stat-pill reason-tool_calls gen-continue-btn" style="cursor:pointer;" onclick="window.continueTask()" title="Continue generation"><span class="icon" style="font-size:11px;">play_arrow</span>Continue</button>`
        : '';

    if (sid !== state.activeSessionId) {
        print(`${tksPill}${subagentPill}${continueBtn}`, 'gen-stats-row', sid);
        gen.currentAssistantDiv = null;
        return;
    }

    const targetDiv = gen.currentAssistantDiv;
    if (targetDiv) {
        const statsRow = document.createElement('div');
        statsRow.className = 'gen-stats-row';
        statsRow.innerHTML = `${tksPill}${subagentPill}${continueBtn}`;
        moveCopyActionIntoStatsRow(targetDiv, statsRow);
        targetDiv.appendChild(statsRow);
    } else {
        const statsRow = document.createElement('div');
        statsRow.className = 'gen-stats-row log-entry';
        statsRow.innerHTML = `${tksPill}${subagentPill}${continueBtn}`;
        term.appendChild(statsRow);
    }
    smartScroll();

    gen.currentAssistantDiv = null;
}

// --- AST_EXPORTS_START ---
window.renderGenStats = renderGenStats;
window.formatDurationShort = formatDurationShort;
window.reasonIconFor = reasonIconFor;
window.reasonLabelFor = reasonLabelFor;
// --- AST_EXPORTS_END ---

// --- serializeTermHTML.js ---
function serializeTermHTML() {
    const clone = term.cloneNode(true);
    stripTransientLiveUI(clone);
    const placeholder = 'data:image/svg+xml,%3Csvg xmlns=\'http://www.w3.org/2000/svg\' viewBox=\'0 0 1 1\'%3E%3C/svg%3E';
    clone.querySelectorAll('img[data-src]').forEach(img => {
        img.src = placeholder;
        img.removeAttribute('data-resolved');
        img.classList.add('md-image-loading');
        img.classList.remove('md-image-error');
    });
    return clone.innerHTML;
}

// --- AST_EXPORTS_START ---
window.serializeTermHTML = serializeTermHTML;
// --- AST_EXPORTS_END ---

// --- stripTransientLiveUI.js ---
function stripTransientLiveUI(root) {
    root.querySelectorAll(TRANSIENT_LIVE_SELECTOR).forEach(el => el.remove());
    // Legacy sessions saved before the markers existed: unmarked spinner lines.
    Array.from(root.children).forEach(el => {
        if (el.classList && el.classList.contains('log-entry') &&
            el.querySelector(':scope > .spinner-icon') &&
            (el.querySelector(':scope > .dim') || el.querySelector(':scope > .pending-tool-label'))) {
            el.remove();
        }
    });
}

// --- AST_EXPORTS_START ---
window.stripTransientLiveUI = stripTransientLiveUI;
// --- AST_EXPORTS_END ---

// --- updateWelcomeVisibility.js ---
function updateWelcomeVisibility() {
    const hasMessages = state.messages && state.messages.length > 0;

    if (hasMessages) {
        const welcomeMsg = document.getElementById('welcome-msg');
        if (welcomeMsg) welcomeMsg.style.display = 'none';
    } else {
        const welcomeMsg = document.getElementById('welcome-msg');
        if (!welcomeMsg) {
            const div = document.createElement('div');
            div.className = 'log-entry dim';
            div.id = 'welcome-msg';
            const allModes = ['plan', 'ask', 'code', ...dynamicModes];
            const modeDescriptions = allModes.map(m => {
                const c = MODE_CONFIG[m];
                return `<div>- <b style="color:${c.color}">${c.name}</b>: ${escapeHTML(c.desc || c.placeholder)}</div>`;
            }).join('');

            div.innerHTML = `
                <div><span class="welcome-title">Code Agent Chat</span> - Ready.</div>
                <div class="welcome-list">
                    ${modeDescriptions}
                    <div>- Type <span class="cyan">/</span> for command menu (<span class="cyan">/plan</span>, <span class="cyan">/ask</span>, <span class="cyan">/code</span>, <span class="cyan">/execute-plan</span>, <span class="cyan">/restore</span>, <span class="cyan">/compact</span>).</div>
                    <div>- Use the labeled <span class="yellow">Stop</span> button to cancel generation.</div>
                    <div>- <span class="cyan">↑/↓</span> for history  |  <span class="cyan">/</span> for commands  |  <span class="cyan">@</span> for files  |  <span class="cyan">Tab</span> to accept autocomplete</div>
                </div>
                <div class="welcome-models-card">
                    <div class="welcome-models-header">
                        <span class="icon" style="font-size:14px;">tune</span>
                        <span>Model Settings</span>
                    </div>
                    <div class="welcome-models-body">Pick a model from the dropdown above the prompt, or open settings to edit <code class="cyan">${MODELS_FILE}</code>.</div>
                    <button class="btn-models-edit" onclick="openModelsModal()">
                        <span class="icon" style="font-size:14px;">edit_note</span>
                        <span>Open models settings</span>
                    </button>
                </div>
            `;
            term.appendChild(div);
        } else {
            welcomeMsg.style.display = 'block';
        }
    }
}

// --- AST_EXPORTS_START ---
    window.updateWelcomeVisibility = updateWelcomeVisibility;
// --- AST_EXPORTS_END ---

// --- detachModeDividers.js ---
function detachModeDividers(root) {
    const scope = root && root.querySelectorAll ? root : document;
    const dividers = scope.querySelectorAll('.mode-divider, .chat-prompt-wrap > .mode-divider');
    dividers.forEach(div => {
        const wrap = div.closest('.chat-prompt-wrap') || div.nextElementSibling;
        const chip = div.querySelector('.mode-chat-chip');
        let mode = 'code';
        if (chip) {
            if (chip.classList.contains('plan')) mode = 'plan';
            else if (chip.classList.contains('ask')) mode = 'ask';
            else if (chip.classList.contains('code')) mode = 'code';
        }
        if (wrap) {
            let next = wrap.nextElementSibling;
            while (next && !next.classList.contains('chat-prompt-wrap')) {
                if (next.classList.contains('md-content') && next.classList.contains('log-entry')) {
                    if (!next.classList.contains('mode-plan') && !next.classList.contains('mode-ask') && !next.classList.contains('mode-code')) {
                        next.classList.add(`mode-${mode}`);
                        next.setAttribute('data-mode', mode);
                    }
                    break;
                }
                next = next.nextElementSibling;
            }
        }
        div.remove();
    });
}

if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined' && !window._modeDividerObserver) {
    window._modeDividerObserver = new MutationObserver((mutations) => {
        for (const m of mutations) {
            for (const node of m.addedNodes) {
                if (node.nodeType === 1) {
                    if (node.classList && (node.classList.contains('chat-prompt-wrap') || node.classList.contains('mode-divider'))) {
                        detachModeDividers(node.parentElement || node);
                    } else if (node.querySelectorAll) {
                        detachModeDividers(node);
                    }
                }
            }
        }
    });

    const setupModeDividerObserver = () => {
        const chatEl = document.getElementById('chat');
        if (chatEl) {
            detachModeDividers(chatEl);
            window._modeDividerObserver.observe(chatEl, { childList: true, subtree: true });
        } else {
            setTimeout(setupModeDividerObserver, 50);
        }
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', setupModeDividerObserver);
    } else {
        setupModeDividerObserver();
    }
}

// --- AST_EXPORTS_START ---
    window.detachModeDividers = detachModeDividers;
    window.onMarkdownImageError = onMarkdownImageError;
    window.rehydrateMarkdownImages = rehydrateMarkdownImages;
    window.scheduleChatImageResolution = scheduleChatImageResolution;
// --- AST_EXPORTS_END ---