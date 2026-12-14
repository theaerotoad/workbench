// landing_ui.js — renderer + event wiring for the three-panel start screen.
//
// Rendering rules:
//  * All user data goes through escapeHTML(); highlightText() escapes before it
//    inserts <mark>. No onclick="…" string interpolation anywhere — the mockup's
//    pattern is an injection hazard with workspace/session names.
//  * One delegated click listener on #no-folder-overlay, driven by data-action
//    plus data-entry-* attributes that resolve back to the raw catalog record.
//  * Sort/filter/search are UI-only state: never persisted, never written to the
//    catalog.
//
// The panel itself performs no catalog writes; the only localStorage key it owns
// is `landing_welcome_dismissed`, a pure UI preference.

const LANDING_WELCOME_KEY = 'landing_welcome_dismissed';

const _landing = {
    model: [],            // view-models in catalog (insertion) order
    sortBy: 'opened',
    filter: 'all',
    sidebarQuery: '',
    recentQuery: '',
    expanded: new Set(),  // entry ids with the session drawer open
    welcomeTab: null,
    kbTabs: [],
    kbHistory: [],        // breadcrumbs for followed cross-references
    currentKbSlug: null,
    bound: false,
    renderToken: 0,
    inflight: null,
    busy: new Set()       // entry ids with an in-flight open, blocks double-clicks
};

function _esc(s) {
    return (typeof window.escapeHTML === 'function')
        ? window.escapeHTML(String(s == null ? '' : s))
        : String(s == null ? '' : s);
}

function _relTime(ts) {
    return (typeof window.makeRelativeTimeLabel === 'function')
        ? window.makeRelativeTimeLabel(ts) : '';
}

function _dur(ms) {
    if (typeof window.formatDuration === 'function') return window.formatDuration(ms || 0);
    return `${Math.round((ms || 0) / 1000)}s`;
}

/** Escape first, then highlight. Never trusts the query or the text. */
function highlightText(text, query) {
    const safe = _esc(text);
    const q = String(query || '').trim();
    if (!q) return safe;
    const rx = new RegExp('(' + q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ')', 'gi');
    return safe.replace(rx, '<mark class="landing-match">$1</mark>');
}

// --- AST_EXPORTS_START ---
window.highlightText = highlightText;
// --- AST_EXPORTS_END ---

function _icon(kind) {
    if (kind === 'webdav') return 'dns';
    if (kind === 'virtual') return 'cloud_queue';
    return 'folder';
}

function _kindLabel(kind) {
    if (kind === 'webdav') return 'WebDAV';
    if (kind === 'virtual') return 'Virtual';
    return 'Local';
}

// --- lookup -----------------------------------------------------------------
function _entryId(vm) {
    return String((vm && vm.id) || '');
}

function _entryIdFromEl(el) {
    return el ? String(el.getAttribute('data-entry-id') || '') : '';
}

function _viewModelById(id) {
    return _landing.model.find(vm => _entryId(vm) === id) || null;
}

/** Raw catalog record for a delegated event target. */
function _entryFor(target) {
    const host = target && target.closest ? target.closest('[data-entry-id]') : null;
    const id = _entryIdFromEl(host);
    const vm = id ? _viewModelById(id) : null;
    return vm ? vm.entry : null;
}

// --- filtering --------------------------------------------------------------
function _visibleItems() {
    const filterFn = (typeof window.filterLandingItems === 'function') ? window.filterLandingItems : (a) => a;
    const sortFn = (typeof window.sortLandingItems === 'function') ? window.sortLandingItems : (a) => a;
    let items = filterFn(_landing.model, _landing.filter);
    items = sortFn(items, _landing.sortBy);

    const q = _landing.sidebarQuery.trim().toLowerCase();
    if (q) {
        items = items.filter(vm =>
            String(vm.name || '').toLowerCase().includes(q)
            || String(vm.path || '').toLowerCase().includes(q));
    }
    return items;
}

/**
 * Cards search across workspace name/path/kind and conversation titles (+ exact
 * session id). Message bodies are deliberately not indexed — they live only in
 * per-session fat records, so a body search would mean reading every session of
 * every workspace just to paint the start screen.
 */
