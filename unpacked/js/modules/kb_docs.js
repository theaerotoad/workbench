// kb_docs.js — model for the "Welcome to Workbench" panel's shared documentation.
//
// Cross-referenceable markdown lives in the repo-level `kb/` folder and reaches
// the browser through one of three sources, in this precedence order:
//   1. GET /api/kb            (server.py --kb-dir kb — live, always current)
//   2. window.__KB_EMBEDDED__ (the `#kb-embedded` JSON block build_esbuild.py
//                              inlines into the single-file index.html)
//   3. FALLBACK_TABS          (a tiny built-in stub so a hand-made static file
//                              still says something useful)
//
// Modelled on modules/server_info.js: one cached probe per session, an
// AbortController timeout, resolve null on 404/network error, never throw.

const KB_INDEX_URL = '/api/kb';
const KB_FILE_URL = '/api/kb/file';
const KB_EMBEDDED_ID = 'kb-embedded';

let _index = null;          // resolved doc list, or null
let _probed = false;
let _pending = null;
let _source = 'unknown';    // 'server' | 'embedded' | 'fallback' | 'none'
const _docCache = new Map();   // slug/path -> { text, path }

// Last-resort content so the panel is never empty on a bare static build.
const FALLBACK_TABS = [
    {
        slug: 'getting-started', tab: 'start', title: 'Get Started', order: 10,
        summary: 'Pick or connect a workspace in three steps',
        body: [
            '## Get Started',
            '',
            '1. **Pick or connect a workspace** — a Virtual workspace for browser-only',
            '   work, or a real folder over WebDAV.',
            '2. **Select your model endpoint** in Settings.',
            '3. **Co-work in Plan, Ask, or Code.** Conversations are tracked per workspace.',
            '',
            '> Full docs ship in the `kb/` folder. Start the server with',
            '> `python3 server.py --static-dir unpacked --kb-dir kb` — or rebuild',
            '> `index.html` with `build_esbuild.py` — to see them here.',
            '',
            'See [browser support](./browser-support.md) for what each browser can open.'
        ].join('\n')
    },
    {
        slug: 'browser-support', tab: 'browser', title: 'Browser Support', order: 90,
        summary: 'What each browser can open',
        body: [
            '## Browser Support',
            '',
            'Non-Chromium browsers cannot open folders directly from disk. Connect a',
            'local WebDAV endpoint for full disk access in any browser.',
            '',
            'Start the server with `--kb-dir kb` for the full table.'
        ].join('\n')
    }
];

function _embeddedPayload() {
    // Preferred: a global the build sets. Otherwise parse the inlined <script>
    // block, which is what build_esbuild.py actually emits.
    const w = (typeof window !== 'undefined') ? window.__KB_EMBEDDED__ : null;
    if (w && Array.isArray(w.docs)) return w;
    if (typeof document === 'undefined') return null;
    const el = document.getElementById(KB_EMBEDDED_ID);
    if (!el) return null;
    try {
        const parsed = JSON.parse(el.textContent || '{}');
        return (parsed && Array.isArray(parsed.docs)) ? parsed : null;
    } catch (e) {
        return null;
    }
}

async function _fetchJson(url, timeoutMs) {
    const controller = (typeof AbortController === 'function') ? new AbortController() : null;
    let timer = null;
    try {
        if (controller) {
            timer = setTimeout(() => { try { controller.abort(); } catch (e) { /* ignore */ } }, Math.max(100, timeoutMs));
        }
        const res = await fetch(url, {
            method: 'GET', cache: 'no-store',
            signal: controller ? controller.signal : undefined
        });
        if (!res || !res.ok) return null;
        const data = await res.json();
        if (!data || typeof data !== 'object') return null;
        return data;
    } catch (e) {
        return null;
    } finally {
        if (timer) clearTimeout(timer);
    }
}

