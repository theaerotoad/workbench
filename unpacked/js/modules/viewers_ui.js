// Settings UI for File-Type Viewers: Installed list, Browse (/api/viewers or GitHub), Import .js, and Blank editor.
// Mirrors tools_ui.js + github.js patterns and reuses parseToolsSource + gitBlobSha.
(function () {
    'use strict';

    let activePane = 'installed';
    let browseFiles = null;
    let browseSelected = null;
    let browseSourceInfo = null;
    let localShaCache = new Map();
    let droppedSource = null;
    let droppedFileName = '';

    const $ = (id) => document.getElementById(id);

    function esc(s) {
        return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({
            '&': '&amp;',
            '<': '&lt;',
            '>': '&gt;',
            '"': '&quot;',
            "'": '&#39;'
        }[c]));
    }

    function getBrowseLocation() {
        const input = $('viewer-browse-location');
        if (input && input.value.trim()) return input.value.trim();
        const saved = localStorage.getItem('viewers_browse_location');
        if (saved && saved.trim()) return saved.trim();
        return (typeof window.DEFAULT_VIEWERS_SOURCE !== 'undefined' ? window.DEFAULT_VIEWERS_SOURCE : '/api/viewers');
    }

    function showError(msg) {
        const el = $('viewer-modal-error');
        if (!el) return;
        if (!msg) {
            el.style.display = 'none';
            el.textContent = '';
            return;
        }
        el.textContent = msg;
        el.style.display = 'block';
    }

    function updateFooterButtons() {
        const createBtn = $('viewer-create-btn');
        if (createBtn) createBtn.style.display = activePane === 'blank' ? '' : 'none';
        const installBtn = $('viewer-install-btn');
        if (installBtn) installBtn.style.display = (activePane === 'local' && droppedSource) ? '' : 'none';
        const updateAllBtn = $('viewer-update-all');
        if (updateAllBtn) {
            const n = activePane === 'browse' ? countUpdates() : 0;
            if (n > 0) {
                updateAllBtn.style.display = '';
                updateAllBtn.textContent = n > 1 ? `Update all (${n})` : 'Update all';
            } else {
                updateAllBtn.style.display = 'none';
            }
        }
    }

    function setBrowseStatus(html) {
        const list = $('viewer-browse-list');
        if (list) list.innerHTML = `<div id="newtool-browse-status">${html}</div>`;
    }

    // --- Installed Viewers List ---
    function collapseViewerPanel(wrap) {
        const panel = wrap.querySelector('.ct-tool-settings-panel');
        const toggleBtn = wrap.querySelector('[data-toggle-viewer-settings]');
        if (panel && panel.style.display !== 'none') {
            panel.style.display = 'none';
            wrap.classList.remove('expanded');
            if (toggleBtn) toggleBtn.classList.remove('active');
        }
    }

    function buildViewerSettingRow(viewer, def) {
        // Shared kit setting-row markup; viewers keep their own data
        // attributes (data-vsetting-*) and persistence path.
        const row = document.createElement('div');
        row.className = def.type === 'boolean' ? 's-field s-field--row' : 's-field s-field--stacked';
        const value = window.getViewerSettingValue(viewer.id, def.key);

        let controlHTML;
        if (def.type === 'boolean') {
            controlHTML = `<button type="button" class="s-switch${value ? ' s-switch--on' : ''}" role="switch" aria-checked="${!!value}" data-vsetting-bool="${esc(def.key)}" aria-label="${esc(def.label)}"><span class="s-switch-track"><span class="s-switch-thumb"></span></span></button>`;
        } else if (def.type === 'select') {
            controlHTML = `<select class="s-select" data-vsetting-input="${esc(def.key)}">
                ${(def.options || []).map(o => `<option value="${esc(o)}" ${o === value ? 'selected' : ''}>${esc(o)}</option>`).join('')}
            </select>`;
        } else if (def.type === 'number') {
            const minAttr = def.min !== undefined ? ` min="${def.min}"` : '';
            const maxAttr = def.max !== undefined ? ` max="${def.max}"` : '';
            const stepAttr = def.step !== undefined ? ` step="${esc(String(def.step))}"` : '';
            controlHTML = `<input type="number" class="s-input" data-vsetting-input="${esc(def.key)}" value="${esc(String(value))}"${minAttr}${maxAttr}${stepAttr}>`;
        } else {
            controlHTML = `<input type="text" class="s-input" data-vsetting-input="${esc(def.key)}" value="${esc(String(value ?? ''))}">`;
        }

        row.innerHTML = `
            <div class="s-field-label" title="${esc(def.description || '')}">
                <span>${esc(def.label)}</span>
                ${def.description ? `<span class="s-field-hint">${esc(def.description)}</span>` : ''}
            </div>
            ${controlHTML}
        `;

        const boolSwitch = row.querySelector('[data-vsetting-bool]');
        if (boolSwitch) {
            boolSwitch.addEventListener('click', (e) => {
                e.stopPropagation();
                const isOn = boolSwitch.getAttribute('aria-checked') !== 'true';
                boolSwitch.setAttribute('aria-checked', String(isOn));
                boolSwitch.classList.toggle('s-switch--on', isOn);
                window.setViewerSettingValue(viewer.id, def.key, isOn);
            });
        }
        const input = row.querySelector('[data-vsetting-input]');
        if (input) {
            input.addEventListener('click', (e) => e.stopPropagation());
            input.addEventListener('change', (e) => {
                window.setViewerSettingValue(viewer.id, def.key, e.target.value);
            });
        }
        return row;
    }

    function buildViewerRow(viewer, listContainer) {
        const wrap = document.createElement('div');
        wrap.className = 'ct-item-wrap';

        const row = document.createElement('div');
        row.className = 'ct-item-row';

        const hasSettings = Array.isArray(viewer.settings) && viewer.settings.length > 0;
        const extSummary = (viewer.extensions || []).slice(0, 4).join(' ');
        const modeTag = viewer.mode === 'binary' ? 'binary' : (viewer.mode === 'any' ? 'any' : 'text');
        const caps = Array.isArray(viewer.capabilities) ? viewer.capabilities : [];
        const capBadges = [];
        if (caps.includes('model')) {
            capBadges.push('<span class="ct-item-badge" title="Can invoke configured LLM models">model</span>');
        }
        if (caps.includes('tools')) {
            capBadges.push('<span class="ct-item-badge" title="Can invoke installed workspace tools">tools</span>');
        }
        if (caps.includes('write') || caps.includes('writeRelated')) {
            const writeTip = caps.includes('writeRelated')
                ? 'Can write to this file and related workspace files'
                : 'Can modify this file';
            capBadges.push(`<span class="ct-item-badge" title="${esc(writeTip)}">write</span>`);
        }
        const badgesHtml = viewer.error
            ? `<span class="ct-item-badge broken" title="${esc(viewer.error)}">broken</span>`
            : `${extSummary ? `<span class="ct-item-badge viewer-ext-badge">${esc(extSummary)}</span>` : ''}<span class="ct-item-badge builtin">${esc(modeTag)}</span>${capBadges.join('')}`;

        const titleAttr = viewer.error
            ? viewer.error
            : `${viewer.description || viewer.name}\nID: ${viewer.id}\nMode: ${viewer.mode} · Default: ${viewer.defaultView}\nCapabilities: ${(viewer.capabilities || []).join(', ')}`;

        const nameClass = `ct-item-name${!viewer.enabled && !viewer.error ? ' faint' : ''}`;

        row.innerHTML = `
            <button type="button" class="ct-icon-btn lock-btn ${viewer.locked ? 'locked' : ''}" data-lock-viewer="${esc(viewer.id)}" title="${viewer.locked ? 'Locked - the model cannot modify this viewer file. Click to unlock.' : 'Unlocked - click to lock this viewer file.'}">
                <span class="icon" style="font-size:15px;">${viewer.locked ? 'lock' : 'lock_open'}</span>
            </button>
            <span class="icon" style="font-size:15px; color:${esc(viewer.color || 'var(--primary)')}; flex-shrink:0;">${esc(viewer.icon || 'preview')}</span>
            <span class="${nameClass}" title="${esc(titleAttr)}" data-viewer-name="${esc(viewer.id)}"${hasSettings ? ' style="cursor:pointer;"' : ''}>${esc(viewer.name)}${badgesHtml}</span>
            <div class="ct-item-actions">
                ${hasSettings
                    ? `<button type="button" class="ct-icon-btn settings-toggle" data-toggle-viewer-settings="${esc(viewer.id)}" title="Viewer settings"><span class="icon" style="font-size:15px;">build</span></button>`
                    : ''
                }
                <button type="button" class="ct-icon-btn" data-edit-viewer="${esc(viewer.id)}" title="Edit viewer source in Monaco"><span class="icon" style="font-size:15px;">code</span></button>
                <button type="button" class="ct-icon-btn danger" data-delete-viewer="${esc(viewer.id)}" title="Uninstall viewer"><span class="icon" style="font-size:15px;">delete</span></button>
                <button type="button" class="s-switch${viewer.enabled ? ' s-switch--on' : ''}" role="switch" aria-checked="${!!viewer.enabled}" data-enable-viewer="${esc(viewer.id)}" aria-label="Enable viewer"><span class="s-switch-track"><span class="s-switch-thumb"></span></span></button>
            </div>
        `;

        row.querySelector('[data-lock-viewer]').addEventListener('click', (e) => {
            e.stopPropagation();
            window.setViewerLocked(viewer.id, !viewer.locked);
            renderViewersList();
        });

        row.querySelector('[data-edit-viewer]').addEventListener('click', async (e) => {
            e.stopPropagation();
            const fp = window.viewerFilePath(viewer.fileName || viewer.id);
            if (typeof window.closeSettingsModal === 'function') window.closeSettingsModal();
            if (typeof window.openFileTab === 'function') await window.openFileTab(fp);
        });

        row.querySelector('[data-delete-viewer]').addEventListener('click', async (e) => {
            e.stopPropagation();
            if (viewer.locked) {
                window.showToast?.(`"${viewer.name}" is locked. Unlock it first to delete.`, 'error');
                return;
            }
            await window.deleteViewerFile(viewer.id);
            if (typeof window.renderExplorerTree === 'function') window.renderExplorerTree();
            renderViewersList();
            if (browseFiles) {
                await refreshLocalHashes();
                renderBrowseList();
            }
        });

        const enableSwitch = row.querySelector('[data-enable-viewer]');
        enableSwitch.addEventListener('click', (e) => {
            e.stopPropagation();
            const isOn = enableSwitch.getAttribute('aria-checked') !== 'true';
            enableSwitch.setAttribute('aria-checked', String(isOn));
            enableSwitch.classList.toggle('s-switch--on', isOn);
            window.setViewerEnabled(viewer.id, isOn);
            const nameEl = row.querySelector('[data-viewer-name]');
            if (nameEl && !viewer.error) nameEl.classList.toggle('faint', !isOn);
        });

        wrap.appendChild(row);

        if (hasSettings) {
            const panel = document.createElement('div');
            panel.className = 'ct-tool-settings-panel';
            panel.style.display = 'none';
            viewer.settings.forEach(def => panel.appendChild(buildViewerSettingRow(viewer, def)));
            wrap.appendChild(panel);

            const togglePanel = (e) => {
                e.stopPropagation();
                const open = panel.style.display !== 'none';
                if (open) {
                    collapseViewerPanel(wrap);
                } else {
                    listContainer.querySelectorAll('.ct-item-wrap').forEach(w => {
                        if (w !== wrap) collapseViewerPanel(w);
                    });
                    panel.style.display = 'flex';
                    wrap.classList.add('expanded');
                    const tbtn = row.querySelector('[data-toggle-viewer-settings]');
                    if (tbtn) tbtn.classList.add('active');
                }
            };
            row.querySelector('[data-toggle-viewer-settings]').addEventListener('click', togglePanel);
            row.querySelector('[data-viewer-name]').addEventListener('click', togglePanel);
        }

        return wrap;
    }

    function renderViewersList() {
        const container = $('viewers-installed-list');
        if (!container) return;
        container.innerHTML = '';

        const viewers = typeof window.getAllViewers === 'function'
            ? window.getAllViewers().sort((a, b) => a.name.localeCompare(b.name))
            : [];

        const panel = document.createElement('div');
        panel.className = 'tool-section-panel';

        const labelRow = document.createElement('div');
        labelRow.className = 'tool-section-label-row';

        const label = document.createElement('div');
        label.className = 'tool-section-label';
        label.innerHTML = `Workspace Viewers <span class="count">${viewers.length}</span>`;
        labelRow.appendChild(label);

        const addBtn = document.createElement('button');
        addBtn.type = 'button';
        addBtn.className = 'ct-icon-btn';
        addBtn.title = 'Browse / Install Viewers';
        addBtn.innerHTML = '<span class="icon" style="font-size:15px;">add</span>';
        addBtn.addEventListener('click', () => setViewerSettingsPane('browse'));
        labelRow.appendChild(addBtn);

        panel.appendChild(labelRow);

        if (viewers.length === 0) {
            const note = document.createElement('div');
            note.className = 'ct-empty-note';
            note.style.marginLeft = '8px';
            note.style.marginBottom = '6px';
            note.textContent = 'No filetype viewers installed for this workspace. Click "+" or switch to Browse Viewers to install add-ons (like CSV Table).';
            panel.appendChild(note);
        } else {
            viewers.forEach(v => panel.appendChild(buildViewerRow(v, container)));
        }

        container.appendChild(panel);
    }

    // --- Browse / Server / GitHub ---
    function findInstalledForEntry(entry) {
        const stateMap = window.loadGithubViewerState ? window.loadGithubViewerState() : {};
        const all = window.getAllViewers ? window.getAllViewers() : [];
        for (const [key, rec] of Object.entries(stateMap)) {
            if (rec && rec.file === entry.name) {
                const v = all.find(x => (x.fileName || x.id) === key);
                if (v) return v;
            }
        }
        if (entry._source && window.deriveViewerIdFromFile) {
            const id = window.deriveViewerIdFromFile(entry.name, entry._source);
            if (window.getViewerById?.(id)) return window.getViewerById(id);
        }
        const fileKey = entry.name.replace(/\.js$/i, '');
        return all.find(x => (x.fileName || x.id) === fileKey) || null;
    }

    async function refreshLocalHashes() {
        if (!browseFiles || typeof window.gitBlobSha !== 'function') return;
        const next = new Map();
        for (const entry of browseFiles) {
            const viewer = findInstalledForEntry(entry);
            if (!viewer) continue;
            const local = window.registry?.files?.[window.viewerFilePath(viewer.fileName || viewer.id)];
            if (typeof local !== 'string' || next.has(local)) continue;
            next.set(local, localShaCache.get(local) || await window.gitBlobSha(local));
        }
        localShaCache = next;
    }

    function getEntryStatus(entry) {
        const viewer = findInstalledForEntry(entry);
        if (!viewer) return 'none';
        const local = window.registry?.files?.[window.viewerFilePath(viewer.fileName || viewer.id)];
        const localSha = typeof local === 'string' ? localShaCache.get(local) : null;
        return (localSha && entry.sha && localSha === entry.sha) ? 'current' : 'update';
    }

    function countUpdates() {
        if (!browseFiles) return 0;
        return browseFiles.filter(e => getEntryStatus(e) === 'update').length;
    }

    async function loadGithubViewersList() {
        browseSelected = null;
        const refreshBtn = $('viewer-browse-refresh');
        if (refreshBtn) refreshBtn.classList.add('spinning');

        const loc = getBrowseLocation();
        const sourceInfo = typeof window.parseToolsSource === 'function'
            ? window.parseToolsSource(loc)
            : { type: 'server', label: loc, url: loc };
        browseSourceInfo = sourceInfo;
        const safeLabel = esc(sourceInfo.label);

        try {
            if (sourceInfo.type === 'github') {
                setBrowseStatus(`<span class="icon">hourglass_top</span><span>Loading viewers from GitHub (${safeLabel})…</span>`);
                const resp = await fetch(sourceInfo.apiUrl, { headers: { 'Accept': 'application/vnd.github+json' } });
                if (!resp.ok) {
                    if (resp.status === 404) {
                        browseFiles = [];
                        setBrowseStatus(`<span class="icon">folder_off</span><span>No viewers found at ${safeLabel}.</span>`);
                        return;
                    }
                    if (resp.status === 403) {
                        browseFiles = null;
                        setBrowseStatus('<span class="icon">warning</span><span>GitHub rate limit hit. Try again in a bit.</span>');
                        return;
                    }
                    throw new Error(`GitHub API responded ${resp.status}`);
                }
                const data = await resp.json();
                browseFiles = (Array.isArray(data) ? data : [])
                    .filter(entry => entry.type === 'file' && /\.js$/i.test(entry.name))
                    .sort((a, b) => a.name.localeCompare(b.name));
            } else {
                setBrowseStatus(`<span class="icon">hourglass_top</span><span>Loading viewers from server (${safeLabel})…</span>`);
                const resp = await fetch(sourceInfo.url);
                if (!resp.ok) {
                    if (resp.status === 404) {
                        browseFiles = [];
                        setBrowseStatus(`<span class="icon">folder_off</span><span>Endpoint <code>${safeLabel}</code> not found (ensure server.py is running).</span>`);
                        return;
                    }
                    throw new Error(`Server responded ${resp.status}`);
                }
                const data = await resp.json();
                if (!Array.isArray(data)) throw new Error('Expected array of viewers from server');
                const endpointBase = new URL(sourceInfo.url, window.location.href);
                for (const entry of data) {
                    if (entry.download_url) entry.download_url = new URL(entry.download_url, endpointBase).href;
                }
                browseFiles = data
                    .filter(entry => (entry.type === 'file' || !entry.type) && /\.js$/i.test(entry.name))
                    .sort((a, b) => a.name.localeCompare(b.name));
            }
            await refreshLocalHashes();
            renderBrowseList();
        } catch (e) {
            browseFiles = null;
            setBrowseStatus(`<span class="icon">error</span><span>Could not load viewers: ${esc((e && e.message) ? e.message : 'network error')}</span>`);
        } finally {
            if (refreshBtn) refreshBtn.classList.remove('spinning');
            updateFooterButtons();
        }
    }

    function renderBrowseList() {
        const listEl = $('viewer-browse-list');
        if (!listEl || !browseFiles) return;
        const searchEl = $('viewer-browse-search');
        const filter = (searchEl ? searchEl.value : '').trim().toLowerCase();
        const files = filter ? browseFiles.filter(f => f.name.toLowerCase().includes(filter)) : browseFiles;

        if (!files.length) {
            const label = esc(browseSourceInfo ? browseSourceInfo.label : 'source');
            setBrowseStatus(filter
                ? '<span class="icon">search_off</span><span>No viewers match that filter.</span>'
                : `<span class="icon">folder_off</span><span>No .js viewers found in <code>${label}</code>.</span>`);
            updateFooterButtons();
            return;
        }

        listEl.innerHTML = '';
        files.forEach(entry => {
            const item = document.createElement('div');
            item.className = 'newtool-browse-item';
            const status = getEntryStatus(entry);
            if (browseSelected && browseSelected.name === entry.name) item.classList.add('selected');
            if (status === 'current') item.classList.add('installed');

            item.innerHTML = `
                <div class="newtool-browse-item-row">
                    <span class="icon icon-chevron">expand_more</span>
                    <span class="newtool-browse-row-name">${esc(entry.name)}</span>
                    ${status === 'current'
                        ? '<button type="button" class="newtool-browse-row-install" disabled>Installed</button>'
                        : status === 'update'
                            ? '<button type="button" class="newtool-browse-row-install update" title="The source version differs from the installed one">Update</button>'
                            : '<button type="button" class="newtool-browse-row-install">Install</button>'}
                </div>
                <div class="newtool-browse-item-desc dim-placeholder"></div>
            `;
            entry._item = item;
            item.addEventListener('click', (e) => {
                if (e.target.closest('.newtool-browse-row-install')) return;
                if (item.classList.contains('expanded')) {
                    item.classList.remove('expanded');
                    return;
                }
                selectBrowseEntry(entry);
            });
            const installBtn = item.querySelector('.newtool-browse-row-install');
            if (installBtn && !installBtn.disabled) {
                installBtn.addEventListener('click', async (e) => {
                    e.stopPropagation();
                    await installBrowseEntry(entry);
                });
            }
            listEl.appendChild(item);
        });
        updateFooterButtons();
    }

    async function selectBrowseEntry(entry) {
        browseSelected = entry;
        renderBrowseList();
        showError('');
        const item = entry._item;
        if (!item) return;
        item.classList.add('expanded');
        const descEl = item.querySelector('.newtool-browse-item-desc');
        descEl.className = 'newtool-browse-item-desc dim-placeholder';
        descEl.textContent = 'Loading…';
        try {
            const resp = await fetch(entry.download_url);
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
            const text = await resp.text();
            entry._source = text;
            const meta = window.parseViewerMeta?.(text);
            const parts = [];
            if (meta && meta.description) parts.push(meta.description);
            if (meta && Array.isArray(meta.extensions) && meta.extensions.length) {
                parts.push(`Extensions: ${meta.extensions.join(', ')}`);
            }
            if (meta && Array.isArray(meta.capabilities)) {
                const notable = meta.capabilities.filter(c => c !== 'read');
                if (notable.length) parts.push(`Capabilities: ${notable.join(', ')}`);
            }
            descEl.className = 'newtool-browse-item-desc' + (parts.length ? '' : ' dim-placeholder');
            descEl.textContent = parts.join(' · ') || (meta ? 'No description provided.' : 'No VIEWER_META found in this file.');
        } catch (e) {
            descEl.className = 'newtool-browse-item-desc dim-placeholder';
            descEl.textContent = `Could not load file: ${(e && e.message) ? e.message : 'network error'}`;
        }
    }

    async function installBrowseEntry(entry) {
        let source;
        try {
            const resp = await fetch(entry.download_url, { cache: 'no-store' });
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
            const bytes = await resp.arrayBuffer();
            source = new TextDecoder('utf-8').decode(bytes);
            if (typeof window.gitBlobSha === 'function') {
                const remoteSha = await window.gitBlobSha(bytes);
                if (remoteSha) entry.sha = remoteSha;
            }
        } catch (e) {
            showError(`Could not download viewer: ${(e && e.message) ? e.message : 'network error'}`);
            return false;
        }
        entry._source = source;

        const existing = findInstalledForEntry(entry);
        if (existing) {
            const key = existing.fileName || existing.id;
            const fp = window.viewerFilePath(key);
            window.registry.files[fp] = source;
            window.registry.meta[fp] = { kind: 'file', size: source.length, isBinary: false, virtual: true };
            window.persistViewerFile(key, source);
            window.unmarkViewerDeleted(key);
            window.rememberGithubViewer(key, entry.name);
            window.rebuildViewerRegistryFromFiles();
            window.viewerHost?.closeByViewerId?.(existing.id);
            if (typeof window.refreshAgentFileTab === 'function') window.refreshAgentFileTab(fp, source);
            window.renderExplorerTree?.();
            renderViewersList();
            await refreshLocalHashes();
            renderBrowseList();
            window.showToast?.(`Updated viewer "${existing.name}"`, 'success');
            return true;
        }

        const id = window.deriveViewerIdFromFile(entry.name, source);
        const result = window.createViewerFile(id, source);
        if (!result.ok) {
            showError(result.error);
            return false;
        }
        window.rememberGithubViewer(id, entry.name);
        window.renderExplorerTree?.();
        renderViewersList();
        await refreshLocalHashes();
        renderBrowseList();
        window.showToast?.(`Installed viewer "${id}"`, 'success');
        return true;
    }

    // --- Import local file ---
    function clearDroppedFile() {
        droppedSource = null;
        droppedFileName = '';
        const input = $('viewer-file-input');
        if (input) input.value = '';
        const picked = $('viewer-file-picked');
        if (picked) picked.style.display = 'none';
        const nameEl = $('viewer-file-picked-name');
        if (nameEl) nameEl.textContent = '';
        const descEl = $('viewer-file-picked-desc');
        if (descEl) descEl.textContent = '';
        showError('');
        updateFooterButtons();
    }

    async function handleDroppedFile(file) {
        showError('');
        if (!file) return;
        if (!/\.js$/i.test(file.name)) {
            showError('Please drop a .js viewer plugin file.');
            return;
        }
        let text;
        try {
            text = await file.text();
        } catch (_) {
            showError('Could not read that file.');
            return;
        }
        droppedSource = text;
        droppedFileName = file.name;
        const picked = $('viewer-file-picked');
        const nameEl = $('viewer-file-picked-name');
        const descEl = $('viewer-file-picked-desc');
        if (nameEl) nameEl.textContent = file.name;
        if (picked) picked.style.display = 'block';
        if (descEl) {
            const meta = window.parseViewerMeta?.(text);
            const desc = meta && (meta.description || '').trim();
            descEl.className = 'newtool-file-picked-desc' + (desc ? '' : ' dim-placeholder');
            descEl.textContent = desc || (meta ? 'No description provided.' : 'No VIEWER_META found in this file.');
        }
        updateFooterButtons();
    }

    function setViewerSettingsPane(pane) {
        activePane = ['installed', 'browse', 'local', 'blank'].includes(pane) ? pane : 'installed';
        const paneRoot = $('settings-pane-viewers');
        if (!paneRoot) return;

        paneRoot.querySelectorAll('.viewer-source-tab').forEach(tab => {
            const active = tab.dataset.pane === activePane;
            tab.classList.toggle('active', active);
            tab.classList.toggle('s-subtab--active', active);
        });
        paneRoot.querySelectorAll('.viewer-subpane').forEach(p => {
            p.classList.toggle('active', p.dataset.pane === activePane);
        });
        showError('');
        updateFooterButtons();

        if (activePane === 'installed') {
            renderViewersList();
        } else if (activePane === 'browse') {
            const locInput = $('viewer-browse-location');
            if (locInput && !locInput.value) locInput.value = getBrowseLocation();
            if (!browseFiles) loadGithubViewersList();
            else {
                refreshLocalHashes().then(() => renderBrowseList());
            }
        } else if (activePane === 'blank') {
            const editor = $('viewer-source-editor');
            if (editor && !editor.value.trim() && window.newViewerDefaultSource) {
                editor.value = window.newViewerDefaultSource;
            }
            if (editor) setTimeout(() => { editor.focus(); editor.setSelectionRange(0, 0); editor.scrollTop = 0; }, 0);
        }
    }

    function bindEvents() {
        const locInput = $('viewer-browse-location');
        const locReset = $('viewer-browse-location-reset');
        const refreshBtn = $('viewer-browse-refresh');
        const searchInput = $('viewer-browse-search');
        const updateAllBtn = $('viewer-update-all');
        const dropzone = $('viewer-dropzone');
        const fileInput = $('viewer-file-input');
        const clearFileBtn = $('viewer-file-clear');
        const installBtn = $('viewer-install-btn');
        const createBtn = $('viewer-create-btn');

        if (locInput) {
            locInput.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    const val = locInput.value.trim() || window.DEFAULT_VIEWERS_SOURCE || '/api/viewers';
                    window.lsSafeSet('viewers_browse_location', val);
                    loadGithubViewersList();
                }
            });
            locInput.addEventListener('change', () => {
                const val = locInput.value.trim() || window.DEFAULT_VIEWERS_SOURCE || '/api/viewers';
                window.lsSafeSet('viewers_browse_location', val);
            });
        }
        if (locReset) {
            locReset.addEventListener('click', () => {
                const def = window.DEFAULT_VIEWERS_SOURCE || '/api/viewers';
                if (locInput) locInput.value = def;
                window.lsSafeSet('viewers_browse_location', def);
                loadGithubViewersList();
            });
        }
        if (refreshBtn) refreshBtn.addEventListener('click', () => loadGithubViewersList());
        if (searchInput) searchInput.addEventListener('input', () => renderBrowseList());

        if (updateAllBtn) {
            updateAllBtn.addEventListener('click', async () => {
                const updates = browseFiles ? browseFiles.filter(e => getEntryStatus(e) === 'update') : [];
                if (!updates.length) return;
                updateAllBtn.disabled = true;
                try {
                    for (const entry of updates) await installBrowseEntry(entry);
                } finally {
                    updateAllBtn.disabled = false;
                }
            });
        }

        if (dropzone && fileInput) {
            dropzone.addEventListener('click', () => fileInput.click());
            dropzone.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); }
            });
            dropzone.addEventListener('dragover', (e) => { e.preventDefault(); dropzone.classList.add('dragover'); });
            dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
            dropzone.addEventListener('drop', (e) => {
                e.preventDefault();
                dropzone.classList.remove('dragover');
                const file = e.dataTransfer?.files?.[0];
                if (file) handleDroppedFile(file);
            });
            fileInput.addEventListener('change', () => {
                const file = fileInput.files?.[0];
                if (file) handleDroppedFile(file);
            });
        }
        if (clearFileBtn) clearFileBtn.addEventListener('click', clearDroppedFile);

        if (installBtn) {
            installBtn.addEventListener('click', () => {
                if (!droppedSource) return;
                const id = window.deriveViewerIdFromFile(droppedFileName || 'custom_viewer.js', droppedSource);
                const res = window.createViewerFile(id, droppedSource);
                if (!res.ok) {
                    showError(res.error);
                    return;
                }
                clearDroppedFile();
                window.renderExplorerTree?.();
                renderViewersList();
                window.showToast?.(`Installed viewer "${id}"`, 'success');
                setViewerSettingsPane('installed');
            });
        }

        if (createBtn) {
            createBtn.addEventListener('click', () => {
                const editor = $('viewer-source-editor');
                const source = editor ? editor.value : '';
                const meta = window.parseViewerMeta?.(source);
                if (!meta || !meta.id) {
                    showError('Could not find a valid static VIEWER_META object with an "id" property.');
                    return;
                }
                const res = window.createViewerFile(meta.id, source);
                if (!res.ok) {
                    showError(res.error);
                    return;
                }
                if (editor) editor.value = window.newViewerDefaultSource || '';
                window.renderExplorerTree?.();
                renderViewersList();
                window.showToast?.(`Created viewer "${meta.id}"`, 'success');
                setViewerSettingsPane('installed');
            });
        }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', bindEvents);
    } else {
        bindEvents();
    }

    window.renderViewersList = renderViewersList;
    window.setViewerSettingsPane = setViewerSettingsPane;
    window.getActiveViewerSettingsPane = () => activePane;
    window.loadGithubViewersList = loadGithubViewersList;
    window.renderGithubViewersList = renderBrowseList;
    window.openViewersSettings = (subTab = 'installed') => {
        if (typeof window.openSettingsModal === 'function') {
            window.openSettingsModal('viewers', { subTab });
        }
    };
})();