function _cardMatches(vm, q) {
    if (!q) return true;
    const needle = q.toLowerCase();
    if (String(vm.name || '').toLowerCase().includes(needle)) return true;
    if (String(vm.path || '').toLowerCase().includes(needle)) return true;
    if (_kindLabel(vm.kind).toLowerCase().includes(needle)) return true;
    return (vm.sessions || []).some(s =>
        String(s.title || '').toLowerCase().includes(needle)
        || String(s.id || '').toLowerCase() === needle);
}

// --- sidebar ---------------------------------------------------------------
function renderLandingSidebar(list) {
    const el = document.getElementById('landingSidebarList');
    if (!el) return;
    const items = Array.isArray(list) ? list : _visibleItems();

    if (!items.length) {
        el.innerHTML = `<div class="landing-empty" style="padding:22px 12px;border:none;">
            <div class="landing-empty-sub">${_landing.sidebarQuery ? 'No matching workspaces' : 'No workspaces yet — create one above.'}</div>
        </div>`;
        return;
    }

    el.innerHTML = items.map(vm => {
        const meta = _landing.sortBy === 'created'
            ? `added ${_relTime(vm.lastAccessed)}`
            : `opened ${_relTime(vm.lastAccessed)}`;
        const busy = _landing.busy.has(_entryId(vm)) ? ' data-busy="1"' : '';
        return `
        <div class="landing-side-item${busy ? ' is-busy' : ''}" data-action="open" data-entry-id="${_esc(_entryId(vm))}" title="${_esc(vm.name)}">
            <span class="icon" style="font-size:15px;color:${vm.kind === 'webdav' ? 'var(--primary)' : 'var(--secondary)'};flex-shrink:0;">${_icon(vm.kind)}</span>
            <div class="landing-side-item-main">
                <div class="landing-side-item-name">${highlightText(vm.name, _landing.sidebarQuery)}</div>
                <div class="landing-side-item-meta">${_esc(meta)}</div>
            </div>
            <button type="button" class="landing-side-remove" data-action="remove" title="${vm.kind === 'virtual' ? 'Delete virtual workspace' : 'Remove from list'}">
                <span class="icon">close</span>
            </button>
        </div>`;
    }).join('');
}

// --- AST_EXPORTS_START ---
window.renderLandingSidebar = renderLandingSidebar;
// --- AST_EXPORTS_END ---

// --- cards -----------------------------------------------------------------
function _sessionMetaLine(s) {
    return `${s.msgCount || 0} msgs · run ${_dur(s.runningTimeMs)} · ${_relTime(s.updatedAt || s.createdAt)}`;
}