async function _fetchDocText(path, timeoutMs) {
    const controller = (typeof AbortController === 'function') ? new AbortController() : null;
    let timer = null;
    try {
        if (controller) {
            timer = setTimeout(() => { try { controller.abort(); } catch (e) { /* ignore */ } }, Math.max(100, timeoutMs));
        }
        const res = await fetch(KB_FILE_URL + '?path=' + encodeURIComponent(path), {
            method: 'GET', cache: 'no-store',
            signal: controller ? controller.signal : undefined
        });
        if (!res || !res.ok) return null;
        return await res.text();
    } catch (e) {
        return null;
    } finally {
        if (timer) clearTimeout(timer);
    }
}

function _normalizeDoc(d, fallbackSlug) {
    const slug = String((d && d.slug) || fallbackSlug || '').replace(/\.md$/i, '');
    return {
        slug,
        path: String((d && d.path) || (slug + '.md')),
        title: String((d && d.title) || slug),
        tab: String((d && d.tab) || slug || 'start'),
        order: Number(d && d.order) || 100,
        summary: String((d && d.summary) || ''),
        updated: (d && d.updated) || null,
        body: (typeof d.body === 'string' && d.body) ? d.body : null
    };
}

/**
 * Resolve (and cache) the doc list. Never throws.
 * @param {{force?: boolean, timeoutMs?: number}} [opts]
 * @returns {Promise<Array<Object>>}
 */
async function getKbIndex(opts = {}) {
    const timeoutMs = opts.timeoutMs || 2000;
    if (!opts.force && _probed) return _index || [];
    if (!opts.force && _pending) return _pending;

    _pending = (async () => {
        let docs = null;

        // 1. live server
        const data = await _fetchJson(KB_INDEX_URL, timeoutMs);
        if (data && data.enabled && Array.isArray(data.docs) && data.docs.length) {
            docs = data.docs.map(d => _normalizeDoc(d));
            _source = 'server';
        }

        // 2. build-inlined copy
        if (!docs) {
            const embedded = _embeddedPayload();
            if (embedded && embedded.docs.length) {
                docs = embedded.docs.map(d => _normalizeDoc(d));
                _source = 'embedded';
            }
        }

        // 3. stub
        if (!docs) {
            docs = FALLBACK_TABS.map(d => _normalizeDoc(d));
            _source = 'fallback';
        }

        docs.sort((a, b) => (a.order - b.order) || a.title.localeCompare(b.title));
        _index = docs;
        _probed = true;
        _pending = null;
        return docs;
    })();

    return _pending;
}

// --- AST_EXPORTS_START ---
window.getKbIndex = getKbIndex;
// --- AST_EXPORTS_END ---

/** 'server' | 'embedded' | 'fallback' | 'none' — lets the UI hint at `--kb-dir`. */
function getKbSource() { return _probed ? _source : 'unknown'; }

// --- AST_EXPORTS_START ---
window.getKbSource = getKbSource;
// --- AST_EXPORTS_END ---

