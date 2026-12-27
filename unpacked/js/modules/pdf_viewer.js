// In-tab PDF viewer: virtualized HiDPI rendering, TextLayer selection,
// outline drawer, in-tab Find (Ctrl+F), fit-width + Ctrl+Wheel zoom,
// password prompts. Reuses window.pdfHost (pdfjs-dist) for zero duplicate
// PDF.js instances and zero re-downloads with agent tools.
(function () {
    'use strict';

    const $ = (id) => document.getElementById(id);

    const PDF_VIEWER_ID = 'pdf-viewer-container';
    const PDF_CONTROLS_ID = 'doc-bar-pdf-controls';
    const SLOT_PAD = 16;                 // CSS gap between slots
    const VERTICAL_PAD = 20;             // top/bottom padding of viewport
    const MAX_MOUNTED = 12;              // hard cap on live canvases
    const RENDER_MARGIN = '600px 0px';   // pre-render buffer
    const MIN_SCALE = 0.25;
    const MAX_SCALE = 4.0;
    const ZOOM_STEP = 1.25;

    // filepath -> TabViewState
    const views = new Map();

    let containerEl = null, bodyEl = null, viewportEl = null, statusEl = null, statusTextEl = null;
    let passwordBarEl = null, passwordInputEl = null, passwordSubmitBtn = null, passwordErrorEl = null;
    let findBarEl = null, findInputEl = null, findCountEl = null, findPrevBtn = null, findNextBtn = null, findCloseBtn = null;
    let outlineEl = null, outlineListEl = null, outlineCloseBtn = null;
    let toolbar = {};
    let io = null;
    let resizeObs = null;
    let resizeTimer = null;
    let findSearchTimer = null;
    const intersecting = new Set();      // slot elements currently in the IO margin

    function isPdfPath(fp) {
        return typeof fp === 'string' && /\.pdf$/i.test(fp);
    }

    // Resolve the load path (key into views) for a tab id. Plain PDF tabs key by
    // their own path; attachment tabs key by the materialized .agent path.
    function fpForTab(tabId) {
        if (typeof tabId !== 'string' || !tabId) return tabId;
        if (tabId.startsWith('attachment:')) {
            const att = (typeof state !== 'undefined' && state && state.attachmentStore)
                ? state.attachmentStore[tabId.replace('attachment:', '')] : null;
            return att && att.materializedPath ? att.materializedPath : null;
        }
        return tabId;
    }

    function isActivePdfVisible() {
        if (!containerEl) return false;
        return containerEl.style.display !== 'none' && getComputedStyle(containerEl).display !== 'none';
    }

    function activeView() {
        const tab = (typeof state !== 'undefined' && state && state.activeTab) ? state.activeTab : null;
        if (!tab) return null;
        const fp = fpForTab(tab) || tab;
        const vs = views.get(fp);
        return vs ? vs : null;
    }

    function baseEl() {
        if (!containerEl) {
            containerEl = $(PDF_VIEWER_ID);
            if (!containerEl) return false;
            bodyEl = containerEl.querySelector('.pdf-viewer-body');
            viewportEl = $('pdf-pages-viewport');
            statusEl = $('pdf-viewer-status');
            statusTextEl = $('pdf-status-text');
            passwordBarEl = $('pdf-password-bar');
            passwordInputEl = $('pdf-password-input');
            passwordSubmitBtn = $('pdf-password-submit');
            passwordErrorEl = $('pdf-password-error');
            findBarEl = $('pdf-find-bar');
            findInputEl = $('pdf-find-input');
            findCountEl = $('pdf-find-count');
            findPrevBtn = $('pdf-find-prev');
            findNextBtn = $('pdf-find-next');
            findCloseBtn = $('pdf-find-close');
            outlineEl = $('pdf-outline-sidebar');
            outlineListEl = $('pdf-outline-list');
            outlineCloseBtn = $('pdf-outline-close');
            toolbar = {
                outlineBtn: $('pdf-toggle-outline'),
                prevBtn: $('pdf-prev-page'),
                nextBtn: $('pdf-next-page'),
                pageInput: $('pdf-page-input'),
                pageCount: $('pdf-page-count'),
                zoomOut: $('pdf-zoom-out'),
                zoomLabel: $('pdf-zoom-label'),
                fitWidth: $('pdf-fit-width'),
                zoomIn: $('pdf-zoom-in'),
                findBtn: $('pdf-toggle-find')
            };
            bindToolbar();
            bindViewport();
            if (typeof ResizeObserver !== 'undefined') {
                resizeObs = new ResizeObserver(() => {
                    if (resizeTimer) clearTimeout(resizeTimer);
                    resizeTimer = setTimeout(() => onViewportResize(), 150);
                });
                if (viewportEl) resizeObs.observe(viewportEl);
            }
        }
        return true;
    }

    function slotFor(vs, pageNum) {
        if (!vs) return null;
        if (!vs.slots) vs.slots = new Map();
        let slot = vs.slots.get(pageNum);
        if (!slot && vs.slotsEl) {
            slot = document.createElement('div');
            slot.className = 'pdf-page-slot';
            slot.dataset.page = String(pageNum);
            if (vs.pageBaseW) {
                // Pre-size using page-1 dimensions so scroll height is stable
                // from the first paint. Actual page dimensions are updated by
                // renderPage() for pages that differ (landscape, etc).
                slot.style.width = Math.max(1, Math.round(vs.pageBaseW * vs.scale)) + 'px';
                slot.style.height = Math.max(1, Math.round(vs.pageBaseH * vs.scale)) + 'px';
            } else {
                slot.style.minHeight = '40px';
            }
            vs.slotsEl.appendChild(slot);
            vs.slots.set(pageNum, slot);
            if (io) io.observe(slot);
        }
        return slot;
    }

    function destroySlots(vs) {
        if (!vs) return;
        if (io) {
            vs.slots && vs.slots.forEach(slot => {
                try { io.unobserve(slot); } catch (_) {}
            });
        }
        vs.slots && vs.slots.clear();
        vs.slotsEl = null;
        if (viewportEl) viewportEl.innerHTML = '';
        vs.mounted = new Set();
        vs.rendering = new Map();
        vs.pageBaseW = 0;
        vs.pageBaseH = 0;
    }

    function buildSlots(vs) {
        destroySlots(vs);
        if (!viewportEl || !vs.handle) return;
        const host = document.createElement('div');
        host.className = 'pdf-pages-host';
        viewportEl.appendChild(host);
        vs.slotsEl = host;
        for (let p = 1; p <= vs.handle.numPages; p++) {
            slotFor(vs, p);
        }
    }

    function ensureObserver() {
        if (io) return;
        io = new IntersectionObserver((entries) => {
            const vs = activeView();
            if (!vs) return;
            for (const entry of entries) {
                const slot = entry.target;
                const pageNum = Number(slot.dataset.page);
                if (!Number.isInteger(pageNum)) continue;
                if (entry.isIntersecting) {
                    intersecting.add(slot);
                    scheduleRender(vs, pageNum);
                } else {
                    intersecting.delete(slot);
                }
            }
            enforceMountLimit(vs);
        }, { root: viewportEl, rootMargin: RENDER_MARGIN });
    }

    function enforceMountLimit(vs) {
        if (!vs || !vs.mounted) return;
        let toFree = vs.mounted.size - MAX_MOUNTED;
        if (toFree <= 0) return;
        // Free from the end (oldest pages) first, skipping intersecting slots.
        // vs.mounted is a Set of page numbers (not a Map of entries), so sort
        // the numbers themselves and iterate them directly.
        for (const pageNum of Array.from(vs.mounted).sort((a, b) => b - a)) {
            if (toFree <= 0) break;
            const slot = vs.slots && vs.slots.get(pageNum);
            if (slot && intersecting.has(slot)) continue;
            unmountPage(vs, pageNum);
            toFree--;
        }
    }

    function cancelRender(vs, pageNum) {
        if (!vs || !vs.rendering) return;
        const job = vs.rendering.get(pageNum);
        if (!job) return;
        vs.rendering.delete(pageNum);
        job.cancelled = true;
        if (job.renderTask) { try { job.renderTask.cancel(); } catch (_) {} }
        if (job.textLayer) { try { job.textLayer.cancel && job.textLayer.cancel(); } catch (_) {} }
    }

    function unmountPage(vs, pageNum) {
        cancelRender(vs, pageNum);
        const slot = vs.slots && vs.slots.get(pageNum);
        if (!slot) return;
        const canvas = slot.querySelector('canvas');
        if (canvas) {
            try { canvas.width = 0; canvas.height = 0; } catch (_) {}
            slot.removeChild(canvas);
        }
        const tl = slot.querySelector('.pdf-text-layer');
        if (tl) slot.removeChild(tl);
        if (vs.pageObjs) {
            const pageObj = vs.pageObjs.get(pageNum);
            if (pageObj) { try { pageObj.cleanup(); } catch (_) {} vs.pageObjs.delete(pageNum); }
        }
        if (vs.mounted) vs.mounted.delete(pageNum);
        slot.classList.remove('rendered', 'rendering');
    }

    async function renderPage(vs, pageNum) {
        if (!vs.handle || vs.closed) return;
        if (vs.rendering && vs.rendering.has(pageNum)) return;
        const slot = slotFor(vs, pageNum);
        if (!slot) return;

        // Snapshot the current generation; renderPage() must NOT bump it (that
        // would invalidate sibling pages rendering concurrently). It only bumps
        // on zoom / tab switch / close.
        const epoch = vs.renderEpoch || 0;
        let pageObj = vs.pageObjs && vs.pageObjs.get(pageNum);
        if (!pageObj) {
            try {
                pageObj = await vs.handle.doc.getPage(pageNum);
            } catch (_) {
                if (vs.renderEpoch === epoch) {
                    slot.classList.add('error');
                    const d = slot.querySelector('.pdf-page-err') || document.createElement('div');
                    d.className = 'pdf-page-err';
                    d.textContent = 'Failed to load page';
                    slot.appendChild(d);
                }
                return;
            }
            if (vs.renderEpoch !== epoch || vs.closed) { try { pageObj.cleanup(); } catch (_) {} return; }
            if (!vs.pageObjs) {
                vs.pageObjs = new Map();
            }
            vs.pageObjs.set(pageNum, pageObj);
        }

        const outputScale = Math.min(window.devicePixelRatio || 1, 2.5);
        const viewport = pageObj.getViewport({ scale: vs.scale });
        const cssW = Math.max(1, viewport.width);
        const cssH = Math.max(1, viewport.height);
        // Update the slot's exact dimensions (pages may differ from page 1, e.g. landscape).
        slot.style.width = cssW + 'px';
        slot.style.height = cssH + 'px';

        // Drop any stale canvas/text layer from a previous zoom and start fresh.
        const oldCanvas = slot.querySelector('canvas');
        if (oldCanvas) {
            try { oldCanvas.width = 0; oldCanvas.height = 0; } catch (_) {}
            slot.removeChild(oldCanvas);
        }
        const oldTl = slot.querySelector('.pdf-text-layer');
        if (oldTl) slot.removeChild(oldTl);
        if (vs.mounted) vs.mounted.delete(pageNum);

        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.floor(cssW * outputScale));
        canvas.height = Math.max(1, Math.floor(cssH * outputScale));
        canvas.style.width = cssW + 'px';
        canvas.style.height = cssH + 'px';
        slot.appendChild(canvas);
        slot.classList.add('rendering');

        const ctx = canvas.getContext('2d', { alpha: false });
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);

        const textLayerDiv = document.createElement('div');
        textLayerDiv.className = 'pdf-text-layer';
        textLayerDiv.style.setProperty('--scale-factor', String(viewport.scale));
        textLayerDiv.style.setProperty('--total-scale-factor', String(viewport.scale));
        slot.appendChild(textLayerDiv);

        const renderTask = pageObj.render({
            canvas,
            canvasContext: ctx,
            viewport,
            transform: outputScale !== 1 ? [outputScale, 0, 0, outputScale, 0, 0] : null,
            background: 'rgb(255,255,255)'
        });

        const job = {
            cancelled: false,
            renderTask,
            textLayer: null,
            epoch
        };
        if (vs.rendering) vs.rendering.set(pageNum, job);

        let textLayer = null;
        try {
            if (vs.handle.pdfjsLib && typeof vs.handle.pdfjsLib.TextLayer === 'function') {
                textLayer = new vs.handle.pdfjsLib.TextLayer({
                    textContentSource: pageObj.streamTextContent(),
                    container: textLayerDiv,
                    viewport
                });
                job.textLayer = textLayer;
            }
        } catch (_) {
            textLayerDiv.remove();
        }

        try {
            await renderTask.promise;
        } catch (_) {
            // RenderTask cancelled (zoom/switch/close) — ignore.
        }

        if (job.cancelled || vs.renderEpoch !== epoch || vs.closed) return;
        if (vs.rendering) vs.rendering.delete(pageNum);

        if (textLayer) {
            try { await textLayer.render(); } catch (_) {
                try { textLayer.cancel && textLayer.cancel(); } catch (_) {}
            }
        }

        if (job.cancelled || vs.renderEpoch !== epoch || vs.closed) return;
        slot.classList.remove('rendering');
        slot.classList.add('rendered');
        if (vs.mounted) vs.mounted.add(pageNum);
        enforceMountLimit(vs);
    }

    function scheduleRender(vs, pageNum) {
        if (!vs || !vs.handle || vs.closed) return;
        if (pageNum < 1 || pageNum > vs.handle.numPages) return;
        ensureObserver();
        // Defer to next frame so multiple IO callbacks collapse into one render set.
        requestAnimationFrame(() => {
            if (vs.closed || vs.rendering && vs.rendering.has(pageNum)) return;
            renderPage(vs, pageNum);
        });
    }

    // Render whichever slots are currently in (or near) the viewport. Used after
    // a tab switch-back / zoom so pages paint without waiting on an IO event.
    function renderVisiblePages(vs) {
        if (!vs || !vs.slots || !viewportEl) return;
        requestAnimationFrame(() => {
            if (vs.closed || !vs.handle) return;
            const vpRect = viewportEl.getBoundingClientRect();
            if (!vpRect.height) return;
            for (const [pageNum, slot] of vs.slots) {
                const r = slot.getBoundingClientRect();
                if (r.bottom >= vpRect.top - 600 && r.top <= vpRect.bottom + 600) {
                    scheduleRender(vs, pageNum);
                }
            }
            syncActivePage();
        });
    }

    // ---------------- page tracking / toolbar sync ----------------

    function currentPageFromScroll(vs) {
        if (!viewportEl || !vs.slotsEl) return null;
        const vpTop = viewportEl.getBoundingClientRect().top;
        const probeY = vpTop + 70;
        let best = null, bestDist = Infinity;
        for (const [pageNum, slot] of vs.slots) {
            const r = slot.getBoundingClientRect();
            if (r.bottom < vpTop - 2000 || r.top > vpTop + 20000) continue;
            const dist = Math.max(r.top - probeY, 0);
            if (dist < bestDist) {
                bestDist = dist;
                best = pageNum;
            }
        }
        return best;
    }

    let lastActivePage = 0;
    function syncActivePage() {
        const vs = activeView();
        if (!vs) { lastActivePage = 0; return; }
        const page = currentPageFromScroll(vs);
        if (page == null || page === lastActivePage) return;
        lastActivePage = page;
        vs.page = page;
        if (toolbar.pageInput && document.activeElement !== toolbar.pageInput) {
            toolbar.pageInput.value = String(page);
        }
        const activeEl = outlineEl && outlineEl.querySelector('.pdf-outline-item.active');
        if (activeEl && outlineListEl) {
            const r = activeEl.getBoundingClientRect();
            const lr = outlineListEl.getBoundingClientRect();
            if (r.top < lr.top || r.bottom > lr.bottom) {
                activeEl.scrollIntoView({ block: 'nearest' });
            }
        }
    }

    // ---------------- outline drawer ----------------

    function renderOutline(vs) {
        if (!outlineListEl) return;
        outlineListEl.innerHTML = '';
        const items = vs.handle ? vs.handle.outline : [];
        if (!items || !items.length) {
            const empty = document.createElement('div');
            empty.className = 'pdf-outline-empty';
            empty.textContent = 'No bookmarks in this document';
            outlineListEl.appendChild(empty);
            return;
        }
        const frag = document.createDocumentFragment();
        for (const item of items) {
            const row = document.createElement('div');
            row.className = 'pdf-outline-item';
            row.style.paddingLeft = (8 + (item.level || 0) * 14) + 'px';
            row.dataset.page = String(item.page || '');
            row.title = item.title;
            const label = document.createElement('span');
            label.className = 'pdf-outline-title';
            label.textContent = item.title;
            row.appendChild(label);
            if (item.page) {
                const pg = document.createElement('span');
                pg.className = 'pdf-outline-page';
                pg.textContent = String(item.page);
                row.appendChild(pg);
                row.addEventListener('click', () => {
                    goToPage(item.page);
                    if (window.innerWidth <= 768) toggleOutline(false);
                });
            }
            frag.appendChild(row);
        }
        outlineListEl.appendChild(frag);
        highlightActiveOutline();
    }

    function highlightActiveOutline() {
        const vs = activeView();
        if (!outlineListEl) return;
        const page = vs ? vs.page : null;
        for (const row of outlineListEl.querySelectorAll('.pdf-outline-item')) {
            row.classList.toggle('active', Number(row.dataset.page) === page);
        }
    }

    function toggleOutline(force) {
        const vs = activeView();
        if (!vs || !outlineEl) return;
        const show = (typeof force === 'boolean') ? force : !vs.outlineOpen;
        vs.outlineOpen = show;
        outlineEl.style.display = show ? 'flex' : 'none';
        if (toolbar.outlineBtn) toolbar.outlineBtn.classList.toggle('active', show);
        if (show) {
            renderOutline(vs);
            // Width changed under fit-width: recompute after the panel animates in.
            if (vs.fitMode === 'width') {
                setTimeout(() => setFitWidth(true), 60);
            }
        }
    }

    // ---------------- zoom ----------------

    function clampScale(s) {
        return Math.min(MAX_SCALE, Math.max(MIN_SCALE, s));
    }

    function availablePageWidth() {
        if (!viewportEl) return 800;
        const cs = getComputedStyle(viewportEl);
        const pad = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
        return Math.max(120, (viewportEl.clientWidth || 800) - pad - SLOT_PAD * 2);
    }

    function computeFitWidthScale(vs) {
        if (!vs.pageBaseW) return 1.0;
        return clampScale(availablePageWidth() / vs.pageBaseW);
    }

    function setScale(scale, { preserveCenter = true } = {}) {
        const vs = activeView();
        if (!vs || !vs.handle) return;
        const newScale = clampScale(scale);
        if (Math.abs(newScale - vs.scale) < 0.001) return;

        const ratio = (viewportEl && viewportEl.scrollHeight > viewportEl.clientHeight)
            ? viewportEl.scrollTop / (viewportEl.scrollHeight - viewportEl.clientHeight)
            : 0;

        vs.scale = newScale;
        vs.fitMode = 'custom';
        updateZoomLabel();

        // Bump the epoch so in-flight renders bail out, and cancel them.
        vs.renderEpoch = (vs.renderEpoch || 0) + 1;
        for (const pageNum of Array.from(vs.mounted || [])) unmountPage(vs, pageNum);
        for (const pageNum of Array.from(vs.rendering ? vs.rendering.keys() : [])) cancelRender(vs, pageNum);

        // Resize every slot up front (using page-1 base dims) so the total
        // scroll height changes once, proportionally — not as each page
        // re-renders. The proportional scroll then maps 1:1 to the new height.
        if (vs.pageBaseW && vs.slots) {
            const w = Math.max(1, Math.round(vs.pageBaseW * vs.scale));
            const h = Math.max(1, Math.round(vs.pageBaseH * vs.scale));
            for (const slot of vs.slots.values()) {
                slot.style.width = w + 'px';
                slot.style.height = h + 'px';
            }
        }
        if (viewportEl) viewportEl.scrollTop = ratio * (viewportEl.scrollHeight - viewportEl.clientHeight);

        // Re-observe slots (sizes changed) and render what's visible.
        if (io && vs.slots) {
            vs.slots.forEach(slot => { try { io.unobserve(slot); } catch (_) {} });
            intersecting.clear();
            vs.slots.forEach(slot => io.observe(slot));
        }
        requestAnimationFrame(() => {
            if (vs.closed) return;
            const vpRect = viewportEl ? viewportEl.getBoundingClientRect() : null;
            if (!vs.slots || !vpRect) return;
            for (const [pageNum, slot] of vs.slots) {
                const r = slot.getBoundingClientRect();
                if (r.bottom >= vpRect.top - 600 && r.top <= vpRect.bottom + 600) {
                    scheduleRender(vs, pageNum);
                }
            }
        });
    }

    function zoomBy(delta) {
        const vs = activeView();
        if (!vs) return;
        const factor = delta > 0 ? ZOOM_STEP : (1 / ZOOM_STEP);
        setScale(vs.scale * factor);
    }

    function setFitWidth(preserveScroll = true) {
        const vs = activeView();
        if (!vs || !vs.handle) return;
        const target = computeFitWidthScale(vs);
        vs.fitMode = 'width';
        if (Math.abs(target - vs.scale) < 0.001) {
            updateZoomLabel();
            return;
        }
        if (!preserveScroll) viewportEl && (viewportEl.scrollTop = 0);
        setScale(target, { preserveCenter: false });
        vs.fitMode = 'width';
        updateZoomLabel();
    }

    function onViewportResize() {
        const vs = activeView();
        if (!vs || !vs.handle) return;
        if (vs.fitMode === 'width') {
            setFitWidth(true);
        }
    }

    function updateZoomLabel() {
        const vs = activeView();
        if (!toolbar.zoomLabel) return;
        if (vs && vs.fitMode === 'width') {
            toolbar.zoomLabel.textContent = 'Fit';
            toolbar.zoomLabel.title = 'Fit to width — click to switch to 100%';
        } else {
            toolbar.zoomLabel.textContent = Math.round((vs ? vs.scale : 1) * 100) + '%';
            toolbar.zoomLabel.title = 'Zoom level — click to switch to Fit Width';
        }
        if (toolbar.fitWidth) toolbar.fitWidth.classList.toggle('active', !!(vs && vs.fitMode === 'width'));
    }

    function updateToolbarState() {
        const vs = activeView();
        if (!toolbar.pageInput) return;
        if (!vs || !vs.handle) {
            toolbar.pageInput.disabled = true;
            if (toolbar.pageCount) toolbar.pageCount.textContent = '0';
            if (toolbar.pageInput) toolbar.pageInput.value = '';
            return;
        }
        toolbar.pageInput.disabled = false;
        if (toolbar.pageCount) toolbar.pageCount.textContent = String(vs.handle.numPages);
        toolbar.pageInput.max = String(vs.handle.numPages);
    }

    // ---------------- navigation ----------------

    function goToPage(pageNum) {
        const vs = activeView();
        if (!vs || !vs.handle || !viewportEl) return;
        const n = Math.min(vs.handle.numPages, Math.max(1, Math.round(Number(pageNum) || 1)));
        vs.page = n;
        if (toolbar.pageInput && document.activeElement !== toolbar.pageInput) {
            toolbar.pageInput.value = String(n);
        }
        const slot = vs.slots && vs.slots.get(n);
        if (slot && viewportEl) {
            viewportEl.scrollTo({ top: Math.max(0, slot.offsetTop - VERTICAL_PAD - 8), behavior: 'smooth' });
        }
        scheduleRender(vs, n);
        highlightActiveOutline();
    }

    // ---------------- Find (Ctrl+F) ----------------

    async function runFind(query, { goNext = false } = {}) {
        const vs = activeView();
        if (!vs || !vs.handle) return;
        if (!query || !query.trim()) {
            if (findCountEl) findCountEl.textContent = '';
            vs.findMatches = [];
            clearHighlights();
            return;
        }
        const key = vs.fp + '|' + (vs.password || '');
        let matches = vs.findCache && vs.findCache.query === query ? vs.findCache.matches : null;
        if (!matches) {
            if (findCountEl) findCountEl.textContent = 'Searching…';
            const res = await window.pdfHost.pdfText(vs.fp, { pages: 'all', password: vs.password });
            if (vs.closed || (activeView() !== vs) || key !== activeKey()) return;
            if (res && res.error) {
                if (findCountEl) findCountEl.textContent = res.error;
                return;
            }
            matches = [];
            const needle = query.toLowerCase();
            for (const p of res.pages || []) {
                const text = p.text || '';
                const low = text.toLowerCase();
                let idx = low.indexOf(needle);
                while (idx !== -1) {
                    const start = Math.max(0, idx - 28);
                    const end = Math.min(text.length, idx + query.length + 28);
                    matches.push({
                        page: p.page,
                        pos: idx,
                        query,
                        snippet: (start > 0 ? '…' : '') + text.slice(start, end).replace(/\s+/g, ' ').trim() + (end < text.length ? '…' : '')
                    });
                    idx = low.indexOf(needle, idx + 1);
                    if (matches.length > 5000) break;
                }
                if (matches.length > 5000) break;
            }
            vs.findCache = { query, matches, key };
        }
        if (vs.closed || activeView() !== vs) return;
        vs.findMatches = matches;
        const total = matches.length;
        if (!total) {
            if (findCountEl) findCountEl.textContent = 'No matches';
            clearHighlights();
            return;
        }
        vs.findIndex = (goNext && vs.findIndex != null && vs.findIndex < total - 1) ? vs.findIndex + 1
            : (goNext && vs.findIndex == total - 1 ? 0 : 0);
        navigateToFindMatch();
    }

    function activeKey() {
        const vs = activeView();
        return vs ? vs.fp + '|' + (vs.password || '') : '';
    }

    function navigateToFindMatch() {
        const vs = activeView();
        if (!vs || !vs.findMatches || !vs.findMatches.length) return;
        const m = vs.findMatches[vs.findIndex];
        if (findCountEl) {
            findCountEl.textContent = `${vs.findIndex + 1} / ${vs.findMatches.length} matches (p. ${m.page})`;
        }
        clearHighlights();
        goToPage(m.page);
        scheduleRender(vs, m.page);
        // Once the page's text layer mounts, highlight it.
        const attempt = () => {
            if (vs.closed || activeView() !== vs || vs.findIndex === undefined) return;
            const slot = vs.slots && vs.slots.get(m.page);
            if (slot && slot.querySelector('.pdf-text-layer')) {
                highlightFindMatch(vs, m);
                return;
            }
            setTimeout(attempt, 120);
        };
        setTimeout(attempt, 80);
    }

    function highlightFindMatch(vs, m) {
        const slot = vs.slots && vs.slots.get(m.page);
        if (!slot) return;
        const layer = slot.querySelector('.pdf-text-layer');
        if (!layer) return;
        let spans = Array.from(layer.children).filter(el => el.classList && el.classList.contains('pdf__text'));
        if (!spans.length) spans = Array.from(layer.children).filter(el => el.tagName === 'SPAN');
        if (!spans.length) return;
        // Walk span text, finding the occurrence at absolute position m.pos.
        let offset = 0;
        for (const span of spans) {
            const text = span.textContent || '';
            const spanStart = offset;
            const spanEnd = offset + text.length;
            offset = spanEnd;
            if (m.pos >= spanStart && m.pos < spanEnd) {
                const local = m.pos - spanStart;
                const before = text.slice(0, local);
                const mid = text.slice(local, local + (m.query || '').length);
                const after = text.slice(local + (m.query || '').length);
                const hl = document.createElement('span');
                hl.className = 'pdf-find-match pdf-find-active';
                hl.textContent = mid;
                span.textContent = before;
                span.after(hl);
                if (after) {
                    const rest = document.createElement('span');
                    rest.className = 'pdf__text';
                    rest.style.cssText = span.style.cssText;
                    rest.textContent = after;
                    hl.after(rest);
                }
                const r = hl.getBoundingClientRect();
                if (r.height > 0) hl.scrollIntoView({ block: 'center' });
                return;
            }
        }
    }

    function clearHighlights() {
        const vs = activeView();
        if (!vs || !vs.slots) return;
        for (const slot of vs.slots.values()) {
            for (const hl of slot.querySelectorAll('.pdf-find-match')) {
                const parent = hl.parentNode;
                if (!parent) continue;
                parent.textContent = parent.textContent; // collapse text nodes
            }
            // Re-merge: after textContent collapse the highlight span is gone;
            // ensure no stray empty spans remain.
            for (const s of slot.querySelectorAll('.pdf-text-layer .pdf__text')) {
                if (!s.textContent) s.remove();
            }
        }
    }

    function openFind() {
        const vs = activeView();
        if (!vs || !findBarEl) return;
        vs.findOpen = true;
        findBarEl.style.display = 'flex';
        if (toolbar.findBtn) toolbar.findBtn.classList.add('active');
        if (findInputEl) {
            findInputEl.focus();
            findInputEl.select();
        }
    }

    function closeFind() {
        const vs = activeView();
        if (vs) vs.findOpen = false;
        if (findBarEl) findBarEl.style.display = 'none';
        if (toolbar.findBtn) toolbar.findBtn.classList.remove('active');
        clearHighlights();
    }

    function toggleFind() {
        const vs = activeView();
        if (!vs) return;
        if (vs.findOpen) closeFind();
        else openFind();
    }

    // ---------------- password ----------------

    function showPasswordPrompt(wrong) {
        if (!passwordBarEl || !activeView()) return;
        passwordBarEl.style.display = 'flex';
        if (passwordErrorEl) {
            passwordErrorEl.textContent = wrong ? 'Incorrect password — try again.' : 'This PDF is password-protected.';
            passwordErrorEl.style.display = wrong ? 'block' : 'none';
        }
        if (passwordInputEl) {
            passwordInputEl.value = '';
            passwordInputEl.focus();
        }
    }

    async function submitPassword() {
        const vs = activeView();
        if (!vs || !passwordInputEl) return;
        const pw = passwordInputEl.value;
        if (!pw) return;
        const fp = vs.fp;
        vs.password = pw;
        if (passwordBarEl) passwordBarEl.style.display = 'none';
        if (statusEl) { statusEl.classList.add('visible'); setStatus('Decrypting…'); }
        const res = await window.pdfHost.openPdfForViewer(fp, { password: pw });
        if (vs.closed) { if (res.release) res.release(); return; }
        if (res.error) {
            if (res.wrongPassword) {
                vs.password = null;
                showPasswordPrompt(true);
                return;
            }
            showPasswordPrompt(false);
            setStatus(res.error.replace(/^ERROR:\s*/i, ''));
            return;
        }
        adoptHandle(vs, res);
        buildSlots(vs);
        hideStatus();
        updateToolbarState();
        updateZoomLabel();
        setFitWidth(false);
        if (vs.page > 1) goToPage(vs.page);
    }

    function setStatus(text) {
        if (statusTextEl) statusTextEl.textContent = text;
    }
    function showStatus(text) {
        setStatus(text);
        if (statusEl) statusEl.classList.add('visible');
    }
    function hideStatus() {
        if (statusEl) statusEl.classList.remove('visible');
        removeStatusAction();
    }
    function removeStatusAction() {
        if (!statusEl) return;
        statusEl.querySelectorAll('.pdf-status-action').forEach(b => b.remove());
    }
    function addStatusAction(action) {
        if (!statusEl || !action || typeof action.run !== 'function') return;
        removeStatusAction();
        const inner = statusEl.querySelector('.pdf-viewer-status-inner') || statusEl;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'pdf-status-action';
        btn.textContent = action.label || 'Retry';
        btn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            try { action.run(); } catch (err) { console.warn('[pdfViewer] status action failed', err); }
        });
        inner.appendChild(btn);
    }
    // Public: show a (non-blocking) status overlay message, e.g. Office engine progress.
    function showStatusMessage(text, { error = false } = {}) {
        if (!statusEl) return;
        showStatus(String(text || ''));
        statusEl.classList.toggle('error', !!error);
    }

    // ---------------- lifecycle ----------------

    function adoptHandle(vs, res) {
        if (vs.handle) {
            try { vs.handle.release(); } catch (_) {}
        }
        vs.handle = res;
    }

    async function open(filepath, opts = {}) {
        if (!baseEl()) return;
        const fp = (typeof filepath === 'string' ? filepath : '').replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/^(\.\/)+/, '').replace(/^\/+/, '');
        if (!fp) return;

        // Reuse an existing view state (tab switch back).
        let vs = views.get(fp);
        if (vs && !vs.closed) {
            vs.openFp = fp;
            containerEl.style.display = 'flex';
            updateToolbarState();
            updateZoomLabel();
            if (toolbar.outlineBtn) toolbar.outlineBtn.classList.toggle('active', !!vs.outlineOpen);
            if (outlineEl) outlineEl.style.display = vs.outlineOpen ? 'flex' : 'none';
            if (findBarEl) findBarEl.style.display = vs.findOpen ? 'flex' : 'none';
            lastActivePage = vs.page || 0;
            highlightActiveOutline();
            if (opts.page) {
                goToPage(opts.page);
            } else {
                syncActivePage();
                renderVisiblePages(vs);
            }
            return;
        }

        // Fresh open: cancel any previous handle under this fp.
        if (vs) {
            vs.closed = true;
            for (const pageNum of Array.from(vs.mounted || [])) unmountPage(vs, pageNum);
            if (vs.handle) { try { vs.handle.release(); } catch (_) {} vs.handle = null; }
        }
        vs = {
            fp,
            openFp: fp,
            handle: null,
            closed: false,
            page: Number(opts.page) || 1,
            scale: 1,
            fitMode: 'width',
            outlineOpen: false,
            findOpen: false,
            password: null,
            pageBaseW: 0,
            pageBaseH: 0
        };
        views.set(fp, vs);

        containerEl.style.display = 'flex';
        viewportEl.innerHTML = '';
        intersecting.clear();
        removeStatusAction();
        if (statusEl) statusEl.classList.remove('error');
        showStatus(opts.loadingText || ('Opening ' + fp.split('/').pop() + '…'));

        const res = await window.pdfHost.openPdfForViewer(fp, { password: vs.password });
        if (vs.closed) {
            if (res.release) res.release();
            return;
        }
        if (res.needsPassword || res.wrongPassword) {
            showPasswordPrompt(!!res.wrongPassword);
            if (statusEl) statusEl.classList.remove('visible');
            return;
        }
        if (res.error) {
            setStatus(res.error.replace(/^ERROR:\s*/i, ''));
            statusEl.classList.add('error');
            if (opts.errorAction && typeof opts.errorAction.run === 'function') {
                addStatusAction(opts.errorAction);
            }
            return;
        }
        statusEl.classList.remove('error');
        hideStatus();

        adoptHandle(vs, res);
        ensureObserver();

        // Read page 1's base dimensions first so slots can be pre-sized and
        // fit-width is correct from the very first paint.
        try {
            const p1 = await vs.handle.doc.getPage(1);
            if (vs.closed) { try { vs.handle.release(); } catch (_) {} vs.handle = null; return; }
            const vp = p1.getViewport({ scale: 1 });
            vs.pageBaseW = Math.max(1, vp.width);
            vs.pageBaseH = Math.max(1, vp.height);
            try { p1.cleanup(); } catch (_) {}
        } catch (_) {}

        setFitWidth(false);
        buildSlots(vs);
        updateToolbarState();
        updateZoomLabel();

        if (vs.page > 1) {
            goToPage(vs.page);
        } else {
            requestAnimationFrame(syncActivePage);
        }
    }

    function hide() {
        const vs = activeView();
        if (vs) {
            vs.scrollTop = viewportEl ? viewportEl.scrollTop : 0;
            const page = currentPageFromScroll(vs);
            if (page) vs.page = page;
        }
        if (containerEl) containerEl.style.display = 'none';
    }

    function close(filepath) {
        const raw = (typeof filepath === 'string' ? filepath : '');
        const mapped = raw.startsWith('attachment:') ? (fpForTab(raw) || raw) : raw;
        const fp = mapped.replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/^(\.\/)+/, '').replace(/^\/+/, '');
        if (!fp) return;
        const vs = views.get(fp);
        if (!vs) return;
        vs.closed = true;
        // Cancel in-flight renders.
        vs.renderEpoch = (vs.renderEpoch || 0) + 1;
        for (const pageNum of Array.from(vs.rendering ? vs.rendering.keys() : [])) cancelRender(vs, pageNum);
        for (const pageNum of Array.from(vs.mounted || [])) unmountPage(vs, pageNum);
        if (io && vs.slots) {
            vs.slots.forEach(slot => { try { io.unobserve(slot); } catch (_) {} });
        }
        intersecting.clear();
        if (vs.handle) {
            try { vs.handle.release(); } catch (_) {}
            vs.handle = null;
        }
        views.delete(fp);
        if (activeView() === null) {
            // The closed tab was the visible one (shouldn't normally happen since
            // closeTab re-switches first, but guard against it).
            if (containerEl) containerEl.style.display = 'none';
        }
        lastActivePage = 0;
    }

    function pauseAll() {
        // Called on workspace close/switch right before closeAll(): hide the
        // surface so nothing renders against a null root handle.
        if (containerEl) containerEl.style.display = 'none';
        if (findBarEl) findBarEl.style.display = 'none';
        if (passwordBarEl) passwordBarEl.style.display = 'none';
        if (outlineEl) outlineEl.style.display = 'none';
    }

    function closeAll() {
        for (const fp of Array.from(views.keys())) close(fp);
        if (containerEl) containerEl.style.display = 'none';
        if (viewportEl) viewportEl.innerHTML = '';
        intersecting.clear();
        lastActivePage = 0;
    }

    // ---------------- event wiring ----------------

    function bindToolbar() {
        if (toolbar.outlineBtn) {
            toolbar.outlineBtn.addEventListener('click', () => toggleOutline());
        }
        if (toolbar.prevBtn) {
            toolbar.prevBtn.addEventListener('click', () => {
                const vs = activeView();
                if (vs) goToPage(Math.max(1, (vs.page || 1) - 1));
            });
        }
        if (toolbar.nextBtn) {
            toolbar.nextBtn.addEventListener('click', () => {
                const vs = activeView();
                if (vs && vs.handle) goToPage(Math.min(vs.handle.numPages, (vs.page || 1) + 1));
            });
        }
        if (toolbar.pageInput) {
            const go = () => {
                const vs = activeView();
                if (!vs) return;
                const n = parseInt(toolbar.pageInput.value, 10);
                if (Number.isFinite(n)) goToPage(n);
                else toolbar.pageInput.value = String(vs.page || 1);
            };
            toolbar.pageInput.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    go();
                    toolbar.pageInput.blur();
                } else if (e.key === 'Escape') {
                    toolbar.pageInput.value = String((activeView() || {}).page || 1);
                    toolbar.pageInput.blur();
                }
            });
            toolbar.pageInput.addEventListener('blur', go);
        }
        if (toolbar.zoomOut) toolbar.zoomOut.addEventListener('click', () => zoomBy(-1));
        if (toolbar.zoomIn) toolbar.zoomIn.addEventListener('click', () => zoomBy(1));
        if (toolbar.zoomLabel) {
            toolbar.zoomLabel.addEventListener('click', () => {
                const vs = activeView();
                if (!vs) return;
                if (vs.fitMode === 'width') {
                    vs.fitMode = 'custom';
                    setScale(1.0);
                } else {
                    setFitWidth(false);
                }
            });
        }
        if (toolbar.fitWidth) {
            toolbar.fitWidth.addEventListener('click', () => {
                const vs = activeView();
                if (!vs) return;
                if (vs.fitMode === 'width') {
                    vs.fitMode = 'custom';
                    setScale(1.0);
                } else {
                    setFitWidth(false);
                }
            });
        }
        if (toolbar.findBtn) {
            toolbar.findBtn.addEventListener('click', () => toggleFind());
        }

        // Password form
        if (passwordSubmitBtn) {
            passwordSubmitBtn.addEventListener('click', submitPassword);
        }
        if (passwordInputEl) {
            passwordInputEl.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') { e.preventDefault(); submitPassword(); }
                else if (e.key === 'Escape') {
                    if (passwordBarEl) passwordBarEl.style.display = 'none';
                }
            });
        }

        // Find bar
        if (findInputEl) {
            findInputEl.addEventListener('input', () => {
                if (findSearchTimer) clearTimeout(findSearchTimer);
                findSearchTimer = setTimeout(() => runFind(findInputEl.value, { goNext: false }), 180);
            });
            findInputEl.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    if (findSearchTimer) clearTimeout(findSearchTimer);
                    if (e.shiftKey) {
                        const vs = activeView();
                        if (vs && vs.findMatches && vs.findMatches.length) {
                            vs.findIndex = (vs.findIndex - 1 + vs.findMatches.length) % vs.findMatches.length;
                            navigateToFindMatch();
                        }
                    } else {
                        runFind(findInputEl.value, { goNext: true });
                    }
                } else if (e.key === 'Escape') {
                    e.preventDefault();
                    closeFind();
                }
            });
        }
        if (findPrevBtn) {
            findPrevBtn.addEventListener('click', () => {
                const vs = activeView();
                if (vs && vs.findMatches && vs.findMatches.length) {
                    vs.findIndex = (vs.findIndex - 1 + vs.findMatches.length) % vs.findMatches.length;
                    navigateToFindMatch();
                }
            });
        }
        if (findNextBtn) {
            findNextBtn.addEventListener('click', () => {
                const vs = activeView();
                if (vs && vs.findMatches && vs.findMatches.length) {
                    vs.findIndex = (vs.findIndex + 1) % vs.findMatches.length;
                    navigateToFindMatch();
                }
            });
        }
        if (findCloseBtn) {
            findCloseBtn.addEventListener('click', closeFind);
        }
        if (outlineCloseBtn) {
            outlineCloseBtn.addEventListener('click', () => toggleOutline(false));
        }
    }

    function bindViewport() {
        if (!viewportEl) return;
        // Ctrl+Wheel zoom around the cursor.
        viewportEl.addEventListener('wheel', (e) => {
            if (!(e.ctrlKey || e.metaKey)) return;
            if (!isActivePdfVisible()) return;
            e.preventDefault();
            const vs = activeView();
            if (!vs) return;
            const rect = viewportEl.getBoundingClientRect();
            const contentTop = viewportEl.scrollTop + VERTICAL_PAD + (rect.height / 2 - ((viewportEl.scrollHeight - viewportEl.clientHeight) / 2));
            const before = { top: contentTop, left: viewportEl.scrollLeft };
            const factor = e.deltaY < 0 ? 1.08 : (1 / 1.08);
            const newScale = clampScale(vs.scale * factor);
            if (Math.abs(newScale - vs.scale) < 0.0005) return;
            const oldScale = vs.scale;
            vs.fitMode = 'custom';
            vs.scale = newScale;
            updateZoomLabel();
            vs.renderEpoch = (vs.renderEpoch || 0) + 1;
            for (const pageNum of Array.from(vs.mounted || [])) unmountPage(vs, pageNum);
            for (const pageNum of Array.from(vs.rendering ? vs.rendering.keys() : [])) cancelRender(vs, pageNum);
            if (vs.pageBaseW && vs.slots) {
                const w = Math.max(1, Math.round(vs.pageBaseW * vs.scale));
                const h = Math.max(1, Math.round(vs.pageBaseH * vs.scale));
                for (const slot of vs.slots.values()) {
                    slot.style.width = w + 'px';
                    slot.style.height = h + 'px';
                }
            }
            if (io && vs.slots) {
                vs.slots.forEach(slot => { try { io.unobserve(slot); } catch (_) {} });
                intersecting.clear();
                vs.slots.forEach(slot => io.observe(slot));
            }
            const ratioY = (before.top - VERTICAL_PAD) / Math.max(1, oldScale);
            requestAnimationFrame(() => {
                viewportEl.scrollTop = ratioY * newScale - VERTICAL_PAD;
                for (const [pageNum, slot] of vs.slots) {
                    const r = slot.getBoundingClientRect();
                    const vpRect = viewportEl.getBoundingClientRect();
                    if (r.bottom >= vpRect.top - 600 && r.top <= vpRect.bottom + 600) {
                        scheduleRender(vs, pageNum);
                    }
                }
            });
        }, { passive: false });

        viewportEl.addEventListener('scroll', () => {
            if (!isActivePdfVisible()) return;
            const vs = activeView();
            if (!vs) return;
            const page = currentPageFromScroll(vs);
            if (page != null) {
                vs.page = page;
                if (toolbar.pageInput && document.activeElement !== toolbar.pageInput) {
                    toolbar.pageInput.value = String(page);
                }
                highlightActiveOutline();
            }
        }, { passive: true });

        // Double-click a slot to reset that page's zoom to fit-width? Keep it simple:
        // double-click toggles 100% / fit.
        viewportEl.addEventListener('dblclick', (e) => {
            const slot = e.target.closest('.pdf-page-slot');
            if (!slot || !isActivePdfVisible()) return;
            const vs = activeView();
            if (!vs) return;
            if (vs.fitMode === 'width') setScale(1.0);
            else setFitWidth(true);
        });
    }

    // Document-level keyboard: Ctrl+F when the PDF viewer is visible and focus
    // is not in a text input; arrow/page keys when focus is inside the viewer.
    document.addEventListener('keydown', (e) => {
        if ((e.ctrlKey || e.metaKey) && !e.shiftKey && (e.key === 'f' || e.key === 'F')) {
            if (!isActivePdfVisible()) return;
            const ae = document.activeElement;
            if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.isContentEditable)) return;
            if (ae && (ae.closest && ae.closest('#cmd'))) return;
            e.preventDefault();
            e.stopPropagation();
            openFind();
            return;
        }
        if (!isActivePdfVisible()) return;
        const vs = activeView();
        if (!vs || !vs.handle) return;
        const ae = document.activeElement;
        if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.isContentEditable)) return;
        const inViewer = ae && ae.closest && (ae.closest(PDF_VIEWER_ID) || ae === viewportEl);
        if (!inViewer) return;
        if (e.key === 'ArrowLeft') { e.preventDefault(); goToPage(Math.max(1, (vs.page || 1) - 1)); }
        else if (e.key === 'ArrowRight') { e.preventDefault(); goToPage(Math.min(vs.handle.numPages, (vs.page || 1) + 1)); }
        else if (e.key === 'PageUp') { e.preventDefault(); viewportEl && viewportEl.scrollBy({ top: -viewportEl.clientHeight * 0.9, behavior: 'smooth' }); }
        else if (e.key === 'PageDown') { e.preventDefault(); viewportEl && viewportEl.scrollBy({ top: viewportEl.clientHeight * 0.9, behavior: 'smooth' }); }
        else if (e.key === 'Home') { e.preventDefault(); goToPage(1); }
        else if (e.key === 'End') { e.preventDefault(); goToPage(vs.handle.numPages); }
    }, true);

    // ---------------- public API ----------------

    const api = {
        open,
        hide,
        close,
        closeAll,
        pauseAll,
        goToPage,
        zoomBy,
        setScale,
        setFitWidth,
        toggleOutline,
        openFind,
        closeFind,
        isPdfPath,
        showStatusMessage
    };

    window.pdfViewer = api;
})();