function renderLandingCards(list) {
    const el = document.getElementById('landingCardsContainer');
    if (!el) return;
    const base = Array.isArray(list) ? list : _visibleItems();
    const q = _landing.recentQuery.trim();
    const items = q ? base.filter(vm => _cardMatches(vm, q)) : base;

    const countEl = document.getElementById('landingCountLabel');
    if (countEl) {
        const totalSessions = items.reduce((acc, vm) => acc + (vm.sessionTotal || (vm.sessions || []).length), 0);
        countEl.textContent = `${items.length} ${items.length === 1 ? 'workspace' : 'workspaces'} · `
            + `${totalSessions} ${totalSessions === 1 ? 'session' : 'sessions'}`;
    }

    if (!items.length) {
        el.innerHTML = `
        <div class="landing-empty landing-animate">
            <span class="icon">folder_off</span>
            ${q
                ? `<div class="landing-empty-title">Nothing matches “${_esc(q)}”</div>
                   <p class="landing-empty-sub">Try a workspace name, a path fragment, or a conversation title. Message bodies are not searched.</p>
                   <button type="button" class="landing-btn" data-action="clear-search">Clear Search</button>`
                : `<div class="landing-empty-title">No workspaces yet</div>
                   <p class="landing-empty-sub">Open a folder, create a virtual workspace, or connect a WebDAV server to get started.</p>`}
        </div>`;
        return;
    }

    const expanded = _landing.expanded;
    el.innerHTML = items.map(vm => {
        const id = _entryId(vm);
        const sessions = vm.sessions || [];
        const primary = sessions[0] || null;
        const sessionIdMatch = q ? sessions.slice(1).some(s => String(s.title || '').toLowerCase().includes(q.toLowerCase())) : false;
        const isOpen = expanded.has(id) || sessionIdMatch;
        const count = vm.sessionTotal || sessions.length;
        const busy = _landing.busy.has(id);
        const busyAttr = busy ? ' data-busy="1"' : '';
        const extra = (isOpen && sessions.length > 1) ? `
            <div class="landing-sessions landing-animate">
                <div class="landing-sessions-label">Other sessions in ${_esc(vm.name)}</div>
                ${sessions.slice(1).map(s => `
                    <div class="landing-session-row">
                        <button type="button" class="landing-session-main" data-action="resume-session" data-entry-id="${_esc(id)}" data-session-id="${_esc(s.id)}">
                            <div class="landing-session-title">${highlightText(s.title, q)}</div>
                            <div class="landing-session-meta">${_esc(_sessionMetaLine(s))}</div>
                        </button>
                        <button type="button" class="landing-session-resume" data-action="resume-session" data-entry-id="${_esc(id)}" data-session-id="${_esc(s.id)}">Resume</button>
                    </div>`).join('')}
            </div>` : '';

        return `
        <article class="landing-card landing-animate" data-entry-id="${_esc(id)}">
            <div class="landing-card-head">
                <div class="landing-card-id">
                    <div class="landing-card-icon kind-${_esc(vm.kind)}"><span class="icon">${_icon(vm.kind)}</span></div>
                    <div style="min-width:0;">
                        <div class="landing-card-namerow">
                            <button type="button" class="landing-card-name" data-action="open"${busyAttr} title="Open workspace ${_esc(vm.name)}">${highlightText(vm.name, q)}</button>
                        </div>
                        <div class="landing-card-path" title="${_esc(vm.path)}">${highlightText(vm.path, q)}</div>
                    </div>
                </div>
                <div class="landing-card-time">${_esc(_relTime(vm.lastAccessed))}</div>
            </div>

            <div class="landing-card-body">
                <div class="landing-conv-label">Last conversation</div>
                ${primary ? `
                    <button type="button" class="landing-conv-primary" data-action="resume-session" data-entry-id="${_esc(id)}" data-session-id="${_esc(primary.id)}">
                        <span class="icon">forum</span>
                        <div style="min-width:0;">
                            <div class="landing-conv-title">${highlightText(primary.title, q)}</div>
                            <div class="landing-conv-meta">${_esc(_sessionMetaLine(primary))}</div>
                        </div>
                    </button>`
                    : `<div class="landing-conv-empty">No conversations yet — open the workspace from its title.</div>`}
                ${extra}
            </div>

            <div class="landing-card-actions">
                ${count > 1 ? `
                    <div class="landing-card-actions-left">
                        <button type="button" class="landing-btn" data-action="toggle-sessions"${busyAttr}>
                            <span class="icon landing-expander-icon${isOpen ? ' open' : ''}">expand_more</span>
                            <span>${isOpen ? 'Hide' : 'View'} ${count} session${count === 1 ? '' : 's'}</span>
                        </button>
                    </div>` : ''}
                <button type="button" class="landing-btn-ghost" data-action="new-session"${busyAttr}>+ New session</button>
            </div>
        </article>`;
    }).join('');
}

// --- AST_EXPORTS_START ---
window.renderLandingCards = renderLandingCards;
// --- AST_EXPORTS_END ---

function _renderSkeleton(el) {
    if (!el) return;
    el.innerHTML = '<div class="landing-skeleton"></div><div class="landing-skeleton"></div><div class="landing-skeleton"></div>';
}

/**
 * Render the whole start screen. Re-renders synchronously from the module-local
 * cache (no flash), then refreshes from storage. `{ soft: true }` skips the
 * skeleton, for background refreshes triggered by writes elsewhere.
 */