function _findDoc(slugOrPath) {
    const list = _index || [];
    const key = String(slugOrPath || '').replace(/^\.?\//, '').replace(/\.md$/i, '');
    return list.find(d => d.slug === key) || list.find(d => d.path.replace(/\.md$/i, '') === key) || null;
}

/**
 * Drop a leading YAML front-matter block from a doc body.
 *
 * Only needed for docs fetched from the server: `/api/kb/file` returns the raw
 * .md, while build_esbuild.py strips the block (strip_frontmatter) before
 * embedding. Without this, server mode renders "title: / tab: / order:" as text.
 * Deliberately mirrors the build's regex and only fires on a leading `---`.
 */
function stripKbFrontmatter(text) {
    const s = String(text == null ? '' : text);
    if (!/^\uFEFF?---[ \t]*\r?\n/.test(s)) return s;
    return s.replace(/^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*\r?\n?/, '');
}

// --- AST_EXPORTS_START ---
window.stripKbFrontmatter = stripKbFrontmatter;
// --- AST_EXPORTS_END ---

/**
 * Resolve a document's markdown text by slug or relative path.
 * Prefers an already-inlined body (embedded build), then the server file route.
 * @returns {Promise<{text: string, path: string, doc: Object|null}|null>}
 */
async function getKbDoc(slugOrPath, opts = {}) {
    if (!slugOrPath) return null;
    const key = String(slugOrPath).replace(/^\.?\//, '');
    if (!key) return null;
    if (!opts.force && _docCache.has(key)) {
        const hit = _docCache.get(key);
        return { text: hit.text, path: hit.path, doc: hit.doc || null };
    }

    await getKbIndex();
    const doc = _findDoc(slugOrPath);
    const lookupKeys = [key];
    if (doc) lookupKeys.push(doc.path, doc.slug + '.md', doc.slug);

    const cachedHit = lookupKeys.map(k => _docCache.get(k)).find(Boolean);
    if (cachedHit && !opts.force) {
        return { text: cachedHit.text, path: cachedHit.path, doc: cachedHit.doc || doc };
    }

    let text = (doc && doc.body) ? doc.body : null;

    if (!text && _source === 'server' && doc) {
        text = await _fetchDocText(doc.path, opts.timeoutMs || 2500);
    }
    if (!text && doc) {
        // Server may not have shipped bodies in the index; try the file route
        // anyway (harmless 404 when there is no server).
        text = await _fetchDocText(doc.path, opts.timeoutMs || 1500);
    }
    if (!text) {
        const embedded = _embeddedPayload();
        if (embedded) {
            const match = embedded.docs.find(d => {
                const p = String(d.path || (d.slug + '.md'));
                return p === key || p.replace(/^\.?\//, '') === key
                    || String(d.slug) === key.replace(/\.md$/i, '');
            });
            if (match && typeof match.body === 'string') text = match.body;
        }
    }
    if (!text) return null;

    // Single choke point for all three sources, so server-served raw .md and
    // any body that still carries its `---` block render identically.
    const record = { text: stripKbFrontmatter(text), path: (doc && doc.path) || key, doc };
    lookupKeys.forEach(k => _docCache.set(k, record));
    return record;
}

// --- AST_EXPORTS_START ---
window.getKbDoc = getKbDoc;
// --- AST_EXPORTS_END ---

/**
 * Group docs into panel tabs: one tab per distinct `tab` key, ordered by the
 * lowest `order` inside it.
 * @returns {Promise<Array<{tab: string, title: string, docs: Array<Object>}>>}
 */
async function getKbTabs() {
    const docs = await getKbIndex();
    const groups = new Map();
    for (const d of docs) {
        const key = d.tab || d.slug || 'misc';
        if (!groups.has(key)) groups.set(key, { tab: key, title: d.title || key, docs: [], order: d.order });
        const g = groups.get(key);
        g.order = Math.min(g.order, d.order);
        // The lowest-ordered doc names the tab.
        if (d.order <= g.docs.reduce((m, x) => Math.min(m, x.order), Infinity)) g.title = d.title || g.title;
        g.docs.push(d);
    }
    const tabs = Array.from(groups.values());
    tabs.forEach(g => g.docs.sort((a, b) => a.order - b.order || a.title.localeCompare(b.title)));
    tabs.sort((a, b) => a.order - b.order || a.title.localeCompare(b.title));
    return tabs;
}

// --- AST_EXPORTS_START ---
window.getKbTabs = getKbTabs;
// --- AST_EXPORTS_END ---

// Prefix a relative cross-reference becomes once rewritten for the renderer.
const KB_REF_PREFIX = '#kb-ref:';

/**
 * Rewrite relative markdown links (`[x](./other.md)` / `[x](other.md)`, with an
 * optional `#fragment`) into in-document anchors `#kb-ref:./other.md#fragment`.
 *
 * Why: formatMarkdownSnippet() treats any non-external, non-`#` link target as a
 * *workspace file* link, which a delegated capture-phase listener in
 * chat_render.js opens as a file tab. Turning them into plain anchors keeps the
 * chat renderer out of it, so a KB link never tries to open `kb/webdav.md` from
 * the workspace, in any build, without touching the chat code path.
 *
 * Fenced code blocks are left alone.
 */
function rewriteKbLinks(markdown) {
    const text = String(markdown || '');
    const parts = text.split(/(```[\s\S]*?```)/g);   // odd indices are code fences
    const linkRe = /(\[[^\]]*\]\(\s*)(\.?\/?[A-Za-z0-9_.\/-]+\.md)((?:#[^)\s]*)?)(\s*\))/g;
    return parts.map((chunk, i) => {
        if (i % 2 === 1) return chunk;                 // inside a fence
        return chunk.replace(linkRe, (m, pre, path, frag, post) => pre + KB_REF_PREFIX + path + (frag || '') + post);
    }).join('');
}

// --- AST_EXPORTS_START ---
window.rewriteKbLinks = rewriteKbLinks;
// --- AST_EXPORTS_END ---

/**
 * Split a rewritten `#kb-ref:` href back into { path, fragment }.
 * `path` is normalised (no leading `./` or `/`); null when href isn't a kb ref.
 */
function parseKbRefHref(href) {
    const h = String(href || '');
    if (!h.startsWith(KB_REF_PREFIX)) return null;
    const body = h.slice(KB_REF_PREFIX.length);
    const hashAt = body.indexOf('#');
    const rawPath = hashAt === -1 ? body : body.slice(0, hashAt);
    return {
        path: rawPath.replace(/^\.\//, '').replace(/^\/+/, ''),
        fragment: hashAt === -1 ? '' : body.slice(hashAt + 1)
    };
}

// --- AST_EXPORTS_START ---
window.parseKbRefHref = parseKbRefHref;
window.KB_REF_PREFIX = KB_REF_PREFIX;
// --- AST_EXPORTS_END ---

/** Slugify heading text so `#fragment` cross-links can land somewhere. */
function _slugifyHeading(text) {
    return String(text || '').trim().toLowerCase()
        .replace(/[^a-z0-9\s-]/g, '')
        .replace(/\s+/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-|-$/g, '');
}

/**
 * Render markdown into a container and make cross-references work in place.
 * Relative links and heading anchors are handled here; external links already
 * open in a new tab via formatMarkdownSnippet's own `rel="noopener noreferrer"`.
 *
 * @param {HTMLElement} container
 * @param {string} markdown
 * @param {{onNavigate?: Function, currentPath?: string, fragment?: string}} [opts]
 */
function renderKbMarkdown(container, markdown, opts = {}) {
    if (!container) return;
    const source = rewriteKbLinks(markdown || '');
    const html = (typeof window.formatMarkdownSnippet === 'function')
        ? window.formatMarkdownSnippet(source, '')
        : String(source);
    container.innerHTML = `<div class="kb-markdown">${html}</div>`;

    // Give headings ids so `#fragment` links resolve inside the panel (the chat
    // renderer emits .md-heading without ids).
    const used = new Set();
    container.querySelectorAll('.kb-markdown h1, .kb-markdown h2, .kb-markdown h3, .kb-markdown h4, .kb-markdown h5, .kb-markdown h6').forEach(h => {
        let id = _slugifyHeading(h.textContent) || 'section';
        while (used.has(id)) id += '-';
        used.add(id);
        h.id = id;
    });

    container.querySelectorAll('a[href]').forEach(a => {
        const href = a.getAttribute('href') || '';
        if (/^(https?:|mailto:|data:|\/\/)/i.test(href)) {
            a.target = '_blank';
            a.rel = 'noopener noreferrer';
            return;
        }
        a.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (typeof opts.onNavigate === 'function') opts.onNavigate(href, a.textContent || href);
        });
    });

    if (opts.fragment) {
        const target = container.querySelector('#' + (typeof CSS !== 'undefined' && CSS.escape
            ? CSS.escape(opts.fragment) : opts.fragment.replace(/[^A-Za-z0-9_-]/g, '')));
        if (target) target.scrollIntoView({ block: 'start' });
    }
}

// --- AST_EXPORTS_START ---
window.renderKbMarkdown = renderKbMarkdown;
// --- AST_EXPORTS_END ---

// Warm the index as soon as the module evaluates (module scripts are deferred).
if (typeof document !== 'undefined' && typeof fetch === 'function') {
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => { getKbIndex().catch(() => {}); }, { once: true });
    } else {
        getKbIndex().catch(() => {});
    }
}
