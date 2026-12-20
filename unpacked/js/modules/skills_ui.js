// Settings UI for Agent Skills: browse the server skills directory (--skills-dir),
// import / update skills into the workspace (.agent/skills/), and remove installed ones.
// Mirrors viewers_ui.js patterns; import state (skill name -> SHA-256 of SKILL.md)
// is kept in localStorage per workspace, mirroring tool_settings_state_${wsKey}.
(function () {
    'use strict';

    let activePane = 'remote';
    let _remoteSkills = null;          // null = not loaded yet; [] = loaded, none found
    let _catalogError = '';
    let _importState = null;           // null = not loaded; else { skillName: sha256hex }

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

    // --- Import state persistence (per workspace) ---
    function getWsKey() {
        return typeof window.getWorkspaceToolsKey === 'function' ? window.getWorkspaceToolsKey() : null;
    }

    function loadImportState() {
        if (_importState) return _importState;
        const wsKey = getWsKey();
        const lsKey = wsKey ? `skills_import_state_${wsKey}` : 'skills_import_state';
        let stored = null;
        try { stored = JSON.parse(localStorage.getItem(lsKey) || 'null'); } catch (_) { stored = null; }
        if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
            if (wsKey) {
                try { stored = JSON.parse(localStorage.getItem('skills_import_state') || 'null'); } catch (_) { stored = null; }
            }
        }
        _importState = (stored && typeof stored === 'object' && !Array.isArray(stored)) ? stored : {};
        return _importState;
    }

    function saveImportState() {
        const wsKey = getWsKey();
        const lsKey = wsKey ? `skills_import_state_${wsKey}` : 'skills_import_state';
        try { window.lsSafeSet(lsKey, JSON.stringify(_importState || {})); } catch (_) {}
    }

    // --- Hashing ---
    async function sha256Hex(text) {
        const bytes = new TextEncoder().encode(String(text ?? ''));
        const digest = await crypto.subtle.digest('SHA-256', bytes);
        return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
    }

    // --- Skills status helpers ---
    function installedSkill(name) {
        return typeof window.getSkillByName === 'function' ? window.getSkillByName(name) : null;
    }

    function localSkillMdContent(skill) {
        if (!skill) return null;
        const cached = window.registry?.files?.[skill.path];
        return typeof cached === 'string' ? cached : null;
    }

    // status: 'new' | 'imported' | 'update'
    async function getRemoteStatus(entry) {
        const skill = installedSkill(entry.name);
        if (!skill) return 'new';
        const state = loadImportState();
        const recorded = state[entry.name];
        if (!recorded) return 'update';   // installed but no recorded hash (e.g. fresh browser): offer plain overwrite
        // Source changed on the server since import?
        if (entry._remoteHash && entry._remoteHash !== recorded) return 'update';
        // Local copy changed since import?
        let local = localSkillMdContent(skill);
        if (local === null) {
            try { local = await window.readFileContent(skill.path); } catch (_) { local = ''; }
        }
        const localHash = await sha256Hex(local || '');
        return localHash === recorded ? 'imported' : 'update';
    }

    // --- Catalog loading ---
    async function loadSkillsCatalog() {
        const listEl = $('skills-remote-list');
        _catalogError = '';
        const refreshBtn = $('skills-refresh');
        if (refreshBtn) refreshBtn.classList.add('spinning');
        if (listEl && _remoteSkills === null) {
            listEl.innerHTML = '<div class="ct-empty-note">Loading skills catalog…</div>';
        }
        try {
            const resp = await fetch('/api/skills', { cache: 'no-store' });
            if (!resp.ok) throw new Error(`Server responded ${resp.status}`);
            const data = await resp.json();
            if (!data || data.enabled === false) {
                _remoteSkills = [];
                _catalogDisabled = true;
            } else {
                _catalogDisabled = false;
                _remoteSkills = (Array.isArray(data.skills) ? data.skills : []).sort(
                    (a, b) => String(a.name).localeCompare(String(b.name))
                );
            }
            // Pre-fetch remote SKILL.md hashes so badges can show "Update available".
            for (const entry of _remoteSkills) {
                try {
                    const text = await fetchSkillFile(entry.dir, 'SKILL.md');
                    entry._remoteHash = text !== null ? await sha256Hex(text) : '';
                } catch (_) {
                    entry._remoteHash = null;
                }
            }
        } catch (e) {
            _remoteSkills = null;
            _catalogError = (e && e.message) ? e.message : 'network error';
        } finally {
            if (refreshBtn) refreshBtn.classList.remove('spinning');
            renderSkillsList();
        }
    }

    let _catalogDisabled = false;

    async function fetchSkillFile(dir, relPath) {
        const url = `/api/skills/file?dir=${encodeURIComponent(dir)}&path=${encodeURIComponent(relPath)}`;
        let resp;
        try {
            resp = await fetch(url, { cache: 'no-store' });
        } catch (e) {
            throw new Error(`Could not reach skills server: ${(e && e.message) || 'network error'}`);
        }
        if (!resp.ok) throw new Error(`HTTP ${resp.status} for ${dir}/${relPath}`);
        const bytes = await resp.arrayBuffer();
        // Reject non-UTF-8 / binary payloads: replacement chars indicate failed decode.
        const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
        if (text.includes('\uFFFD')) return null;
        return text;
    }

    // --- Rendering ---
    function buildBadge(status) {
        if (status === 'imported') return '<span class="ct-item-badge builtin" title="Installed and up to date">Imported</span>';
        if (status === 'update') return '<span class="ct-item-badge" title="The source version differs from the installed one">Update available</span>';
        return '<span class="ct-item-badge" title="Not yet imported into this workspace">New</span>';
    }

    function buildRemoteRow(entry, status) {
        const wrap = document.createElement('div');
        wrap.className = 'ct-item-wrap';
        const row = document.createElement('div');
        row.className = 'ct-item-row';

        const fileCount = Array.isArray(entry.files) ? entry.files.length : 0;
        const filesTip = (Array.isArray(entry.files) ? entry.files : []).map(f => f.path).join('\n');
        const actionBtn = status === 'imported'
            ? '<button type="button" class="newtool-browse-row-install" disabled>Installed</button>'
            : status === 'update'
                ? `<button type="button" class="newtool-browse-row-install update" data-update-skill="${esc(entry.dir)}" title="Overwrite the installed skill with the source version">Update</button>`
                : `<button type="button" class="newtool-browse-row-install" data-import-skill="${esc(entry.dir)}" title="Copy this skill into .agent/skills/">Import</button>`;

        row.innerHTML = `
            <span class="icon" style="font-size:15px; color:var(--primary); flex-shrink:0;">extension</span>
            <span class="ct-item-name" title="${esc(entry.description)}\nDir: ${esc(entry.dir)}\nFiles:\n${esc(filesTip)}">${esc(entry.name)}${buildBadge(status)}${fileCount > 1 ? `<span class="ct-item-badge" title="${esc(filesTip)}">${fileCount} files</span>` : ''}</span>
            <div class="ct-item-actions">${actionBtn}</div>
        `;

        const importBtn = row.querySelector('[data-import-skill]');
        const updateBtn = row.querySelector('[data-update-skill]');
        const act = (btn) => async () => {
            btn.disabled = true;
            try {
                await applySkillFiles(entry);
            } catch (e) {
                window.showToast?.(`Skill import failed: ${(e && e.message) || 'unknown error'}`, 'error');
            } finally {
                btn.disabled = false;
            }
        };
        if (importBtn) importBtn.addEventListener('click', act(importBtn));
        if (updateBtn) updateBtn.addEventListener('click', act(updateBtn));

        wrap.appendChild(row);
        return wrap;
    }

    function buildInstalledRow(skill) {
        const wrap = document.createElement('div');
        wrap.className = 'ct-item-wrap';
        const row = document.createElement('div');
        row.className = 'ct-item-row';
        row.innerHTML = `
            <span class="icon" style="font-size:15px; color:var(--primary); flex-shrink:0;">extension</span>
            <span class="ct-item-name" title="${esc(skill.description)}\nPath: ${esc(skill.path)}">${esc(skill.name)}</span>
            <div class="ct-item-actions">
                <button type="button" class="ct-icon-btn danger" data-remove-skill="${esc(skill.name)}" title="Remove this skill from the workspace"><span class="icon" style="font-size:15px;">delete</span></button>
            </div>
        `;
        const removeBtn = row.querySelector('[data-remove-skill]');
        removeBtn.addEventListener('click', async () => {
            removeBtn.disabled = true;
            try {
                await removeSkill(skill);
            } finally {
                removeBtn.disabled = false;
            }
        });
        wrap.appendChild(row);
        return wrap;
    }

    function renderEmptyNote(container, text) {
        const note = document.createElement('div');
        note.className = 'ct-empty-note';
        note.style.margin = '6px 2px';
        note.textContent = text;
        container.appendChild(note);
    }

    async function renderSkillsList() {
        renderRemoteList();
        renderInstalledList();
    }

    function renderRemoteList() {
        const container = $('skills-remote-list');
        if (!container) return;
        container.innerHTML = '';

        const panel = document.createElement('div');
        panel.className = 'tool-section-panel';
        const labelRow = document.createElement('div');
        labelRow.className = 'tool-section-label-row';
        const label = document.createElement('div');
        label.className = 'tool-section-label';
        const count = Array.isArray(_remoteSkills) ? _remoteSkills.length : 0;
        label.innerHTML = `Available Skills <span class="count">${count}</span>`;
        labelRow.appendChild(label);
        panel.appendChild(labelRow);

        if (_catalogError) {
            renderEmptyNote(panel, `Could not load the skills catalog: ${_catalogError}. Make sure the server is running.`);
        } else if (_remoteSkills === null) {
            renderEmptyNote(panel, 'Press refresh to load the skills catalog.');
        } else if (_catalogDisabled) {
            renderEmptyNote(panel, 'The server was started without a --skills-dir directory, so no skills are available to import.');
        } else if (_remoteSkills.length === 0) {
            renderEmptyNote(panel, 'No skills found in the server skills directory. Each skill is a subdirectory containing a SKILL.md file.');
        } else {
            // Statuses are async (hash comparisons); render placeholders then fill in.
            _remoteSkills.forEach((entry, i) => {
                const placeholder = document.createElement('div');
                placeholder.className = 'ct-item-wrap';
                const row = document.createElement('div');
                row.className = 'ct-item-row';
                row.innerHTML = `
                    <span class="icon" style="font-size:15px; color:var(--primary); flex-shrink:0;">extension</span>
                    <span class="ct-item-name">${esc(entry.name)}</span>
                    <div class="ct-item-actions dim" style="font-size:10px;">…</div>
                `;
                placeholder.appendChild(row);
                panel.appendChild(placeholder);
                getRemoteStatus(entry).then(status => {
                    placeholder.replaceWith(buildRemoteRow(entry, status));
                }).catch(() => {
                    placeholder.replaceWith(buildRemoteRow(entry, 'new'));
                });
            });
        }

        container.appendChild(panel);
    }

    function renderInstalledList() {
        const container = $('skills-installed-list');
        if (!container) return;
        container.innerHTML = '';

        const skills = (typeof window.getAvailableSkills === 'function' ? window.getAvailableSkills() : [])
            .slice().sort((a, b) => String(a.name).localeCompare(String(b.name)));

        const panel = document.createElement('div');
        panel.className = 'tool-section-panel';
        const labelRow = document.createElement('div');
        labelRow.className = 'tool-section-label-row';
        const label = document.createElement('div');
        label.className = 'tool-section-label';
        label.innerHTML = `Workspace Skills <span class="count">${skills.length}</span>`;
        labelRow.appendChild(label);
        panel.appendChild(labelRow);

        if (skills.length === 0) {
            renderEmptyNote(panel, 'No skills installed for this workspace. Import one from the Available tab, or add files to .agent/skills/<name>/SKILL.md manually.');
        } else {
            skills.forEach(skill => panel.appendChild(buildInstalledRow(skill)));
        }

        container.appendChild(panel);
    }

    // --- Import / Update / Remove ---
    async function applySkillFiles(entry) {
        const files = Array.isArray(entry.files) ? entry.files : [];
        if (!files.length) {
            window.showToast?.('This skill has no importable files.', 'error');
            return;
        }
        const skillsDir = (typeof window.SKILLS_DIR !== 'undefined' && window.SKILLS_DIR) || '.agent/skills';
        let written = 0;
        const skipped = [];
        let skillMdText = null;

        for (const file of files) {
            const rel = String(file.path || '').replace(/\\/g, '/');
            if (!rel) continue;
            const text = await fetchSkillFile(entry.dir, rel);
            if (text === null) {
                skipped.push(rel);
                continue;
            }
            const dest = `${skillsDir}/${entry.name}/${rel}`;
            await window.rawWrite(dest, text);
            written++;
            if (rel.toLowerCase() === 'skill.md') skillMdText = text;
        }

        if (written === 0) {
            window.showToast?.(`Could not import any files from "${entry.name}" (binary files are not supported).`, 'error');
            return;
        }
        if (skillMdText !== null) {
            const state = loadImportState();
            state[entry.name] = await sha256Hex(skillMdText);
            saveImportState();
        }
        if (skipped.length) {
            window.showToast?.(`Skipped ${skipped.length} non-text file${skipped.length === 1 ? '' : 's'} in "${entry.name}".`, 'info');
        }
        if (typeof window.scanWorkspaceSkills === 'function') {
            await window.scanWorkspaceSkills();
        }
        window.renderExplorerTree?.();
        renderSkillsList();
        window.showToast?.(`${written} file${written === 1 ? '' : 's'} imported for skill "${entry.name}".`, 'success');
    }

    async function removeSkill(skill) {
        if (!skill || !skill.path) return;
        const parts = String(skill.path).replace(/\\/g, '/').split('/');
        const dirPath = parts.slice(0, -1).join('/');   // .agent/skills/<name>
        if (!dirPath) return;
        if (typeof window.confirmDialog === 'function') {
            const ok = await window.confirmDialog(
                `Remove skill "${skill.name}" from this workspace?\n\nAll files under ${dirPath}/ will be deleted.`,
                { confirmLabel: 'Remove', danger: true }
            );
            if (!ok) return;
        }
        try {
            await window.rawDelete(dirPath);
            const state = loadImportState();
            if (state[skill.name] !== undefined) {
                delete state[skill.name];
                saveImportState();
            }
            if (typeof window.scanWorkspaceSkills === 'function') {
                await window.scanWorkspaceSkills();
            }
            window.renderExplorerTree?.();
            renderSkillsList();
            window.showToast?.(`Removed skill "${skill.name}".`, 'success');
        } catch (e) {
            window.showToast?.(`Could not remove skill: ${(e && e.message) || 'unknown error'}`, 'error');
        }
    }

    // --- Subtab switching ---
    function setSkillsPane(pane) {
        activePane = ['remote', 'installed'].includes(pane) ? pane : 'remote';
        const paneRoot = $('settings-pane-skills');
        if (!paneRoot) return;

        paneRoot.querySelectorAll('.skills-source-tab').forEach(tab => {
            const active = tab.dataset.pane === activePane;
            tab.classList.toggle('active', active);
            tab.classList.toggle('s-subtab--active', active);
        });
        paneRoot.querySelectorAll('.skills-subpane').forEach(p => {
            p.classList.toggle('active', p.dataset.pane === activePane);
        });

        if (activePane === 'remote' && _remoteSkills === null && !_catalogError) {
            loadSkillsCatalog();
        }
        renderSkillsList();
    }

    function getActiveSkillsPane() {
        return activePane;
    }

    // --- Events ---
    function bindEvents() {
        const refreshBtn = $('skills-refresh');
        if (refreshBtn) refreshBtn.addEventListener('click', () => loadSkillsCatalog());

        const skillsPane = $('settings-pane-skills');
        if (skillsPane) {
            skillsPane.addEventListener('click', (e) => {
                const subTabBtn = e.target.closest('.skills-source-tab');
                if (subTabBtn && subTabBtn.dataset.pane) {
                    setSkillsPane(subTabBtn.dataset.pane);
                }
            });
        }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', bindEvents);
    } else {
        bindEvents();
    }

    window.renderSkillsList = renderSkillsList;
    window.setSkillsPane = setSkillsPane;
    window.getActiveSkillsPane = getActiveSkillsPane;
    window.loadSkillsCatalog = loadSkillsCatalog;
    window.openSkillsSettings = () => {
        if (typeof window.openSettingsModal === 'function') {
            window.openSettingsModal('skills');
        }
    };
})();