async function renderLanding(opts = {}) {
    if (_workspaceActive()) return;
    landingBindEvents();
    // Painting the catalog with nothing in flight means any veil still up is
    // stale — drop it. A background soft refresh must NOT do this mid-open,
    // or a slow WebDAV/local open would lose its loading state.
    if (!_landing.busy.size) {
        _clearOpeningVeilTimer();
        setLandingOpening(false);
    }

    const cardsEl = document.getElementById('landingCardsContainer');
    const loadFn = (typeof window.loadLandingModel === 'function') ? window.loadLandingModel : null;

    // Paint from cache first.
    renderLandingSidebar();
    renderLandingCards();

    if (!loadFn) return;

    // Two boot paths can ask for the same paint (this module's own start and
    // ui_chat's DOMContentLoaded routing); reuse the in-flight render.
    if (!opts.soft && _landing.inflight) return _landing.inflight;

    const token = ++_landing.renderToken;
    if (!opts.soft && !_landing.model.length) _renderSkeleton(cardsEl);

    _landing.inflight = (async () => {
    try {
        const res = await loadFn({
            sortBy: _landing.sortBy,
            filter: _landing.filter,
            onPatch: (settled) => {
                if (token !== _landing.renderToken) return;
                const all = settled && (settled.allItems || (Array.isArray(settled) ? settled : null));
                if (Array.isArray(all) && all.length) _landing.model = all;
                renderLandingSidebar();
                renderLandingCards();
            }
        });
        if (token !== _landing.renderToken) return;
        if (res && Array.isArray(res.allItems) && res.allItems.length) _landing.model = res.allItems;
        renderLandingSidebar();
        renderLandingCards();
    } catch (e) {
        if (token !== _landing.renderToken) return;
        if (cardsEl) {
            cardsEl.innerHTML = `<div class="landing-empty"><span class="icon">error_outline</span>
                <div class="landing-empty-title">Could not read your workspaces</div>
                <p class="landing-empty-sub">${_esc(e && e.message ? e.message : e)}</p></div>`;
        }
    } finally {
        _landing.inflight = null;
    }
    })();
    return _landing.inflight;
}

// --- AST_EXPORTS_START ---
window.renderLanding = renderLanding;
// --- AST_EXPORTS_END ---

/**
 * Is a workspace open? `window.rootHandle` is a one-time snapshot taken at boot
 * (state_manager.js), so it can't be trusted here — use the same DOM contract
 * the rest of the app uses (cf. ui_chat.js's isWorkspaceActive).
 */
function _workspaceActive() {
    if (typeof window.isNoFolderOverlayHidden === 'function' && window.isNoFolderOverlayHidden()) return true;
    return !!(document.body && document.body.classList.contains('has-workspace'));
}

/** Background refresh hook, safe to call from anywhere. */
let _softTimer = null;
function refreshLandingSoft() {
    // A workspace is open (or opening): the start screen isn't visible, so don't
    // spend IndexedDB reads on it.
    if (_workspaceActive()) return;
    // Coalesce bursts — session-index writes can arrive several times in a row.
    if (_softTimer) return;
    _softTimer = setTimeout(() => {
        _softTimer = null;
        if (_workspaceActive()) return;
        renderLanding({ soft: true });
    }, 150);
}

// --- AST_EXPORTS_START ---
window.refreshLandingSoft = refreshLandingSoft;
// --- AST_EXPORTS_END ---

// --- welcome panel ---------------------------------------------------------
function _renderWelcomeTabs(activeTab) {
    const tabsEl = document.getElementById('welcomeTabs');
    if (!tabsEl) return;
    const tabs = _landing.kbTabs || [];
    tabsEl.innerHTML = tabs.map(t => `
        <button type="button" role="tab" class="welcome-tab${t.tab === activeTab ? ' active' : ''}"
            data-action="welcome-tab" data-tab="${_esc(t.tab)}"
            aria-selected="${t.tab === activeTab ? 'true' : 'false'}">${_esc(t.title)}</button>
    `).join('');
}

async function selectWelcomeTab(tabKey, opts = {}) {
    const tabs = _landing.kbTabs || [];
    if (!tabs.length) await _loadKbTabs();
    const list = _landing.kbTabs || [];
    const tab = list.find(t => t.tab === tabKey) || list[0];
    if (!tab) return;
    _landing.welcomeTab = tab.tab;
    if (!opts.keepHistory) { _landing.kbHistory = []; _landing.currentKbSlug = null; }
    _renderWelcomeTabs(tab.tab);
    await _renderKbDoc(tab.docs[0] ? (tab.docs[0].slug || tab.docs[0].path) : tab.tab);
}

async function _loadKbTabs() {
    if (typeof window.getKbTabs !== 'function') return;
    try {
        _landing.kbTabs = await window.getKbTabs();
    } catch (e) {
        _landing.kbTabs = [];
    }
}

async function _renderKbDoc(slugOrPath, fragment) {
    const body = document.getElementById('welcomeTabBody');
    if (!body || typeof window.getKbDoc !== 'function') return;

    let res = null;
    try {
        res = await window.getKbDoc(slugOrPath);
    } catch (e) {
        res = null;
    }

    const crumb = _landing.kbHistory.length
        ? `<div class="landing-kb-crumb">
             <button type="button" class="landing-kb-back" data-action="kb-back">
               <span class="icon">arrow_back</span><span>Back</span>
             </button>
             <span>${_esc(_landing.kbHistory[_landing.kbHistory.length - 1].label)}</span>
           </div>`
        : '';
    const sourceNote = (typeof window.getKbSource === 'function' && window.getKbSource() === 'fallback')
        ? `<div class="landing-kb-note">These are abbreviated built-in notes. Run
             <code>python3 server.py --static-dir unpacked --kb-dir kb</code> — or rebuild
             <code>index.html</code> with <code>build_esbuild.py</code> — for the full
             cross-referenced docs in <code>kb/</code>.</div>`
        : '';

    if (!res) {
        body.innerHTML = crumb + `<div class="kb-markdown landing-animate"><p>No documentation found for
            <code>${_esc(slugOrPath)}</code>.</p></div>` + sourceNote;
        return;
    }

    _landing.currentKbSlug = slugOrPath;
    if (typeof window.renderKbMarkdown === 'function') {
        window.renderKbMarkdown(body, res.text, {
            currentPath: res.path,
            fragment: fragment || '',
            onNavigate: (href, label) => _followKbLink(href, label)
        });
        if (crumb || sourceNote) body.insertAdjacentHTML('afterbegin', crumb + sourceNote);
    } else {
        body.innerHTML = crumb + `<div class="kb-markdown landing-animate">${_esc(res.text)}</div>` + sourceNote;
    }
}

/**
 * Turn a clicked href into { path, fragment }. kb_docs.js rewrites relative
 * cross-references to `#kb-ref:<path>[#fragment]` before rendering, so that is
 * the main shape handled here; a plain `#anchor` (same-doc heading) and a raw
 * `./x.md` are accepted too.
 */
function _kbTargetFromHref(href) {
    const h = String(href || '').trim();
    if (!h) return null;
    if (/^(https?:|mailto:|data:|\/\/)/i.test(h)) return null;

    if (typeof window.parseKbRefHref === 'function') {
        const parsed = window.parseKbRefHref(h);
        if (parsed) return { path: parsed.path, fragment: parsed.fragment || '' };
    }
    if (h.startsWith('#')) return { path: '', fragment: h.slice(1) };
    const hashAt = h.indexOf('#');
    const path = hashAt === -1 ? h : h.slice(0, hashAt);
    if (!path || path.indexOf('.') === -1) return null;
    return { path: path.replace(/^\.?\//, ''), fragment: hashAt === -1 ? '' : h.slice(hashAt + 1) };
}

/**
 * Follow a relative cross-reference (`./other.md`, optionally `#anchor`).
 * If the target doc owns a different welcome tab, switch tabs; otherwise swap
 * the content in place. A breadcrumb + Back control is shown afterwards.
 */
async function _followKbLink(href, label) {
    const ref = _kbTargetFromHref(href);
    if (!ref) return;

    // Same-doc heading: scroll to it instead of re-rendering.
    if (!ref.path) {
        _scrollKbFragment(ref.fragment);
        return;
    }

    const key = ref.path.replace(/\.md$/i, '');
    const tabs = _landing.kbTabs || [];
    let target = null;
    outer:
    for (const t of tabs) {
        for (const d of (t.docs || [])) {
            if (String(d.slug || '') === key || String(d.path || '').replace(/\.md$/i, '') === key) {
                target = { tab: t.tab, doc: d };
                break outer;
            }
        }
    }

    // Remember where we were so Back returns there.
    if (_landing.currentKbSlug) {
        _landing.kbHistory.push({ slug: _landing.currentKbSlug, label: String(label || ref.path).trim() });
    }

    if (target) {
        // A doc owned by another tab switches tabs rather than dead-ending.
        _landing.welcomeTab = target.tab;
        _renderWelcomeTabs(target.tab);
        await _renderKbDoc(target.doc.slug || target.doc.path, ref.fragment);
        return;
    }
    await _renderKbDoc(ref.path, ref.fragment);
}

function _scrollKbFragment(fragment) {
    if (!fragment) return;
    const body = document.getElementById('welcomeTabBody');
    if (!body) return;
    const sel = (typeof CSS !== 'undefined' && CSS.escape)
        ? '#' + CSS.escape(fragment)
        : '#' + String(fragment).replace(/[^A-Za-z0-9_-]/g, '');
    const el = body.querySelector(sel);
    if (el) el.scrollIntoView({ block: 'start' });
}

/** Breadcrumb Back: re-render the doc we followed the link from. */
async function _kbBack() {
    if (!_landing.kbHistory.length) return;
    const prev = _landing.kbHistory.pop();
    await _renderKbDoc(prev.slug);
}

async function initWelcomePanel() {
    await _loadKbTabs();
    const first = (_landing.kbTabs && _landing.kbTabs[0]) ? _landing.kbTabs[0].tab : null;
    if (first) await selectWelcomeTab(first);
}

// --- welcome dismissal (UI preference only — not catalog data) -------------
function applyWelcomeDismissal() {
    let dismissed = false;
    try { dismissed = localStorage.getItem(LANDING_WELCOME_KEY) === '1'; } catch (e) { dismissed = false; }
    document.body.classList.toggle('landing-no-welcome', dismissed);
    return dismissed;
}

// --- AST_EXPORTS_START ---
window.applyWelcomeDismissal = applyWelcomeDismissal;
window.selectWelcomeTab = selectWelcomeTab;
window.initWelcomePanel = initWelcomePanel;
// --- AST_EXPORTS_END ---

// --- opening veil ----------------------------------------------------------
/**
 * Cover the whole start screen while a workspace opens.
 *
 * setWorkspace() flags `has-workspace` and writes the workspace name into the
 * header up front, but only adds `.hidden` to #no-folder-overlay at the very
 * end — after syncWorkspace()/syncAgentFilesWithWorkspace(). On a slow machine
 * that gap shows the catalog *and* a half-populated IDE simultaneously. The
 * veil closes it: it appears the moment an open is committed and lifts when the
 * open resolves (or fails, leaving the catalog usable).
 * @param {boolean} on
 * @param {string} [name] workspace name to display
 */
function setLandingOpening(on, name) {
    const body = document.body;
    if (!body) return;
    const veil = document.getElementById('landingOpeningVeil');
    if (on) {
        const label = document.getElementById('landingOpeningName');
        if (label) label.textContent = name ? ('Opening ' + name + '…') : 'Opening workspace…';
        if (veil) veil.setAttribute('aria-hidden', 'false');
        body.classList.add('landing-opening');
        return;
    }
    body.classList.remove('landing-opening');
    if (veil) veil.setAttribute('aria-hidden', 'true');
}

// --- AST_EXPORTS_START ---
window.setLandingOpening = setLandingOpening;
// --- AST_EXPORTS_END ---

// --- busy guard ------------------------------------------------------------
// Arm the veil after a beat: a workspace that opens quickly should never flash
// it, but a slow one (large folder, WebDAV round-trips) must not show the
// catalog behind a half-populated IDE.
let _openingTimer = null;
function _armOpeningVeil(name) {
    _clearOpeningVeilTimer();
    _openingTimer = setTimeout(() => {
        _openingTimer = null;
        setLandingOpening(true, name);
    }, 220);
}
function _clearOpeningVeilTimer() {
    if (_openingTimer) { clearTimeout(_openingTimer); _openingTimer = null; }
}

function _withBusy(id, fn) {
    if (!id || _landing.busy.has(id)) return Promise.resolve(false);
    _landing.busy.add(id);
    const vm = _viewModelById(id);
    _armOpeningVeil(vm && vm.name);
    renderLandingSidebar();
    renderLandingCards();
    const done = (v) => {
        _landing.busy.delete(id);
        // Must run before the _workspaceActive() early-return: that flag flips
        // as soon as setWorkspace() adds `has-workspace`, long before the
        // overlay is hidden.
        _clearOpeningVeilTimer();
        setLandingOpening(false);
        if (_workspaceActive()) return v;   // workspace opened; nothing to repaint
        renderLandingSidebar();
        renderLandingCards();
        return v;
    };
    return Promise.resolve(fn()).then(done, (err) => {
        done(false);
        throw err;
    });
}

function _vmIdFor(target) {
    const host = target && target.closest ? target.closest('[data-entry-id]') : null;
    return _entryIdFromEl(host);
}

// --- event wiring ----------------------------------------------------------
function landingBindEvents() {
    if (_landing.bound) return;
    const overlay = document.getElementById('no-folder-overlay');
    if (!overlay) return;
    _landing.bound = true;

    overlay.addEventListener('click', async (e) => {
        const actionEl = e.target.closest ? e.target.closest('[data-action]') : null;
        if (!actionEl) return;
        const action = actionEl.getAttribute('data-action');
        const id = _vmIdFor(actionEl);
        const vm = id ? _viewModelById(id) : null;

        switch (action) {
            case 'open': {
                if (!vm) return;
                e.preventDefault();
                try {
                    await _withBusy(id, () => (typeof window.openFromCatalogEntry === 'function')
                        && window.openFromCatalogEntry(vm.entry));
                } catch (err) {
                    if (typeof window.showToast === 'function') window.showToast('Could not open workspace', 'error');
                }
                return;
            }
            case 'resume-session': {
                if (!vm) return;
                e.preventDefault();
                const sessionId = actionEl.getAttribute('data-session-id') || '';
                try {
                    await _withBusy(id, () => (typeof window.resumeWorkspaceSession === 'function')
                        && window.resumeWorkspaceSession(vm.entry, sessionId));
                } catch (err) {
                    if (typeof window.showToast === 'function') window.showToast('Could not resume that session', 'error');
                }
                return;
            }
            case 'new-session': {
                if (!vm) return;
                e.preventDefault();
                try {
                    await _withBusy(id, () => (typeof window.newSessionInWorkspace === 'function')
                        && window.newSessionInWorkspace(vm.entry));
                } catch (err) {
                    if (typeof window.showToast === 'function') window.showToast('Could not start a new session', 'error');
                }
                return;
            }
            case 'toggle-sessions': {
                if (!vm) return;
                e.preventDefault();
                if (_landing.expanded.has(id)) _landing.expanded.delete(id);
                else _landing.expanded.add(id);
                renderLandingCards();
                return;
            }
            case 'remove': {
                if (!vm) return;
                e.preventDefault();
                e.stopPropagation();
                if (typeof window.removeCatalogEntry !== 'function') return;
                try {
                    await window.removeCatalogEntry(vm.entry);
                    _landing.model = _landing.model.filter(x => _entryId(x) !== id);
                    _landing.expanded.delete(id);
                    renderLandingSidebar();
                    renderLandingCards();
                } catch (err) {
                    if (typeof window.showToast === 'function') window.showToast('Could not remove workspace', 'error');
                }
                return;
            }
            case 'clear-search': {
                e.preventDefault();
                _landing.recentQuery = '';
                const s = document.getElementById('landingRecentSearch');
                if (s) s.value = '';
                _syncClearButton();
                renderLandingCards();
                return;
            }
            case 'welcome-tab': {
                e.preventDefault();
                await selectWelcomeTab(actionEl.getAttribute('data-tab'));
                return;
            }
            case 'kb-back': {
                e.preventDefault();
                await _kbBack();
                return;
            }
            default: return;
        }
    });

    // Sort + filter chips (UI state only — never written to the catalog).
    overlay.querySelectorAll('.landing-sort-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const sort = btn.getAttribute('data-sort') === 'created' ? 'created' : 'opened';
            if (sort === _landing.sortBy) return;
            _landing.sortBy = sort;
            overlay.querySelectorAll('.landing-sort-btn').forEach(b => b.classList.toggle('active', b === btn));
            renderLandingSidebar();
            renderLandingCards();
        });
    });
    overlay.querySelectorAll('.landing-chip').forEach(chip => {
        chip.addEventListener('click', () => {
            const filter = chip.getAttribute('data-filter') || 'all';
            if (filter === _landing.filter) return;
            _landing.filter = filter;
            overlay.querySelectorAll('.landing-chip').forEach(c => c.classList.toggle('active', c === chip));
            renderLanding();
        });
    });

    const sideSearch = document.getElementById('landingSidebarSearch');
    if (sideSearch) {
        sideSearch.addEventListener('input', () => {
            _landing.sidebarQuery = sideSearch.value || '';
            renderLandingSidebar();
        });
    }

    const recentSearch = document.getElementById('landingRecentSearch');
    if (recentSearch) {
        recentSearch.addEventListener('input', () => {
            _landing.recentQuery = recentSearch.value || '';
            _syncClearButton();
            renderLandingCards();
        });
    }

    // Ctrl/Cmd+K → focus the card search; Escape → clear it. Bound only while
    // the overlay is visible. There is no central hotkey registry (ui_layout.js
    // owns only `g c`/`g w` and Ctrl+[ / Ctrl+], neither of which collides).
    document.addEventListener('keydown', (e) => {
        if (_workspaceActive()) return;   // hotkeys belong to the IDE, not the start screen
        if ((e.ctrlKey || e.metaKey) && (e.key === 'k' || e.key === 'K')) {
            const input = document.getElementById('landingRecentSearch');
            if (!input) return;
            e.preventDefault();
            input.focus();
            input.select();
            return;
        }
        if (e.key === 'Escape') {
            if (document.body.classList.contains('landing-sidebar-open')) {
                document.body.classList.remove('landing-sidebar-open');
                return;
            }
            const active = document.activeElement;
            if (active && active.id === 'landingRecentSearch' && active.value) {
                e.preventDefault();
                active.value = '';
                _landing.recentQuery = '';
                _syncClearButton();
                renderLandingCards();
                return;
            }
            if (active && active.id === 'landingSidebarSearch' && active.value) {
                e.preventDefault();
                active.value = '';
                _landing.sidebarQuery = '';
                renderLandingSidebar();
            }
        }
    });

    // Mobile drawer + welcome toggles live outside the delegated flow because
    // their buttons are injected with static markup.
    const menuBtn = document.getElementById('landingMobileMenuBtn');
    if (menuBtn) menuBtn.addEventListener('click', () => document.body.classList.toggle('landing-sidebar-open'));
    const backdrop = document.getElementById('landingSidebarBackdrop');
    if (backdrop) backdrop.addEventListener('click', () => document.body.classList.remove('landing-sidebar-open'));
    const closeWelcome = document.getElementById('closeWelcomeBtn');
    if (closeWelcome) closeWelcome.addEventListener('click', () => {
        try { localStorage.setItem(LANDING_WELCOME_KEY, '1'); } catch (err) { /* private mode */ }
        document.body.classList.add('landing-no-welcome');
        document.body.classList.remove('landing-welcome-open');
    });
    const welcomeToggle = document.getElementById('landingWelcomeToggle');
    if (welcomeToggle) welcomeToggle.addEventListener('click', () => {
        try { localStorage.removeItem(LANDING_WELCOME_KEY); } catch (err) { /* private mode */ }
        document.body.classList.remove('landing-no-welcome');
        document.body.classList.add('landing-welcome-open');
    });
}
// --- AST_EXPORTS_START ---
window.landingBindEvents = landingBindEvents;
// --- AST_EXPORTS_END ---

function _syncClearButton() {
    const btn = document.getElementById('landingRecentSearchClear');
    if (!btn) return;
    btn.style.display = _landing.recentQuery ? 'inline-flex' : 'none';
}

// --- boot ------------------------------------------------------------------
(function landingInit() {
    const start = () => {
        applyWelcomeDismissal();
        _syncClearButton();
        landingBindEvents();
        initWelcomePanel();
        renderLanding();
    };
    if (typeof document === 'undefined') return;
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', start, { once: true });
    } else {
        start();
    }
})();
