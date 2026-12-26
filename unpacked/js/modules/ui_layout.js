// --- activateSidebarView.js ---
function activateSidebarView(navTab, viewEl) {
    if (!window.rootHandle) return;
    const navTabs = [
        typeof tabNavExplorer !== 'undefined' ? tabNavExplorer : document.getElementById('tab-nav-explorer'),
        typeof tabNavChanges !== 'undefined' ? tabNavChanges : document.getElementById('tab-nav-changes'),
        typeof tabNavSearch !== 'undefined' ? tabNavSearch : document.getElementById('tab-nav-search')
    ].filter(Boolean);
    const views = [
        typeof viewExplorer !== 'undefined' ? viewExplorer : document.getElementById('sidebar-view-explorer'),
        typeof viewChanges !== 'undefined' ? viewChanges : document.getElementById('sidebar-view-changes'),
        typeof viewSearch !== 'undefined' ? viewSearch : document.getElementById('sidebar-view-search')
    ].filter(Boolean);
    navTabs.forEach(t => t.classList.remove('active'));
    views.forEach(v => v.style.display = 'none');
    if (navTab) navTab.classList.add('active');
    if (viewEl) viewEl.style.display = 'flex';
}

// --- AST_EXPORTS_START ---
window.activateSidebarView = activateSidebarView;
// --- AST_EXPORTS_END ---

// --- applyImgTransform.js ---
function applyImgTransform(animate) {
    editorImagePreview.style.transition = animate ? 'transform 0.1s ease' : 'none';
    editorImagePreview.style.transform = `translate(${imgPanX}px, ${imgPanY}px) scale(${imgZoom})`;
    imgScaleLabel.textContent = Math.round(imgZoom * 100) + '%';
}

// --- AST_EXPORTS_START ---
window.applyImgTransform = applyImgTransform;
// --- AST_EXPORTS_END ---

// --- applyTheme.js ---
function applyTheme() {
    const hex = currentAccent();
    const root = document.documentElement;
    const theme = normalizeTheme(AppConfig.get('ui-theme', 'dark'));
    root.style.colorScheme = themeColorScheme(theme);
    // Toggle both classes rather than add/remove-ing one, so switching
    // dark -> medium -> light can never leave a stale theme class behind.
    root.classList.toggle('theme-light', theme === 'light');
    root.classList.toggle('theme-medium', theme === 'medium');
    root.style.setProperty('--primary', themeAccentFill(hex, theme));
    root.style.setProperty('--primary-rgb', hexToRgbTriplet(hex));
    root.style.setProperty('--primary-2', themeAccentHover(hex, theme));
    if (theme === 'medium') {
        // Two accent roles exist, and the raw accent only works for one of
        // them on brown. --primary stays the FILL; the text tone and the ink
        // that sits on a fill are derived here because an inline style on
        // <html> outranks every stylesheet, so theme-medium.css could not set
        // these itself. Mirrored in main_2.js for the pre-paint pass.
        root.style.setProperty('--primary-text', themeAccentText(hex, theme));
        root.style.setProperty('--on-accent', themeOnAccentInk(hex, theme));
    } else {
        // Drop any medium override so dark/light read the stylesheet values.
        root.style.removeProperty('--primary-text');
        root.style.removeProperty('--on-accent');
    }
    defineMonacoThemes();
    // Icon shows the theme you are IN; the title advertises the one you get
    // by clicking, i.e. the next entry in THEMES (dark -> medium -> light).
    const NEXT_TITLE = { dark: 'Switch to Medium Theme', medium: 'Switch to Light Theme', light: 'Switch to Dark Theme' };
    const ICON = { dark: 'light_mode', medium: 'brightness_medium', light: 'dark_mode' };
    const themeIcon = document.getElementById('theme-toggle-icon');
    if (themeIcon) {
        // 'brightness_medium' is in the Material Symbols Outlined variable
        // family loaded from fonts.googleapis.com (index.template.html:16).
        // Fall back to 'contrast', which the app already ships elsewhere, if
        // the loaded family or weight ever drops the ligature — a missing
        // ligature renders as the literal words "brightness medium".
        themeIcon.textContent = ICON[theme] || 'contrast';
        if (theme === 'medium' && !themeLigaturePresent('brightness_medium')) {
            themeIcon.textContent = 'contrast';
        }
    }
    const themeBtn = document.getElementById('btn-theme-toggle');
    if (themeBtn) {
        themeBtn.title = NEXT_TITLE[theme] || NEXT_TITLE.dark;
    }
    applyBackgroundImage();
    requestAnimationFrame(() => {
        if (window.viewerHost && typeof window.viewerHost.notifyThemeChanged === 'function') {
            window.viewerHost.notifyThemeChanged();
        }
    });
}

let _currentBgBlobUrl = null;

async function applyBackgroundImage() {
 const layer = document.getElementById('bg-image-layer');
 if (!layer) return;

 const enabled = AppConfig.get('bg-image-enabled', 'false') === 'true';
 const bgPath = AppConfig.get('bg-image-path', '');
 const blurPx = AppConfig.get('bg-image-blur', '10');
 const brightnessVal = AppConfig.get('bg-image-brightness', '100');

 layer.style.setProperty('--bg-blur', `${blurPx}px`);
 layer.style.setProperty('--bg-brightness', `${brightnessVal}%`);

    const revokeBgBlob = () => {
        if (_currentBgBlobUrl) {
            if (typeof window.invalidateImageBlobCache === 'function') {
                window.invalidateImageBlobCache(_currentBgBlobUrl);
            }
            URL.revokeObjectURL(_currentBgBlobUrl);
            _currentBgBlobUrl = null;
        }
    };

 if (!enabled || !bgPath) {
        document.body.classList.remove('has-custom-bg');
        layer.style.backgroundImage = 'none';
        revokeBgBlob();
        return;
    }

    try {
        let src = null;
        if (typeof readImageBlobUrl === 'function') {
            src = await readImageBlobUrl(bgPath);
        } else if (typeof readImageDataUrl === 'function') {
            src = await readImageDataUrl(bgPath);
        }

        if (src) {
            if (_currentBgBlobUrl && _currentBgBlobUrl !== src && _currentBgBlobUrl.startsWith('blob:')) {
                revokeBgBlob();
            }
            if (src.startsWith('blob:')) {
                _currentBgBlobUrl = src;
            }
            layer.style.backgroundImage = `url("${src}")`;
            document.body.classList.add('has-custom-bg');
        } else {
            document.body.classList.remove('has-custom-bg');
            layer.style.backgroundImage = 'none';
            revokeBgBlob();
        }
    } catch (e) {
        console.warn('Failed to apply background image:', e);
        document.body.classList.remove('has-custom-bg');
        layer.style.backgroundImage = 'none';
        revokeBgBlob();
    }
}

async function setWorkspaceImageAsBackground(filePath) {
    if (!filePath) return;
    const extMatch = filePath.match(/\.(png|jpg|jpeg|gif|webp|svg|bmp)$/i);
    const ext = extMatch ? extMatch[1].toLowerCase() : 'png';
    const destPath = `.agent/background.${ext}`;

    try {
        const oldPath = AppConfig.get('bg-image-path', '');
        if (oldPath && oldPath !== destPath && oldPath.startsWith('.agent/background.')) {
            try {
                if (window.rootHandle) await window.rawDelete(oldPath);
                delete window.registry?.files?.[oldPath];
                delete window.registry?.meta?.[oldPath];
            } catch (e) {}
        }

        let fileBlob = null;
        if (window.rootHandle) {
            const handle = await window.getHandleByPath(filePath);
            if (handle) fileBlob = await handle.getFile();
        }
        if (!fileBlob && window.registry?.files?.[filePath]) {
            const val = window.registry.files[filePath];
            fileBlob = val instanceof Blob ? val : new Blob([val]);
        }

        if (fileBlob) {
            await window.fs?.ensureParentDirs(destPath, { track: false });
            if (window.rootHandle) {
                await window.rawWrite(destPath, fileBlob);
            }
            if (typeof window.readImageDataUrl === 'function') {
                const dataUrl = await window.readImageDataUrl(filePath);
                if (dataUrl && window.registry) window.registry.files[destPath] = dataUrl;
            }
            if (window.registry) {
                window.registry.meta[destPath] = {
                    kind: 'file',
                    size: fileBlob.size || 0,
                    isBinary: true,
                    virtual: !window.rootHandle
                };
            }
        }

        AppConfig.set('bg-image-path', destPath);
        AppConfig.set('bg-image-enabled', 'true');
        if (typeof window.applyBackgroundImage === 'function') {
            await window.applyBackgroundImage();
        }
        if (typeof window.updateBackgroundSettingsUI === 'function') {
            window.updateBackgroundSettingsUI();
        }
        if (typeof window.showToast === 'function') {
            window.showToast('Set as background wallpaper', 'success');
        }
    } catch (err) {
        console.error('Failed to set wallpaper:', err);
        if (typeof window.showToast === 'function') {
            window.showToast('Failed to set wallpaper: ' + err.message, 'error');
        }
    }
}

// --- AST_EXPORTS_START ---
window.applyTheme = applyTheme;
window.applyBackgroundImage = applyBackgroundImage;
window.setWorkspaceImageAsBackground = setWorkspaceImageAsBackground;
// --- AST_EXPORTS_END ---

// --- applyWindowMode.js ---
function applyWindowMode(mode) {}

// --- AST_EXPORTS_START ---
window.applyWindowMode = applyWindowMode;
// --- AST_EXPORTS_END ---

// --- applySplitView.js ---
// Minimum width (px) for each pane when dragging the split-view resizer.
const SPLIT_MIN_PANE_PX = 280;

function applySplitLeftWidth(px) {
    const mainPane = document.getElementById('main-pane');
    if (!mainPane) return;
    const total = mainPane.getBoundingClientRect().width;
    if (!total) return;
    const w = Math.round(Math.min(Math.max(px, SPLIT_MIN_PANE_PX), total - SPLIT_MIN_PANE_PX));
    mainPane.style.setProperty('--split-left-px', w + 'px');
    return w;
}
window.applySplitLeftWidth = applySplitLeftWidth;

function initSplitResizer() {
    const resizer = document.getElementById('split-resizer');
    const mainPane = document.getElementById('main-pane');
    if (!resizer || !mainPane || resizer._splitResizerBound) return;
    resizer._splitResizerBound = true;

    resizer.addEventListener('pointerdown', (e) => {
        if (!document.body.classList.contains('split-view-active')) return;
        e.preventDefault();
        let dragging = false;
        let startX = 0, startW = 0;
        // Seed with the CURRENT LEFT COLUMN WIDTH (px), not the resizer's page
        // position: applySplitLeftWidth() takes a pane width. Seeding with the
        // page offset made every drag overshoot by main-pane's left edge and
        // clamp to the maximum.
        const total = mainPane.getBoundingClientRect().width;
        const cur = parseInt(mainPane.style.getPropertyValue('--split-left-px'), 10);
        startW = cur || Math.round(total / 2);
        const onMove = (ev) => {
            if (!dragging) {
                // First movement past the threshold starts the drag.
                if (Math.abs(ev.clientX - startX) < 2) return;
                dragging = true;
                resizer.classList.add('dragging');
                document.body.classList.add('resizing');
            }
            applySplitLeftWidth(startW + (ev.clientX - startX));
        };
        const onUp = () => {
            if (dragging) {
                const w = parseInt(mainPane.style.getPropertyValue('--split-left-px'), 10);
                if (w) AppConfig.set('split-left-px', String(w));
            }
            dragging = false;
            resizer.classList.remove('dragging');
            document.body.classList.remove('resizing');
            resizer.releasePointerCapture(e.pointerId);
            document.removeEventListener('pointermove', onMove);
            document.removeEventListener('pointerup', onUp);
            document.removeEventListener('pointercancel', onUp);
            if (window.monacoEditor) window.monacoEditor.layout();
            if (window.monacoDiffEditor) window.monacoDiffEditor.layout();
        };
        startX = e.clientX;
        resizer.setPointerCapture(e.pointerId);
        document.addEventListener('pointermove', onMove);
        document.addEventListener('pointerup', onUp);
        document.addEventListener('pointercancel', onUp);
    });
}

function applySplitView() {
    const isSplit = AppConfig.get('split-view-enabled') === 'true';
    if (isSplit) {
        document.body.classList.add('split-view-active');
        if (state.activeTab === 'chat' && state.openTabs.length > 1) {
            const fileTabs = state.openTabs.filter(t => t !== 'chat');
            if (fileTabs.length > 0) {
                switchTab(fileTabs[fileTabs.length - 1]);
            }
        }
        // Restore the user's saved pane split (empty string = never dragged,
        // so the CSS 50% default applies).
        const saved = parseInt(AppConfig.get('split-left-px', ''), 10);
        if (saved > 0) applySplitLeftWidth(saved);
    } else {
        document.body.classList.remove('split-view-active');
    }
    requestAnimationFrame(() => {
        if (window.monacoEditor) window.monacoEditor.layout();
        if (window.monacoDiffEditor) window.monacoDiffEditor.layout();
        if (typeof updateTabsOverflowState === 'function') updateTabsOverflowState();
    });
}

// --- AST_EXPORTS_START ---
window.applySplitView = applySplitView;
// --- AST_EXPORTS_END ---

// Bind the split resizer once the DOM is ready. The element lives in the static
// template, but this module can load before the document finishes parsing.
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initSplitResizer);
} else {
    initSplitResizer();
}

// Re-clamp the saved split if the window shrinks below it (same pattern as the
// sidebar resizer in ui_explorer.js).
window.addEventListener('resize', () => {
    if (!document.body.classList.contains('split-view-active')) return;
    const mainPane = document.getElementById('main-pane');
    const cur = parseInt(mainPane?.style.getPropertyValue('--split-left-px'), 10);
    if (!cur) return;
    const clamped = applySplitLeftWidth(cur);
    if (clamped !== cur) AppConfig.set('split-left-px', String(clamped));
});

// --- docRenderers.js ---
const DOCUMENT_RENDERERS = [
    {
        id: 'markdown',
        label: 'Markdown',
        editLabel: 'Edit',
        editIcon: 'code',
        renderLabel: 'Render',
        renderIcon: 'visibility',
        defaultView: 'render',
        matches: (filepath) => /\.(md|markdown|mdown|mkd)$/i.test(filepath),
        containerId: 'markdown-preview-container',
        render: async (filepath, content) => {
            await updateMarkdownPreview(filepath, content);
        }
    },
    {
        id: 'html',
        label: 'HTML',
        editLabel: 'Edit',
        editIcon: 'code',
        renderLabel: 'Render',
        renderIcon: 'visibility',
        defaultView: 'edit',
        matches: (filepath) => /\.(html|htm)$/i.test(filepath),
        containerId: 'html-preview-frame',
        render: async (filepath, content) => {
            updateHtmlPreview(filepath, content);
        }
    }
];

const DOCUMENT_ACTIONS = [];
const _tabDocMetaCache = new Map();

function _wrapFileTypeTextRenderer(viewer) {
    return {
        id: `viewer:${viewer.id}`,
        viewerId: viewer.id,
        isFileTypePlugin: true,
        label: viewer.name || viewer.id,
        editLabel: 'Edit',
        editIcon: 'code',
        renderLabel: viewer.name || 'View',
        renderIcon: viewer.icon || 'visibility',
        defaultView: viewer.defaultView === 'viewer' ? 'render' : 'edit',
        manual: viewer.defaultView === 'manual',
        containerId: 'filetype-viewer-container',
        render: async (fp) => {
            if (window.viewerHost && typeof window.viewerHost.open === 'function') {
                window.viewerHost.open(fp, viewer.id, { refreshContent: true });
                if (window.state && window.state.activeTab === fp) {
                    updateDocumentControlBar(fp);
                }
            }
        }
    };
}

function getAllDocumentRenderers(filepath) {
    if (!filepath || typeof filepath !== 'string') return [];
    if (filepath.startsWith('attachment:') || filepath.startsWith('filediff:') || isSubagentTab(filepath) || filepath === 'chat') return [];

    let sampleText;
    if (typeof monacoModels !== 'undefined' && monacoModels && monacoModels.has(filepath)) {
        sampleText = monacoModels.get(filepath).getValue();
    } else if (typeof registry !== 'undefined' && registry && registry.files && typeof registry.files[filepath] === 'string') {
        sampleText = registry.files[filepath];
    }

    const pluginViewers = typeof window.getMatchingFileTypeViewers === 'function'
        ? window.getMatchingFileTypeViewers(filepath, {
            mode: 'text',
            sampleText,
            allowMissingContent: sampleText === undefined
        })
        : [];

    const autoPlugins = pluginViewers.filter(v => v.defaultView !== 'manual').map(_wrapFileTypeTextRenderer);
    const manualPlugins = pluginViewers.filter(v => v.defaultView === 'manual').map(_wrapFileTypeTextRenderer);

    const builtins = DOCUMENT_RENDERERS.filter(r => {
        try {
            return typeof r.matches === 'function' && r.matches(filepath);
        } catch (e) {
            console.warn('Renderer match error:', r.id, e);
            return false;
        }
    });

    return [...autoPlugins, ...builtins, ...manualPlugins];
}

function getDocumentRenderer(filepath, preferredId) {
    const all = getAllDocumentRenderers(filepath);
    if (!all.length) return null;
    const pref = preferredId || (state && state.tabViewerIds ? state.tabViewerIds[filepath] : null);
    if (pref) {
        const hit = all.find(r => r.id === pref || r.viewerId === pref);
        if (hit) return hit;
    }
    return all[0];
}

function registerDocumentRenderer(rendererDef) {
    if (!rendererDef || !rendererDef.id || typeof rendererDef.matches !== 'function') {
        throw new Error('Invalid document renderer definition: requires id and matches(filepath)');
    }
    const idx = DOCUMENT_RENDERERS.findIndex(r => r.id === rendererDef.id);
    if (idx !== -1) {
        DOCUMENT_RENDERERS[idx] = { ...DOCUMENT_RENDERERS[idx], ...rendererDef };
    } else {
        DOCUMENT_RENDERERS.push(rendererDef);
    }
    if (state.activeTab && state.activeTab !== 'chat' && !state.activeTab.startsWith('filediff:')) {
        updateDocumentControlBar(state.activeTab);
    }
}

function registerDocumentAction(actionDef) {
    if (!actionDef || !actionDef.id || typeof actionDef.onClick !== 'function') {
        throw new Error('Invalid document action definition: requires id and onClick(ctx)');
    }
    const idx = DOCUMENT_ACTIONS.findIndex(a => a.id === actionDef.id);
    if (idx !== -1) {
        DOCUMENT_ACTIONS[idx] = { ...DOCUMENT_ACTIONS[idx], ...actionDef };
    } else {
        DOCUMENT_ACTIONS.push(actionDef);
    }
    if (state.activeTab && state.activeTab !== 'chat' && !state.activeTab.startsWith('filediff:')) {
        updateDocumentControlBar(state.activeTab);
    }
}

const DOC_LANG_LABELS = {
    javascript: 'JavaScript',
    typescript: 'TypeScript',
    python: 'Python',
    json: 'JSON',
    css: 'CSS',
    scss: 'SCSS',
    less: 'LESS',
    yaml: 'YAML',
    xml: 'XML',
    sql: 'SQL',
    shell: 'Shell',
    rust: 'Rust',
    go: 'Go',
    java: 'Java',
    cpp: 'C++',
    c: 'C',
    csharp: 'C#',
    ruby: 'Ruby',
    php: 'PHP',
    swift: 'Swift',
    kotlin: 'Kotlin',
    plaintext: 'Plain Text'
};

function formatDocTypeBadge(filepath, renderer) {
    if (renderer && renderer.label) return renderer.label;
    const lang = typeof langOf === 'function' ? langOf(filepath) : '';
    if (lang && DOC_LANG_LABELS[lang]) return DOC_LANG_LABELS[lang];
    if (lang && lang !== 'plaintext') return lang.charAt(0).toUpperCase() + lang.slice(1);
    const extMatch = (filepath || '').match(/\.([a-z0-9]+)$/i);
    return extMatch ? extMatch[1].toUpperCase() : 'Plain Text';
}

function updateDocumentControlBar(tabId, metaCtx) {
    const bar = typeof docControlBar !== 'undefined' && docControlBar ? docControlBar : document.getElementById('doc-control-bar');
    if (!bar || !tabId || tabId === 'chat' || tabId.startsWith('filediff:') || isSubagentTab(tabId)) return;

    const resolvedMeta = metaCtx || _tabDocMetaCache.get(tabId) || {};
    const iconEl = typeof docBarIcon !== 'undefined' && docBarIcon ? docBarIcon : document.getElementById('doc-bar-icon');
    const pathEl = typeof docBarPath !== 'undefined' && docBarPath ? docBarPath : document.getElementById('doc-bar-path');
    const badgeEl = typeof docBarBadge !== 'undefined' && docBarBadge ? docBarBadge : document.getElementById('doc-bar-badge');
    const dirtyEl = typeof docBarDirty !== 'undefined' && docBarDirty ? docBarDirty : document.getElementById('doc-bar-dirty');
    const toggleEl = typeof docViewToggle !== 'undefined' && docViewToggle ? docViewToggle : document.getElementById('doc-view-toggle');
    const editBtn = typeof btnDocEdit !== 'undefined' && btnDocEdit ? btnDocEdit : document.getElementById('btn-doc-edit');
    const renderBtn = typeof btnDocRender !== 'undefined' && btnDocRender ? btnDocRender : document.getElementById('btn-doc-render');
    const imgCtrlEl = typeof docBarImageControls !== 'undefined' && docBarImageControls ? docBarImageControls : document.getElementById('doc-bar-image-controls');
    const pdfCtrlEl = document.getElementById('doc-bar-pdf-controls');
    const extraEl = typeof docBarExtraActions !== 'undefined' && docBarExtraActions ? docBarExtraActions : document.getElementById('doc-bar-extra-actions');
    const saveBtn = typeof btnDocSave !== 'undefined' && btnDocSave ? btnDocSave : document.getElementById('btn-doc-save');

    let kind = resolvedMeta.kind || 'text';
    // Robustness: treat media paths as kind 'media' even if the meta cache missed.
    if (!resolvedMeta.kind || resolvedMeta.kind === 'binary') {
        const mv = (typeof window.mediaViewer !== 'undefined') ? window.mediaViewer : null;
        if (mv && !tabId.startsWith('attachment:') && (mv.isAudioPath(tabId) || mv.isVideoPath(tabId))) {
            kind = 'media';
        }
    }
    let renderer = null;
    let displayPath = tabId;
    let iconName = 'description';
    let iconColor = '';
    let badgeText = '';
    let isDirty = false;
    let showImageControls = false;
    let showMediaControls = false;
    let showSave = false;

    const isPdfTab = !tabId.startsWith('attachment:') && /\.(pdf)$/i.test(tabId);
    if (isPdfTab) {
        kind = 'pdf';
        const meta = (typeof registry !== 'undefined' && registry && registry.meta) ? registry.meta[tabId] : null;
        iconName = 'picture_as_pdf';
        iconColor = 'var(--red, #f85149)';
        badgeText = meta && meta.size != null ? `PDF · ${formatFileSize(meta.size)}` : 'PDF';
    } else if (isOfficeTab(tabId)) {
        kind = 'pdf';
        const meta = (typeof registry !== 'undefined' && registry && registry.meta) ? registry.meta[tabId] : null;
        const vInfo = typeof getFileVisualInfo === 'function' ? getFileVisualInfo(tabId) : null;
        iconName = (vInfo && vInfo.icon) || 'description';
        iconColor = (vInfo && vInfo.color) || 'var(--blue)';
        const ext = (tabId.split('.').pop() || '').toUpperCase();
        badgeText = meta && meta.size != null ? `${ext} → PDF · ${formatFileSize(meta.size)}` : `${ext} → PDF`;
    }

    if (tabId.startsWith('attachment:')) {
        kind = 'attachment';
        const att = resolvedMeta.attachment || state.attachmentStore[tabId.replace('attachment:', '')];
        displayPath = att?.name || 'Attachment';
        if (!att) {
            iconName = 'broken_image';
            iconColor = 'var(--dim)';
            badgeText = 'Unavailable';
        } else if (att.type === 'image') {
            iconName = 'image';
            iconColor = 'var(--green)';
            badgeText = 'Attachment';
            showImageControls = true;
        } else if (att.type === 'pdf') {
            iconName = 'picture_as_pdf';
            iconColor = 'var(--red, #f85149)';
            badgeText = att.size != null ? `PDF · ${formatFileSize(att.size)}` : 'PDF';
            kind = 'pdf';
        } else if (att.type === 'media') {
            const mv2 = (typeof window.mediaViewer !== 'undefined') ? window.mediaViewer : null;
            const isVid2 = !!(mv2 && mv2.isVideoPath((att.materializedPath || att.name || '')));
            iconName = isVid2 ? 'movie' : 'music_note';
            iconColor = isVid2 ? 'var(--primary, #39c5cf)' : 'var(--purple, #a855f7)';
            badgeText = att.size != null ? `Media · ${formatFileSize(att.size)}` : 'Media';
            kind = 'media';
            showMediaControls = true;
        } else {
            iconName = 'description';
            iconColor = 'var(--yellow)';
            badgeText = 'Attachment';
        }
    } else if (resolvedMeta.kind === 'image') {
        kind = 'image';
        const vInfo = typeof getFileVisualInfo === 'function' ? getFileVisualInfo(tabId) : { icon: 'image', color: 'var(--green)' };
        iconName = vInfo.icon;
        iconColor = vInfo.color;
        badgeText = resolvedMeta.size != null ? `Image · ${formatFileSize(resolvedMeta.size)}` : 'Image';
        showImageControls = true;
    } else if (kind === 'media') {
        const mv = (typeof window.mediaViewer !== 'undefined') ? window.mediaViewer : null;
        const isVid = !!(mv && mv.isVideoPath(tabId));
        iconName = isVid ? 'movie' : 'music_note';
        iconColor = isVid ? 'var(--primary, #39c5cf)' : 'var(--purple, #a855f7)';
        const meta2 = (typeof registry !== 'undefined' && registry && registry.meta) ? registry.meta[tabId] : null;
        const size = resolvedMeta.size != null ? resolvedMeta.size : (meta2?.size || 0);
        badgeText = size ? `Media · ${formatFileSize(size)}` : 'Media';
        showMediaControls = true;
    } else if (resolvedMeta.kind === 'filetype') {
        kind = 'filetype';
        const ftViewer = typeof window.getViewerById === 'function' ? window.getViewerById(resolvedMeta.viewerId) : null;
        iconName = ftViewer?.icon || 'preview';
        iconColor = ftViewer?.color || 'var(--primary)';
        const metaFt = (typeof registry !== 'undefined' && registry && registry.meta) ? registry.meta[tabId] : null;
        const sizeFt = resolvedMeta.size != null ? resolvedMeta.size : (metaFt?.size || 0);
        const labelFt = ftViewer?.name || 'Viewer';
        badgeText = sizeFt ? `${labelFt} · ${formatFileSize(sizeFt)}` : labelFt;
        isDirty = isFileDirty(tabId) || !!(window.viewerHost?.hasDirtyViewer?.(tabId));
        showSave = !!(ftViewer && Array.isArray(ftViewer.capabilities) && ftViewer.capabilities.includes('write') && isDirty);
    } else if (kind !== 'pdf' && resolvedMeta.kind === 'binary') {
        kind = 'binary';
        const vInfo = typeof getFileVisualInfo === 'function' ? getFileVisualInfo(tabId) : { icon: 'draft', color: 'var(--dim)' };
        iconName = vInfo.icon;
        iconColor = vInfo.color;
        badgeText = resolvedMeta.size != null ? `Binary · ${formatFileSize(resolvedMeta.size)}` : 'Binary';
    } else if (kind === 'pdf') {
        // PDF tabs are read-only in the in-tab viewer: no edit/render toggle,
        // no Save button, no dirty marker (handled by the PDF branch above).
    } else {
        kind = 'text';
        const vInfo = typeof getFileVisualInfo === 'function' ? getFileVisualInfo(tabId) : { icon: 'description', color: '' };
        iconName = vInfo.icon;
        iconColor = vInfo.color;
        renderer = getDocumentRenderer(tabId);
        badgeText = formatDocTypeBadge(tabId, renderer);
        isDirty = isFileDirty(tabId);
        showSave = true;
    }

    if (iconEl) {
        iconEl.textContent = iconName;
        iconEl.style.color = iconColor || '';
    }
    if (pathEl) {
        pathEl.textContent = displayPath;
        pathEl.title = displayPath;
    }
    if (badgeEl) {
        if (badgeText) {
            badgeEl.textContent = badgeText;
            badgeEl.style.display = '';
        } else {
            badgeEl.textContent = '';
            badgeEl.style.display = 'none';
        }
    }
    if (dirtyEl) {
        dirtyEl.style.display = isDirty ? '' : 'none';
    }
    if (toggleEl) {
        if (renderer) {
            toggleEl.style.display = 'inline-flex';
            if (editBtn) {
                const eIcon = editBtn.querySelector('.icon');
                const eLabel = editBtn.querySelector('span:last-child');
                if (eIcon) eIcon.textContent = renderer.editIcon || 'code';
                if (eLabel) eLabel.textContent = renderer.editLabel || 'Edit';
                editBtn.title = `Switch to ${renderer.editLabel || 'Edit'} view`;
            }
            if (renderBtn) {
                const rIcon = renderBtn.querySelector('.icon');
                const rLabel = renderBtn.querySelector('span:last-child');
                if (rIcon) rIcon.textContent = renderer.renderIcon || 'visibility';
                if (rLabel) rLabel.textContent = renderer.renderLabel || 'Render';
                renderBtn.title = `Switch to ${renderer.renderLabel || 'Render'} view`;
            }
        } else {
            toggleEl.style.display = 'none';
        }
    }
    if (imgCtrlEl) {
        imgCtrlEl.style.display = showImageControls ? 'inline-flex' : 'none';
    }
    if (pdfCtrlEl) {
        pdfCtrlEl.style.display = kind === 'pdf' ? 'inline-flex' : 'none';
    }
    const mediaCtrlEl = document.getElementById('doc-bar-media-controls');
    if (mediaCtrlEl) {
        mediaCtrlEl.style.display = showMediaControls ? 'inline-flex' : 'none';
    }
    if (saveBtn) {
        saveBtn.style.display = showSave ? 'inline-flex' : 'none';
        saveBtn.classList.toggle('dirty', isDirty);
    }
    if (extraEl) {
        extraEl.innerHTML = '';
        const activeViewMode = renderer ? (state.tabViewModes?.[tabId] || renderer.defaultView || 'edit') : 'edit';

        // Multi-viewer switcher when more than one text renderer/plugin matches this file.
        if (kind === 'text') {
            const allRenderers = getAllDocumentRenderers(tabId);
            if (allRenderers.length > 1) {
                const sel = document.createElement('select');
                sel.className = 'doc-bar-viewer-select';
                sel.title = 'Select viewer for this file';
                sel.setAttribute('aria-label', 'Select viewer');
                allRenderers.forEach(r => {
                    const opt = document.createElement('option');
                    opt.value = r.id;
                    opt.textContent = r.label || r.renderLabel || r.id;
                    if (renderer && r.id === renderer.id) opt.selected = true;
                    sel.appendChild(opt);
                });
                sel.addEventListener('change', (e) => {
                    state.tabViewerIds = state.tabViewerIds || {};
                    state.tabViewerIds[tabId] = e.target.value;
                    updateDocumentControlBar(tabId);
                    setEditorSubView('render', { filepath: tabId });
                });
                extraEl.appendChild(sel);
            }
        }

        // Plugin-provided doc-bar actions (only while the plugin iframe is active).
        const pluginActive = (kind === 'filetype') || (kind === 'text' && renderer && renderer.isFileTypePlugin && activeViewMode === 'render');
        if (pluginActive && window.viewerHost && typeof window.viewerHost.getView === 'function') {
            const viewInfo = window.viewerHost.getView(tabId);
            if (viewInfo && Array.isArray(viewInfo.actions)) {
                viewInfo.actions.forEach(action => {
                    const btn = document.createElement('button');
                    btn.type = 'button';
                    btn.className = 'doc-bar-btn' + (action.active ? ' active' : '');
                    if (action.title) btn.title = action.title;
                    if (action.icon) {
                        const ic = document.createElement('span');
                        ic.className = 'icon';
                        ic.style.fontSize = '14px';
                        ic.textContent = action.icon;
                        btn.appendChild(ic);
                    }
                    if (action.label) {
                        const lbl = document.createElement('span');
                        lbl.textContent = action.label;
                        btn.appendChild(lbl);
                    }
                    btn.addEventListener('click', (e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        window.viewerHost.triggerAction(tabId, action.id);
                    });
                    extraEl.appendChild(btn);
                });
            }
        }

        const ctx = {
            tabId,
            filepath: kind === 'attachment' ? null : tabId,
            kind,
            renderer,
            viewMode: activeViewMode,
            isDirty
        };
        DOCUMENT_ACTIONS.forEach(action => {
            try {
                if (typeof action.appliesTo === 'function' && !action.appliesTo(ctx)) return;
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = 'doc-bar-btn';
                btn.id = `doc-action-${action.id}`;
                if (action.title) btn.title = action.title;
                if (action.icon) {
                    const ic = document.createElement('span');
                    ic.className = 'icon';
                    ic.style.fontSize = '14px';
                    ic.textContent = action.icon;
                    btn.appendChild(ic);
                }
                if (action.label) {
                    const lbl = document.createElement('span');
                    lbl.textContent = action.label;
                    btn.appendChild(lbl);
                }
                btn.addEventListener('click', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    action.onClick(ctx, e);
                });
                extraEl.appendChild(btn);
            } catch (e) {
                console.warn('Error rendering document action:', action.id, e);
            }
        });
    }
}

// --- AST_EXPORTS_START ---
window.DOCUMENT_RENDERERS = DOCUMENT_RENDERERS;
window.DOCUMENT_ACTIONS = DOCUMENT_ACTIONS;
window.getAllDocumentRenderers = getAllDocumentRenderers;
window.getDocumentRenderer = getDocumentRenderer;
window.registerDocumentRenderer = registerDocumentRenderer;
window.registerDocumentAction = registerDocumentAction;
window.updateDocumentControlBar = updateDocumentControlBar;
// --- AST_EXPORTS_END ---

// --- clearFileDirty.js ---
function clearFileDirty(filepath) {
    if (state.dirtyFiles.has(filepath)) {
        state.dirtyFiles.delete(filepath);
        renderTabs();
    }
    if (state.currentEditorPath === filepath) {
        state.isEditorDirty = false;
        const saveBtn = typeof btnDocSave !== 'undefined' && btnDocSave ? btnDocSave : document.getElementById('btn-doc-save');
        const dirtyEl = typeof docBarDirty !== 'undefined' && docBarDirty ? docBarDirty : document.getElementById('doc-bar-dirty');
        if (saveBtn) saveBtn.classList.remove('dirty');
        if (dirtyEl) dirtyEl.style.display = 'none';
    }
}

// --- AST_EXPORTS_START ---
window.clearFileDirty = clearFileDirty;
// --- AST_EXPORTS_END ---

// --- confirmDiscardOrSave.js ---
// Shared save/discard/cancel gate used by closeTab() and openFileInCurrentTab().
// Resolves true when the tab may be closed/replaced (edits saved or discarded),
// false on cancel, a workspace reload, an external-change abort, or a save error.
async function confirmDiscardOrSave(tabId) {
    if (!isFileDirty(tabId)) return true;
    const choice = await confirmSaveDiscard(`Do you want to save changes you made to ${tabId}?`);
    if (choice === 'cancel') return false;
    if (choice === 'save') {
        if (state.workspaceReloading) {
            showToast('Workspace is reloading…', 'info');
            return false;
        }
        const model = monacoModels.get(tabId);
        if (model) {
            const base = state.fileBase ? state.fileBase.get(tabId) : undefined;
            const ok = await confirmNoExternalChange(tabId, base);
            if (!ok) {
                showToast('Save cancelled; your edits are still in the editor.', 'info');
                return false;
            }
            try {
                await writeDisk(tabId, model.getValue());
            } catch(err) {
                showToast(`Save error: ${err.message}`, 'error');
                return false;
            }
        }
    }
    clearFileDirty(tabId);
    return true;
}

// --- AST_EXPORTS_START ---
window.confirmDiscardOrSave = confirmDiscardOrSave;
// --- AST_EXPORTS_END ---

// --- releaseTabResources.js ---
// Per-tab state and viewer release shared by closeTab() and closeTabNoConfirm().
// Monaco model disposal is intentionally NOT included here: closeTab() keeps the
// model (cancelable close) while closeTabNoConfirm() disposes it, and
// openFileInCurrentTab() detaches the editor before calling this.
function releaseTabResources(tabId) {
    if (state.tabViewModes) delete state.tabViewModes[tabId];
    if (state.tabViewerIds) delete state.tabViewerIds[tabId];
    _tabDocMetaCache.delete(tabId);
    if (typeof isPdfTab === 'function' && isPdfTab(tabId) && typeof window.pdfViewer?.close === 'function') {
        window.pdfViewer.close(tabId);
    }
    if (typeof isMediaTab === 'function' && isMediaTab(tabId) && typeof window.mediaViewer?.close === 'function') {
        try { window.mediaViewer.close(tabId); } catch (_) {}
    }
    if (window.viewerHost && typeof window.viewerHost.close === 'function') {
        try { window.viewerHost.close(tabId); } catch (_) {}
    }
}

// --- AST_EXPORTS_START ---
window.releaseTabResources = releaseTabResources;
// --- AST_EXPORTS_END ---

// --- closeTab.js ---
async function closeTab(tabId) {
    if (isSubagentTab(tabId)) {
        state.openTabs = state.openTabs.filter(t => t !== tabId);
        if (state.activeTab === tabId) {
            hideSubagentSurface();
            switchTab(state.openTabs[state.openTabs.length - 1] || 'chat');
        } else {
            renderTabs();
            persistTabState();
        }
        return;
    }
    const proceed = await confirmDiscardOrSave(tabId);
    if (!proceed) return;
    state.openTabs = state.openTabs.filter(t => t !== tabId);
    releaseTabResources(tabId);
    if (state.activeTab === tabId) {
        switchTab(state.openTabs[state.openTabs.length - 1] || 'chat');
    } else {
        renderTabs();
        persistTabState();
    }
}

// --- AST_EXPORTS_START ---
window.closeTab = closeTab;
// --- AST_EXPORTS_END ---

// --- closeTabNoConfirm.js ---
function closeTabNoConfirm(tabId) {
    if (!state.openTabs.includes(tabId)) return;
    if (isSubagentTab(tabId)) {
        state.openTabs = state.openTabs.filter(t => t !== tabId);
        if (state.activeTab === tabId) {
            hideSubagentSurface();
            const prevTab = state.openTabs[state.openTabs.length - 1] || 'chat';
            switchTab(prevTab);
        } else {
            renderTabs();
            persistTabState();
        }
        return;
    }
    state.openTabs = state.openTabs.filter(t => t !== tabId);
    releaseTabResources(tabId);
    if (tabId !== 'chat' && !tabId.startsWith('attachment:')) {
        // Detach from the editor BEFORE disposing, and dispose only after
        // the switch away has begun: disposing a model that is still attached
        // corrupts Monaco's model service (later createModel throws
        // "t.create is not a function").
        if (typeof monacoEditor !== 'undefined' && monacoEditor && monacoEditor.getModel() === monacoModels.get(tabId)) {
            try { monacoEditor.setModel(null); } catch (e) {}
        }
        const model = monacoModels.get(tabId);
        if (model) {
            try { model.dispose(); } catch (e) {}
        }
        monacoModels.delete(tabId);
        if (state.fileBase) state.fileBase.delete(tabId);
    }
    if (state.activeTab === tabId) {
        const prevTab = state.openTabs[state.openTabs.length - 1] || 'chat';
        switchTab(prevTab);
    } else {
        renderTabs();
        persistTabState();
    }
}

function disposeWorkspaceModels({ keepDirty = false } = {}) {
    if (typeof monacoModels === 'undefined' || !monacoModels) return;
    const activeModel = (typeof monacoEditor !== 'undefined' && monacoEditor) ? monacoEditor.getModel() : null;
    // Detach every model from its editor first, then dispose: disposing an
    // attached model corrupts Monaco's model service (later createModel
    // throws "t.create is not a function").
    if (activeModel) {
        try { monacoEditor.setModel(null); } catch (e) {}
    }
    if (typeof monacoDiffEditor !== 'undefined' && monacoDiffEditor) {
        try { monacoDiffEditor.setModel(null); } catch (e) {}
    }
    for (const [fp, model] of Array.from(monacoModels.entries())) {
        if (keepDirty && isFileDirty(fp)) continue;
        try { model.dispose(); } catch (e) {}
        monacoModels.delete(fp);
        if (state && state.fileBase) state.fileBase.delete(fp);
    }
    if (!keepDirty && typeof state !== 'undefined' && state) {
        if (state.dirtyFiles) state.dirtyFiles.clear();
        if (state.fileBase) state.fileBase.clear();
        state.isEditorDirty = false;
    }
    if (typeof monacoDiffEditor !== 'undefined' && monacoDiffEditor) {
        try {
            const dm = monacoDiffEditor.getModel();
            if (dm && (!keepDirty || !state.currentDiffFilepath || !isFileDirty(state.currentDiffFilepath))) {
                monacoDiffEditor.setModel(null);
            }
        } catch (e) {}
    }
    // Release every in-tab PDF handle and drop the shared PDF.js cache.
    if (typeof window.pdfViewer !== 'undefined' && window.pdfViewer) {
        try { window.pdfViewer.pauseAll(); } catch (e) {}
        try { window.pdfViewer.closeAll(); } catch (e) {}
    }
    if (typeof window.pdfHost !== 'undefined' && window.pdfHost) {
        try { window.pdfHost.clearCache(); } catch (e) {}
    }
    // Release in-tab media players and their blob URLs.
    if (typeof window.mediaViewer !== 'undefined' && window.mediaViewer) {
        try { window.mediaViewer.pauseAll(); } catch (e) {}
        try { window.mediaViewer.closeAll(); } catch (e) {}
    }
    // Tear down all sandboxed filetype viewer iframes.
    if (typeof window.viewerHost !== 'undefined' && window.viewerHost) {
        try { window.viewerHost.closeAll(); } catch (e) {}
    }
}

// --- AST_EXPORTS_START ---
window.closeTabNoConfirm = closeTabNoConfirm;
window.disposeWorkspaceModels = disposeWorkspaceModels;
// --- AST_EXPORTS_END ---

// --- currentAccent.js ---
function currentAccent() {
    const hex = normalizeHex(AppConfig.get('accent-color', DEFAULT_ACCENT));
    return hex || DEFAULT_ACCENT;
}

// --- AST_EXPORTS_START ---
window.currentAccent = currentAccent;
// --- AST_EXPORTS_END ---

// --- getDuoSwitch.js ---
// Handles both the legacy `.tri-switch.duo-switch` markup and the settings
// kit's `.s-switch` button (aria-checked / .s-switch--on).
function getDuoSwitch(el) {
    if (!el) return false;
    if (el.classList && el.classList.contains('s-switch')) {
        return el.getAttribute('aria-checked') === 'true' || el.classList.contains('s-switch--on');
    }
    const onBtn = el.querySelector('[data-val="on"]');
    return !!(onBtn && onBtn.classList.contains('active'));
}

// --- AST_EXPORTS_START ---
window.getDuoSwitch = getDuoSwitch;
// --- AST_EXPORTS_END ---

// --- getOrCreateModel.js ---
// [AST_MERGED]: ./js/monaco.js


function setModelFromDisk(fp, model, content, opts) {
    if (!state.fileBase) state.fileBase = new Map();
    // Only record a disk base when the content is known to come from a successful
    // read/write. Callers passing an unconfirmed "" (e.g. the legacy fail-silent
    // read contract) must not clobber fileBase/model with a phantom empty file.
    const confirmed = !(opts && opts.unconfirmed === true);
    if (content !== undefined && confirmed) {
        state.fileBase.set(fp, content);
        if (model && model.getValue() !== content) {
            withDirtyTrackingSuppressed(() => model.setValue(content));
        }
    }
}

async function confirmNoExternalChange(fp, base) {
    if (base === undefined) return true;
    if (typeof isVirtualAgentFile === 'function' && isVirtualAgentFile(fp)) return true;
    if (typeof isToolFilePath === 'function' && isToolFilePath(fp)) return true;
    if (typeof isAttachmentPath === 'function' && isAttachmentPath(fp)) return true;
    const disk = await readFileContent(fp, { fromDisk: true });
    if (disk === base) return true;
    return await confirmDialog(
        `“${fp}” was changed outside this editor (another window, tool, or device) since you opened it. Overwrite it with your version?`,
        { confirmLabel: 'Overwrite', danger: true }
    );
}

function getOrCreateModel(filepath, content, opts) {
    if (!MONACO || !MONACO.editor || typeof MONACO.editor.createModel !== 'function') {
        throw new Error('Monaco editor is not initialized');
    }
    const uri = MONACO.Uri.parse(`inmemory://agent2/${encodeURIComponent(filepath)}`);
    let model = monacoModels.get(filepath) || MONACO.editor.getModel(uri);
    if (model && model.isDisposed && model.isDisposed()) {
        // Stale disposed model (map or service desync): drop it before
        // createModel, which throws on a disposed model with the same URI.
        monacoModels.delete(filepath);
        model = null;
    }

    if (model) {
        if (content !== undefined && !isFileDirty(filepath)) {
            setModelFromDisk(filepath, model, content, opts);
        }
    } else {
        // createModel throws "A model with the same URI already exists" if the
        // service still holds a model for this URI that our map lost track of.
        const existingByUri = MONACO.editor.getModel(uri);
        if (existingByUri) {
            model = existingByUri;
            if (content !== undefined && !isFileDirty(filepath)) {
                setModelFromDisk(filepath, model, content, opts);
            }
        } else {
            model = MONACO.editor.createModel(content || '', langOf(filepath), uri);
        }
        if (content !== undefined && !(opts && opts.unconfirmed === true)) {
            if (!state.fileBase) state.fileBase = new Map();
            state.fileBase.set(filepath, content);
        }
    }
    monacoModels.set(filepath, model);
    return model;
}

// --- AST_EXPORTS_START ---
window.setModelFromDisk = setModelFromDisk;
window.confirmNoExternalChange = confirmNoExternalChange;
window.getOrCreateModel = getOrCreateModel;
// --- AST_EXPORTS_END ---

// --- hexToRgbTriplet.js ---
function hexToRgbTriplet(hex) {
    const h = (hex || '').replace('#', '');
    if (h.length !== 6) return '255, 122, 80';
    return parseInt(h.slice(0,2),16) + ', ' + parseInt(h.slice(2,4),16) + ', ' + parseInt(h.slice(4,6),16);
}

// --- AST_EXPORTS_START ---
window.hexToRgbTriplet = hexToRgbTriplet;
// --- AST_EXPORTS_END ---

// --- hideEditorSaveError.js ---
function hideEditorSaveError() {
    const errorEl = document.getElementById('editor-save-error');
    if (errorEl) {
        errorEl.style.display = 'none';
    }
}

// --- AST_EXPORTS_START ---
window.hideEditorSaveError = hideEditorSaveError;
// --- AST_EXPORTS_END ---

// --- imgOffsetFromCentre.js ---
// Offset of a client point from the image's untransformed centre, the space setImgZoom works in.
function imgOffsetFromCentre(clientX, clientY) {
    const r = editorImagePreview.getBoundingClientRect();
    // getBoundingClientRect reflects the current transform; its centre = untransformed centre + pan.
    const cxScreen = r.left + r.width / 2;
    const cyScreen = r.top + r.height / 2;
    return { x: clientX - (cxScreen - imgPanX), y: clientY - (cyScreen - imgPanY) };
}

// --- AST_EXPORTS_START ---
window.imgOffsetFromCentre = imgOffsetFromCentre;
// --- AST_EXPORTS_END ---

// --- imgZoomBy.js ---
function imgZoomBy(delta, cx = 0, cy = 0) {
    setImgZoom(imgZoom + (delta > 0 ? IMG_ZOOM_STEP_PCT / 100 : -IMG_ZOOM_STEP_PCT / 100), true, cx, cy);
}

// --- AST_EXPORTS_START ---
window.imgZoomBy = imgZoomBy;
// --- AST_EXPORTS_END ---

// --- initDuoSwitch.js ---
function initDuoSwitch(id, onChange) {
    const el = document.getElementById(id);
    if (!el) return;
    el.addEventListener('click', e => {
        if (el.classList && el.classList.contains('s-switch')) {
            const isOn = !getDuoSwitch(el);
            setDuoSwitch(el, isOn);
            onChange(isOn);
            return;
        }
        const btn = e.target.closest('[data-val]');
        if (!btn) return;
        const isOn = btn.dataset.val === 'on';
        if (getDuoSwitch(el) === isOn) return;
        setDuoSwitch(el, isOn);
        onChange(isOn);
    });
}

// --- AST_EXPORTS_START ---
window.initDuoSwitch = initDuoSwitch;
// --- AST_EXPORTS_END ---

// --- isFileDirty.js ---
function isFileDirty(filepath) {
    return state.dirtyFiles.has(filepath);
}

// --- AST_EXPORTS_START ---
window.isFileDirty = isFileDirty;
// --- AST_EXPORTS_END ---

// --- markFileDirty.js ---
function markFileDirty(filepath) {
    if (!state.dirtyFiles.has(filepath)) {
        state.dirtyFiles.add(filepath);
        renderTabs();
    }
    if (state.currentEditorPath === filepath) {
        state.isEditorDirty = true;
        const saveBtn = typeof btnDocSave !== 'undefined' && btnDocSave ? btnDocSave : document.getElementById('btn-doc-save');
        const dirtyEl = typeof docBarDirty !== 'undefined' && docBarDirty ? docBarDirty : document.getElementById('doc-bar-dirty');
        if (saveBtn) saveBtn.classList.add('dirty');
        if (dirtyEl) dirtyEl.style.display = '';
        hideEditorSaveError();
    }
}

// --- AST_EXPORTS_START ---
window.markFileDirty = markFileDirty;
// --- AST_EXPORTS_END ---

// --- normalizeHex.js ---
function normalizeHex(v) {
    if (typeof v !== 'string') return null;
    let s = v.trim();
    if (s[0] === '#') s = s.slice(1);
    if (/^[0-9a-f]{3}$/i.test(s)) {
        s = s[0]+s[0]+s[1]+s[1]+s[2]+s[2];
    }
    if (/^[0-9a-f]{6}$/i.test(s)) return '#' + s.toLowerCase();
    return null;
}

// --- AST_EXPORTS_START ---
window.normalizeHex = normalizeHex;
// --- AST_EXPORTS_END ---

// --- openAttachmentTab.js ---
async function openAttachmentTab(attachmentId) {
    const tabId = `attachment:${attachmentId}`;
    if (!state.openTabs.includes(tabId)) state.openTabs.push(tabId);
    await switchTab(tabId);
}

// --- AST_EXPORTS_START ---
window.openAttachmentTab = openAttachmentTab;
// --- AST_EXPORTS_END ---

// --- openFileTab.js ---
async function openFileTab(filepath, opts = {}) {
    const added = !state.openTabs.includes(filepath);
    if (added) {
        state.openTabs.push(filepath);
    }
    try {
        await switchTab(filepath, opts);
    } catch (e) {
        // Roll back the tab chip so a failed open does not leave a blank tab.
        if (added) state.openTabs = state.openTabs.filter((t) => t !== filepath);
        throw e;
    }
}

// --- AST_EXPORTS_START ---
window.openFileTab = openFileTab;
// --- AST_EXPORTS_END ---

// --- openFileInCurrentTab.js ---
// Replace the active normal workspace file tab with `filepath` in place
// (used by [[wiki]] links in the Markdown preview) instead of adding a tab.
// Falls back to openFileTab() when the active tab is chat, subagent, diff,
// attachment, a virtual "render:" entry, or anything not clearly replaceable.
async function openFileInCurrentTab(filepath, opts = {}) {
    const target = typeof filepath === 'string' ? filepath.trim() : '';
    if (!target) return;
    const current = state.activeTab;
    const isReplaceableFileTab = (t) => typeof t === 'string' && !!t
        && t !== 'chat' && !isSubagentTab(t) && !t.startsWith('render:')
        && !t.startsWith('attachment:');
    if (!isReplaceableFileTab(current)) {
        await openFileTab(target, opts);
        return;
    }
    const idx = state.openTabs.indexOf(current);

    // Already open: drop the current entry and activate the existing tab
    // (never duplicate). No dirty prompt is needed — nothing is lost.
    if (state.openTabs.includes(target)) {
        if (idx !== -1) state.openTabs.splice(idx, 1);
        releaseTabResources(current);
        if (monacoEditor && typeof monacoEditor.getModel === 'function'
            && monacoEditor.getModel() === monacoModels.get(current)) {
            try { monacoEditor.setModel(null); } catch (_) {}
        }
        // Keep the current tab's Monaco model alive here; the target either
        // reuses or ignores it, and disposal happens only via closeTabNoConfirm.
        await switchTab(target, { ...opts });
        return;
    }

    // Same file: just re-navigate / re-render it.
    if (target === current) {
        await switchTab(target, { ...opts, force: true });
        return;
    }

    // Dirty-file gate BEFORE any teardown: cancel leaves the tab untouched.
    const proceed = await confirmDiscardOrSave(current);
    if (!proceed) return;

    if (idx !== -1) {
        state.openTabs[idx] = target;
    } else {
        state.openTabs.push(target);
        state.openTabs = state.openTabs.filter(t => t !== current);
    }
    try {
        // Detach the old editor first so its Monaco model is not the editor's
        // active model when the switch (and later disposal) runs.
        if (monacoEditor && typeof monacoEditor.getModel === 'function'
            && monacoEditor.getModel() === monacoModels.get(current)) {
            try { monacoEditor.setModel(null); } catch (_) {}
        }
        await switchTab(target, { ...opts });
    } catch (err) {
        // Transactional: restore the previous tab entry on failure.
        const newIdx = state.openTabs.indexOf(target);
        if (newIdx !== -1) state.openTabs.splice(newIdx, 1);
        if (idx !== -1) state.openTabs.splice(idx, 0, current);
        else if (!state.openTabs.includes(current)) state.openTabs.push(current);
        await switchTab(current, {}).catch(() => {});
        throw err;
    }
    releaseTabResources(current);
    if (current !== 'chat' && monacoModels.get(current)) {
        try { monacoModels.get(current).dispose(); } catch (_) {}
        monacoModels.delete(current);
        if (state.fileBase) state.fileBase.delete(current);
    }
}

// --- AST_EXPORTS_START ---
window.openFileInCurrentTab = openFileInCurrentTab;
// --- AST_EXPORTS_END ---

// --- persistTabState.js ---
// Persist only the open-tab layout. saveSession() bails out when there is no new chat
// content, so tab opens/closes/switches were never written and closed tabs came back.
function persistTabState() {
    const id = state.activeSessionId;
    if (!id || deletedSessionIds.has(id) || !state.sessions[id]) return Promise.resolve(null);
    const persistableTabs = state.openTabs.filter(t => !isSubagentTab(t));
    const persistableActiveTab = isSubagentTab(state.activeTab) ? 'chat' : state.activeTab;
    const cleanViewModes = {};
    if (state.tabViewModes) {
        for (const [k, v] of Object.entries(state.tabViewModes)) {
            if (!isSubagentTab(k) && persistableTabs.includes(k) && (v === 'edit' || v === 'render')) {
                cleanViewModes[k] = v;
            }
        }
    }
    state.sessions[id].openTabs = persistableTabs;
    state.sessions[id].activeTab = persistableActiveTab;
    state.sessions[id].tabViewModes = cleanViewModes;
    return patchSessionRecordInDB(getWorkspaceSessionKey(), id, {
        openTabs: state.sessions[id].openTabs,
        activeTab: state.sessions[id].activeTab,
        tabViewModes: state.sessions[id].tabViewModes
    });
}

// --- AST_EXPORTS_START ---
window.persistTabState = persistTabState;
// --- AST_EXPORTS_END ---

// --- renderAccentSwatches.js ---
function renderAccentSwatches() {
    const wrap = document.getElementById('settings-accent-swatches');
    if (!wrap) return;
    if (accentSwatchesBuilt) {
        // Never rebuild the DOM while the native color picker may be open —
        // rebuilding destroys/recreates the input mid-interaction and closes it.
        updateAccentActiveState();
        return;
    }
    const cur = currentAccent().toLowerCase();
    ACCENT_PRESETS.forEach(p => {
        const btn = document.createElement('button');
        btn.className = 'accent-swatch' + (p.hex.toLowerCase() === cur ? ' active' : '');
        btn.style.setProperty('--sw', p.hex);
        btn.title = p.name;
        btn.setAttribute('data-hex', p.hex);
        btn.addEventListener('click', () => setAccent(p.hex));
        wrap.appendChild(btn);
    });
    const custom = document.createElement('input');
    custom.type = 'color';
    custom.className = 'accent-custom' + (ACCENT_PRESETS.every(p => p.hex.toLowerCase() !== cur) ? ' active' : '');
    custom.value = currentAccent();
    custom.title = 'Custom color';
    custom.addEventListener('input', () => setAccent(custom.value));
    wrap.appendChild(custom);
    accentSwatchesBuilt = true;
}

// --- AST_EXPORTS_START ---
window.renderAccentSwatches = renderAccentSwatches;
// --- AST_EXPORTS_END ---

// --- renderTabs.js ---
function getVisibleTabsList() {
    const isSplit = document.body.classList.contains('split-view-active');
    const tabs = Array.isArray(state.openTabs) ? state.openTabs : [];
    return isSplit ? tabs.filter(t => t !== 'chat') : tabs.slice();
}

function isTabBusy(tabId) {
    if (!tabId) return false;
    if (isSubagentTab(tabId)) {
        return !!(window.subagentsCore && typeof window.subagentsCore.isSubagentRunning === 'function' && window.subagentsCore.isSubagentRunning(subagentIdFromTab(tabId)));
    }
    if (tabId === 'chat') {
        const activeGen = typeof getGenState === 'function' ? getGenState(state.activeSessionId) : null;
        if (activeGen && (activeGen.isRunning || activeGen.compressionInFlight || activeGen.retryStatusActive)) {
            return true;
        }
        return !!(typeof isAnySessionRunning === 'function' && isAnySessionRunning());
    }
    return !!(window.viewerHost && typeof window.viewerHost.isBusy === 'function' && window.viewerHost.isBusy(tabId));
}

function updateTabBusyStates() {
    if (typeof tabsListContainer !== 'undefined' && tabsListContainer) {
        Array.from(tabsListContainer.children).forEach(el => {
            const tid = el.getAttribute('data-tab-id');
            if (!tid) return;
            el.classList.toggle('is-busy', isTabBusy(tid));
        });
    }

    const overflowMenu = typeof tabsOverflowMenu !== 'undefined' && tabsOverflowMenu
        ? tabsOverflowMenu
        : document.getElementById('tabs-overflow-menu');
    if (overflowMenu && overflowMenu.style.display === 'block') {
        overflowMenu.querySelectorAll('.tabs-overflow-item[data-tab-id]').forEach(row => {
            const tid = row.getAttribute('data-tab-id');
            if (tid) row.classList.toggle('is-busy', isTabBusy(tid));
        });
    }

    const overflowBtn = typeof btnTabsOverflow !== 'undefined' && btnTabsOverflow
        ? btnTabsOverflow
        : document.getElementById('btn-tabs-overflow');
    if (overflowBtn) {
        const hasBusyOffscreen = getVisibleTabsList().some(tid => isTabBusy(tid) && isTabClippedInStrip(tid));
        overflowBtn.classList.toggle('has-busy-overflow', hasBusyOffscreen);
    }
}

function describeTabEntry(tabId) {
    if (tabId === 'chat') {
        return { icon: 'chat', color: '', label: 'chat', sublabel: '', title: 'Chat', closable: false, isDirty: false };
    }
    if (isSubagentTab(tabId)) {
        const saId = subagentIdFromTab(tabId);
        const sa = window.subagentsCore?.getSubagent?.(saId);
        const isResearch = sa?.profile === 'research';
        const label = sa ? `${sa.profile} #${sa.seq}` : saId;
        const rawTask = sa ? (sa.rationale || sa.task || '') : '';
        const shortTask = rawTask.length > 60 ? rawTask.slice(0, 57) + '…' : rawTask;
        return {
            icon: isResearch ? 'travel_explore' : 'account_tree',
            color: isResearch ? 'var(--purple, #c678dd)' : 'var(--primary)',
            label,
            sublabel: shortTask || (sa ? sa.status : 'Subagent'),
            title: rawTask ? `${label}: ${rawTask}` : label,
            closable: true,
            isDirty: false
        };
    }
    if (tabId.startsWith('filediff:')) {
        const rest = tabId.replace('filediff:', '');
        const parts = rest.split('::');
        const fp = parts[0];
        const isCheckpointDiff = parts.length === 3;
        const fname = fp.split('/').pop();
        const dir = fp.includes('/') ? fp.slice(0, fp.lastIndexOf('/')) : '';
        const prefix = isCheckpointDiff ? 'history' : 'changes';
        return {
            icon: isCheckpointDiff ? 'schedule' : 'difference',
            color: 'var(--primary)',
            label: `${prefix}: ${fname}`,
            sublabel: dir,
            title: isCheckpointDiff ? `Checkpoint diff for ${fp}` : `Changes diff for ${fp}`,
            closable: true,
            isDirty: false
        };
    }
    if (tabId.startsWith('attachment:')) {
        const attId = tabId.replace('attachment:', '');
        let att = state.attachmentStore[attId];
        if (!att) {
            const imgEl = document.querySelector(`[data-attachment-id="${attId}"] img`);
            if (imgEl) {
                att = { name: imgEl.alt || 'Attachment', dataUrl: imgEl.src, type: 'image', attachmentId: attId };
                state.attachmentStore[attId] = att;
            }
        }
        const isImg = att?.type === 'image';
        return {
            icon: isImg ? 'image' : 'description',
            color: isImg ? 'var(--green)' : 'var(--yellow)',
            label: att?.name || 'attachment',
            sublabel: 'Attachment',
            title: att?.name || 'Pasted attachment',
            closable: true,
            isDirty: false
        };
    }
    const vInfo = getFileVisualInfo(tabId);
    const isDirty = isFileDirty(tabId);
    const fname = tabId.split('/').pop();
    const dir = tabId.includes('/') ? tabId.slice(0, tabId.lastIndexOf('/')) : '';
    return {
        icon: vInfo.icon,
        color: vInfo.color,
        label: fname,
        sublabel: dir,
        title: isDirty ? `${tabId} (unsaved changes)` : tabId,
        closable: true,
        isDirty
    };
}

function isTabClippedInStrip(tabId) {
    if (!tabsListContainer) return false;
    const stripRect = tabsListContainer.getBoundingClientRect();
    if (!stripRect.width) return false;
    const el = Array.from(tabsListContainer.children).find(c => c.getAttribute('data-tab-id') === tabId);
    if (!el) return false;
    const r = el.getBoundingClientRect();
    return r.left < stripRect.left + 4 || r.right > stripRect.right - 4;
}

function scrollActiveTabIntoView() {
    if (!tabsListContainer || !state.activeTab) return;
    const activeEl = Array.from(tabsListContainer.children).find(c => c.getAttribute('data-tab-id') === state.activeTab);
    if (activeEl && typeof activeEl.scrollIntoView === 'function') {
        activeEl.scrollIntoView({ inline: 'nearest', block: 'nearest' });
    }
    updateTabsOverflowState();
}

function updateTabsOverflowState() {
    if (!tabsListContainer) return;
    const visibleTabs = getVisibleTabsList();
    const overflowBtn = typeof btnTabsOverflow !== 'undefined' && btnTabsOverflow ? btnTabsOverflow : document.getElementById('btn-tabs-overflow');
    const countEl = typeof tabsOverflowCount !== 'undefined' && tabsOverflowCount ? tabsOverflowCount : document.getElementById('tabs-overflow-count');

    const maxScroll = Math.max(0, tabsListContainer.scrollWidth - tabsListContainer.clientWidth);
    const isOverflowing = maxScroll > 2;
    const canScrollLeft = isOverflowing && tabsListContainer.scrollLeft > 2;
    const canScrollRight = isOverflowing && tabsListContainer.scrollLeft < maxScroll - 2;

    tabsListContainer.classList.toggle('can-scroll-left', canScrollLeft);
    tabsListContainer.classList.toggle('can-scroll-right', canScrollRight);

    if (overflowBtn) {
        const showBtn = visibleTabs.length > 1;
        overflowBtn.style.display = showBtn ? 'inline-flex' : 'none';
        overflowBtn.classList.toggle('has-overflow', isOverflowing);
        const hasBusyOffscreen = visibleTabs.some(tid => isTabBusy(tid) && isTabClippedInStrip(tid));
        overflowBtn.classList.toggle('has-busy-overflow', hasBusyOffscreen);
        overflowBtn.title = isOverflowing
            ? `${visibleTabs.length} open tabs (some scrolled off-screen)`
            : `${visibleTabs.length} open tabs`;
        if (countEl) {
            countEl.textContent = String(visibleTabs.length);
        }
    }
}

function closeTabsOverflowMenu() {
    const menu = typeof tabsOverflowMenu !== 'undefined' && tabsOverflowMenu ? tabsOverflowMenu : document.getElementById('tabs-overflow-menu');
    const btn = typeof btnTabsOverflow !== 'undefined' && btnTabsOverflow ? btnTabsOverflow : document.getElementById('btn-tabs-overflow');
    if (menu) menu.style.display = 'none';
    if (btn) {
        btn.classList.remove('active');
        btn.setAttribute('aria-expanded', 'false');
    }
}

function renderTabsOverflowMenu() {
    const menu = typeof tabsOverflowMenu !== 'undefined' && tabsOverflowMenu ? tabsOverflowMenu : document.getElementById('tabs-overflow-menu');
    if (!menu) return;
    const visibleTabs = getVisibleTabsList();
    menu.innerHTML = '';

    const header = document.createElement('div');
    header.className = 'tabs-overflow-header';

    const title = document.createElement('span');
    title.className = 'tabs-overflow-title';
    title.textContent = `Open Tabs (${visibleTabs.length})`;
    header.appendChild(title);

    const otherClosable = visibleTabs.filter(t => t !== 'chat' && t !== state.activeTab);
    if (otherClosable.length > 0) {
        const closeOthersBtn = document.createElement('button');
        closeOthersBtn.type = 'button';
        closeOthersBtn.className = 'tabs-overflow-close-others';
        closeOthersBtn.textContent = 'Close others';
        closeOthersBtn.title = 'Close all other tabs';
        closeOthersBtn.addEventListener('click', async (e) => {
            e.stopPropagation();
            closeTabsOverflowMenu();
            for (const tid of otherClosable) {
                await closeTab(tid);
            }
        });
        header.appendChild(closeOthersBtn);
    }
    menu.appendChild(header);

    const list = document.createElement('div');
    list.className = 'tabs-overflow-list';

    visibleTabs.forEach(tabId => {
        const meta = describeTabEntry(tabId);
        const isActive = tabId === state.activeTab;
        const isClipped = isTabClippedInStrip(tabId);

        const row = document.createElement('div');
        const isBusy = isTabBusy(tabId);
        row.className = `tabs-overflow-item ${isActive ? 'active' : ''} ${isClipped ? 'offscreen' : ''} ${isBusy ? 'is-busy' : ''}`;
        row.setAttribute('data-tab-id', tabId);
        row.setAttribute('role', 'menuitem');
        row.title = meta.title;

        const iconSpan = document.createElement('span');
        iconSpan.className = 'icon tabs-overflow-item-icon';
        iconSpan.style.color = meta.color || '';
        iconSpan.textContent = meta.icon;
        row.appendChild(iconSpan);

        const textWrap = document.createElement('div');
        textWrap.className = 'tabs-overflow-item-text';

        const nameSpan = document.createElement('span');
        nameSpan.className = 'tabs-overflow-item-name';
        nameSpan.textContent = meta.label;
        textWrap.appendChild(nameSpan);

        if (meta.sublabel) {
            const pathSpan = document.createElement('span');
            pathSpan.className = 'tabs-overflow-item-path';
            pathSpan.textContent = meta.sublabel;
            textWrap.appendChild(pathSpan);
        }
        row.appendChild(textWrap);

        if (meta.isDirty) {
            const dirtyDot = document.createElement('span');
            dirtyDot.className = 'tab-dirty-dot';
            dirtyDot.title = 'Unsaved changes';
            row.appendChild(dirtyDot);
        }

        if (meta.closable) {
            const closeBtn = document.createElement('button');
            closeBtn.type = 'button';
            closeBtn.className = 'tabs-overflow-item-close icon-btn';
            closeBtn.title = 'Close tab';
            closeBtn.innerHTML = '<span class="icon" style="font-size:13px;">close</span>';
            closeBtn.addEventListener('click', async (e) => {
                e.stopPropagation();
                await closeTab(tabId);
                if (getVisibleTabsList().length <= 1) {
                    closeTabsOverflowMenu();
                } else {
                    renderTabsOverflowMenu();
                }
            });
            row.appendChild(closeBtn);
        }

        row.addEventListener('click', async () => {
            closeTabsOverflowMenu();
            await switchTab(tabId);
        });

        list.appendChild(row);
    });

    menu.appendChild(list);
}

function toggleTabsOverflowMenu(forceShow) {
    const menu = typeof tabsOverflowMenu !== 'undefined' && tabsOverflowMenu ? tabsOverflowMenu : document.getElementById('tabs-overflow-menu');
    const btn = typeof btnTabsOverflow !== 'undefined' && btnTabsOverflow ? btnTabsOverflow : document.getElementById('btn-tabs-overflow');
    if (!menu || !btn) return;
    const isOpen = menu.style.display === 'block';
    const nextOpen = forceShow !== undefined ? !!forceShow : !isOpen;
    if (!nextOpen) {
        closeTabsOverflowMenu();
        return;
    }
    renderTabsOverflowMenu();
    menu.style.display = 'block';
    btn.classList.add('active');
    btn.setAttribute('aria-expanded', 'true');

    const btnRect = btn.getBoundingClientRect();
    const menuWidth = menu.offsetWidth || 260;
    const left = Math.max(8, Math.min(btnRect.right - menuWidth, window.innerWidth - menuWidth - 8));
    menu.style.top = `${Math.round(btnRect.bottom + 6)}px`;
    menu.style.left = `${Math.round(left)}px`;
}

function renderTabs() {
    tabsListContainer.innerHTML = '';
    state.openTabs.forEach(tabId => {
        const tab = document.createElement('div');
        tab.setAttribute('data-tab-id', tabId);
        const isFileDiff = tabId.startsWith('filediff:');
        const isAttachment = tabId.startsWith('attachment:');
        const isSubagent = isSubagentTab(tabId);
        const isPlan = tabId === PLAN_FILE;
        const isBusy = isTabBusy(tabId);
        tab.className = `editor-tab ${isFileDiff ? 'diff-tab' : ''} ${isSubagent ? 'subagent-tab' : ''} ${isPlan ? 'plan-tab' : ''} ${state.activeTab === tabId ? 'active' : ''} ${isBusy ? 'is-busy' : ''}`;

        if (tabId === 'chat') {
            tab.innerHTML = `<span class="icon" style="font-size: 13px;">chat</span><span class="tab-label">chat</span>`;
            tab.addEventListener('click', () => switchTab('chat'));
        } else if (isSubagent) {
            const meta = describeTabEntry(tabId);
            tab.innerHTML = `<span class="icon" style="font-size: 13px; color: ${meta.color};">${meta.icon}</span><span class="tab-label">${escapeHTML(meta.label)}</span>`;
            tab.title = meta.title;

            const closeBtn = document.createElement('span');
            closeBtn.className = 'tab-close icon';
            closeBtn.innerText = 'close';
            closeBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                closeTab(tabId);
            });
            tab.appendChild(closeBtn);
            tab.addEventListener('click', () => switchTab(tabId));
        } else if (isFileDiff) {
            const rest = tabId.replace('filediff:', '');
            const parts = rest.split('::');
            const fp = parts[0];
            const isCheckpointDiff = parts.length === 3;
            const fname = fp.split('/').pop();
            tab.innerHTML = `<span class="icon" style="font-size: 13px; color: var(--primary);">${isCheckpointDiff ? 'schedule' : 'difference'}</span><span class="tab-label">${isCheckpointDiff ? 'history' : 'changes'}: ${escapeHTML(fname)}</span>`;
            tab.title = isCheckpointDiff ? `Checkpoint diff for ${fp}` : `Changes diff for ${fp}`;

            const closeBtn = document.createElement('span');
            closeBtn.className = 'tab-close icon';
            closeBtn.innerText = 'close';
            closeBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                closeTab(tabId);
            });
            tab.appendChild(closeBtn);
            tab.addEventListener('click', () => switchTab(tabId));
        } else if (isAttachment) {
            const attId = tabId.replace('attachment:', '');
            let att = state.attachmentStore[attId];
            if (!att) {
                const imgEl = document.querySelector(`[data-attachment-id="${attId}"] img`);
                if (imgEl) {
                    att = { name: imgEl.alt || 'Attachment', dataUrl: imgEl.src, type: 'image', attachmentId: attId };
                    state.attachmentStore[attId] = att;
                }
            }
            const icon = att?.type === 'image' ? 'image' : 'description';
            const color = att?.type === 'image' ? 'var(--green)' : 'var(--yellow)';
            tab.innerHTML = `<span class="icon" style="font-size: 13px; color: ${color};">${icon}</span><span class="tab-label">${escapeHTML(att?.name || 'attachment')}</span>`;
            tab.title = att?.name || 'Pasted attachment';

            const closeBtn = document.createElement('span');
            closeBtn.className = 'tab-close icon';
            closeBtn.innerText = 'close';
            closeBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                closeTab(tabId);
            });
            tab.appendChild(closeBtn);
            tab.addEventListener('click', () => switchTab(tabId));
        } else {
            const vInfo = getFileVisualInfo(tabId);
            const isDirty = isFileDirty(tabId);
            tab.innerHTML = `<span class="icon" style="font-size: 13px; color: ${vInfo.color};">${vInfo.icon}</span><span class="tab-label">${escapeHTML(tabId.split('/').pop())}</span>`;
            tab.title = isDirty ? `${tabId} (unsaved changes)` : tabId;

            const closeBtn = document.createElement('span');
            closeBtn.className = 'tab-close icon';
            closeBtn.innerText = 'close';
            closeBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                closeTab(tabId);
            });

            if (isDirty) {
                const dot = document.createElement('span');
                dot.className = 'tab-dirty-dot';
                dot.title = 'Unsaved changes';
                tab.appendChild(dot);
                closeBtn.classList.add('has-dirty-dot');
            }

            tab.appendChild(closeBtn);
            tab.addEventListener('click', () => switchTab(tabId));
        }
        tabsListContainer.appendChild(tab);
    });

    requestAnimationFrame(() => scrollActiveTabIntoView());
}

// --- AST_EXPORTS_START ---
window.renderTabs = renderTabs;
window.isTabBusy = isTabBusy;
window.updateTabBusyStates = updateTabBusyStates;
window.updateTabsOverflowState = updateTabsOverflowState;
window.scrollActiveTabIntoView = scrollActiveTabIntoView;
window.toggleTabsOverflowMenu = toggleTabsOverflowMenu;
window.closeTabsOverflowMenu = closeTabsOverflowMenu;
// --- AST_EXPORTS_END ---

// --- resetImgView.js ---
function resetImgView(animate) {
    imgZoom = 1; imgPanX = 0; imgPanY = 0;
    applyImgTransform(animate);
}

// --- AST_EXPORTS_START ---
window.resetImgView = resetImgView;
// --- AST_EXPORTS_END ---

// --- resolveGlowColor.js ---
function resolveGlowColor(status) {
    const v = GLOW_STATUS_COLORS[status];
    if (v.startsWith('var(')) {
        return getComputedStyle(document.documentElement).getPropertyValue('--primary-rgb').trim() || '86, 182, 194';
    }
    return v;
}

// --- AST_EXPORTS_START ---
window.resolveGlowColor = resolveGlowColor;
// --- AST_EXPORTS_END ---

// --- saveDiffModifiedFile.js ---
async function saveDiffModifiedFile() {
    if (state.workspaceReloading) {
        showToast('Workspace is reloading…', 'info');
        return;
    }
    if (state.isSaving || !state.currentDiffFilepath || !monacoDiffEditor) return;
    state.isSaving = true;
    try {
        const ok = await confirmNoExternalChange(state.currentDiffFilepath, state.diffBase);
        if (!ok) {
            showToast('Save cancelled; your edits are still in the editor.', 'info');
            return;
        }
        const modEditor = monacoDiffEditor.getModifiedEditor();
        const content = modEditor.getValue();
        const isToolsConfig = state.currentDiffFilepath === (typeof TOOLS_FILE !== 'undefined' ? TOOLS_FILE : window.TOOLS_FILE) || state.currentDiffFilepath === '.agent/tools.json';
        const isViewersConfig = state.currentDiffFilepath === (typeof VIEWERS_FILE !== 'undefined' ? VIEWERS_FILE : window.VIEWERS_FILE) || state.currentDiffFilepath === '.agent/viewers.json';

        if (isToolsConfig) {
            let parsed;
            try {
                parsed = JSON.parse(content);
            } catch (jsonErr) {
                showToast(`Invalid JSON in tools.json: ${jsonErr.message}`, 'error');
                return;
            }
            if (typeof setWorkspaceToolsConfig === 'function') {
                setWorkspaceToolsConfig(parsed);
            }
            const wsKey = typeof getWorkspaceToolsKey === 'function' ? getWorkspaceToolsKey() : null;
            if (typeof saveWorkspaceToolsState === 'function') {
                saveWorkspaceToolsState(wsKey, parsed);
            }
            if (typeof rebuildToolRegistryFromFiles === 'function') {
                rebuildToolRegistryFromFiles();
            }
            if (typeof renderToolsList === 'function') {
                renderToolsList();
            }
            if (typeof refreshPermBanner === 'function') {
                refreshPermBanner();
            }
        }

        if (isViewersConfig) {
            let parsed;
            try {
                parsed = JSON.parse(content);
            } catch (jsonErr) {
                showToast(`Invalid JSON in viewers.json: ${jsonErr.message}`, 'error');
                return;
            }
            if (typeof window.setWorkspaceViewersConfig === 'function') {
                window.setWorkspaceViewersConfig(parsed);
            }
            const wsKey = typeof window.getWorkspaceViewersKey === 'function' ? window.getWorkspaceViewersKey() : null;
            if (typeof window.saveWorkspaceViewersState === 'function') {
                window.saveWorkspaceViewersState(wsKey, parsed);
            }
            if (typeof window.rebuildViewerRegistryFromFiles === 'function') {
                window.rebuildViewerRegistryFromFiles();
            }
            if (typeof window.renderViewersList === 'function') {
                window.renderViewersList();
            }
        }

        await writeDisk(state.currentDiffFilepath, content);
        state.diffBase = content;

        if (typeof isToolFilePath === 'function' && isToolFilePath(state.currentDiffFilepath)) {
            if (typeof rebuildToolRegistryFromFiles === 'function') {
                rebuildToolRegistryFromFiles();
            }
            if (typeof renderToolsList === 'function') {
                renderToolsList();
            }
        }
        if (typeof isViewerFilePath === 'function' && isViewerFilePath(state.currentDiffFilepath)) {
            const vid = typeof viewerIdFromPath === 'function' ? viewerIdFromPath(state.currentDiffFilepath) : '';
            if (vid && typeof window.persistViewerFile === 'function') {
                window.persistViewerFile(vid, content);
            }
            if (typeof window.rebuildViewerRegistryFromFiles === 'function') {
                window.rebuildViewerRegistryFromFiles();
            }
            if (vid && window.viewerHost && typeof window.viewerHost.closeByViewerId === 'function') {
                window.viewerHost.closeByViewerId(vid);
            }
            if (typeof window.renderViewersList === 'function') {
                window.renderViewersList();
            }
        } else if (window.viewerHost && typeof window.viewerHost.notifyFileChanged === 'function') {
            window.viewerHost.notifyFileChanged(state.currentDiffFilepath, 'diff-save');
        }
    } catch(e) {
        showToast(`Diff save error: ${e.message}`, 'error');
    } finally {
        state.isSaving = false;
    }
}

// --- AST_EXPORTS_START ---
window.saveDiffModifiedFile = saveDiffModifiedFile;
// --- AST_EXPORTS_END ---

// --- saveEditorFile.js ---
async function saveEditorFile() {
    if (state.workspaceReloading) {
        showToast('Workspace is reloading…', 'info');
        return;
    }
    if (state.isSaving || !state.currentEditorPath || !monacoEditor) return;
    const saveBtn = typeof btnDocSave !== 'undefined' && btnDocSave ? btnDocSave : document.getElementById('btn-doc-save');
    state.isSaving = true;
    if (saveBtn) saveBtn.style.opacity = '0.6';
    hideEditorSaveError();

    try {
        const activeMeta = _tabDocMetaCache.get(state.currentEditorPath);
        if (activeMeta && activeMeta.kind === 'filetype') {
            // Binary filetype viewer handles its own save via RPC writeFile.
            if (window.viewerHost && typeof window.viewerHost.triggerAction === 'function') {
                window.viewerHost.triggerAction(state.currentEditorPath, '__save');
            }
            return;
        }
        const base = state.fileBase ? state.fileBase.get(state.currentEditorPath) : undefined;
        const ok = await confirmNoExternalChange(state.currentEditorPath, base);
        if (!ok) {
            showToast('Save cancelled; your edits are still in the editor.', 'info');
            return;
        }
        const content = monacoEditor.getValue();
        const isToolsConfig = state.currentEditorPath === (typeof TOOLS_FILE !== 'undefined' ? TOOLS_FILE : window.TOOLS_FILE) || state.currentEditorPath === '.agent/tools.json';
        const isViewersConfig = state.currentEditorPath === (typeof VIEWERS_FILE !== 'undefined' ? VIEWERS_FILE : window.VIEWERS_FILE) || state.currentEditorPath === '.agent/viewers.json';

        if (isToolsConfig) {
            let parsed;
            try {
                parsed = JSON.parse(content);
            } catch (jsonErr) {
                showEditorSaveError(`Invalid JSON in tools.json: ${jsonErr.message}`);
                return;
            }
            if (typeof setWorkspaceToolsConfig === 'function') {
                setWorkspaceToolsConfig(parsed);
            }
            const wsKey = typeof getWorkspaceToolsKey === 'function' ? getWorkspaceToolsKey() : null;
            if (typeof saveWorkspaceToolsState === 'function') {
                saveWorkspaceToolsState(wsKey, parsed);
            }
            if (typeof rebuildToolRegistryFromFiles === 'function') {
                rebuildToolRegistryFromFiles();
            }
            if (typeof renderToolsList === 'function') {
                renderToolsList();
            }
            if (typeof refreshPermBanner === 'function') {
                refreshPermBanner();
            }
        }

        if (isViewersConfig) {
            let parsed;
            try {
                parsed = JSON.parse(content);
            } catch (jsonErr) {
                showEditorSaveError(`Invalid JSON in viewers.json: ${jsonErr.message}`);
                return;
            }
            if (typeof window.setWorkspaceViewersConfig === 'function') {
                window.setWorkspaceViewersConfig(parsed);
            }
            const wsKey = typeof window.getWorkspaceViewersKey === 'function' ? window.getWorkspaceViewersKey() : null;
            if (typeof window.saveWorkspaceViewersState === 'function') {
                window.saveWorkspaceViewersState(wsKey, parsed);
            }
            if (typeof window.rebuildViewerRegistryFromFiles === 'function') {
                window.rebuildViewerRegistryFromFiles();
            }
            if (typeof window.renderViewersList === 'function') {
                window.renderViewersList();
            }
        }

        const res = await writeDisk(state.currentEditorPath, content);
        const saveFailed = res && res.output && res.output.startsWith('ERROR:');

        if (saveFailed) {
            showEditorSaveError(res.output);
            return;
        }

        if (typeof isToolFilePath === 'function' && isToolFilePath(state.currentEditorPath)) {
            if (typeof rebuildToolRegistryFromFiles === 'function') {
                rebuildToolRegistryFromFiles();
            }
            if (typeof renderToolsList === 'function') {
                renderToolsList();
            }
        }

        if (typeof isViewerFilePath === 'function' && isViewerFilePath(state.currentEditorPath)) {
            const vid = typeof viewerIdFromPath === 'function' ? viewerIdFromPath(state.currentEditorPath) : '';
            if (vid && typeof window.persistViewerFile === 'function') {
                window.persistViewerFile(vid, content);
            }
            if (typeof window.rebuildViewerRegistryFromFiles === 'function') {
                window.rebuildViewerRegistryFromFiles();
            }
            if (vid && window.viewerHost && typeof window.viewerHost.closeByViewerId === 'function') {
                window.viewerHost.closeByViewerId(vid);
            }
            if (typeof window.renderViewersList === 'function') {
                window.renderViewersList();
            }
            if (typeof window.renderExplorerTree === 'function') {
                window.renderExplorerTree();
            }
        }

        clearFileDirty(state.currentEditorPath);

        if (state.editorViewMode === 'render' || state.editorViewMode === 'preview') {
            const renderer = getDocumentRenderer(state.currentEditorPath);
            if (renderer && typeof renderer.render === 'function') {
                await renderer.render(state.currentEditorPath, content);
            }
        } else if (window.viewerHost && typeof window.viewerHost.notifyFileChanged === 'function') {
            window.viewerHost.notifyFileChanged(state.currentEditorPath, 'save');
        }

        const saveIcon = saveBtn ? saveBtn.querySelector('.icon') : null;
        if (saveIcon) {
            saveIcon.innerText = 'check';
            saveIcon.style.color = 'var(--green)';
            setTimeout(() => {
                saveIcon.innerText = 'save';
                saveIcon.style.color = '';
            }, 1200);
        }

    } catch(err) {
        showToast(`Save error: ${err.message}. Your changes are preserved.`, 'error');
    } finally {
        state.isSaving = false;
        if (saveBtn) saveBtn.style.opacity = '1';
    }
}

// --- AST_EXPORTS_START ---
window.saveEditorFile = saveEditorFile;
// --- AST_EXPORTS_END ---

// --- saveFileAs.js ---
// Save As (Ctrl+Shift+S): writes the current editor contents (including unsaved edits) to a new
// workspace path and opens it in a new tab. The original file and its tab are left untouched.
async function saveFileAs() {
    if (state.isSavingAs || state.isSaving) return;

    let srcPath = null, content = null, isDiff = false;
    if (state.activeTab && state.activeTab.startsWith('filediff:') && state.currentDiffFilepath && monacoDiffEditor) {
        srcPath = state.currentDiffFilepath;
        content = monacoDiffEditor.getModifiedEditor().getValue();
        isDiff = true;
    } else if (state.activeTab && state.activeTab === state.currentEditorPath && monacoEditor) {
        // Only a real text tab: the editor's current model must belong to this path
        // (binary/image tabs keep a stale model from the previously opened file).
        const model = monacoModels.get(state.currentEditorPath);
        if (model && monacoEditor.getModel() === model) {
            srcPath = state.currentEditorPath;
            content = model.getValue();
        }
    }
    if (srcPath === null) return;

    state.isSavingAs = true;
    try {
        let target = null;
        let initial = srcPath;
        while (true) {
            const raw = await promptDialog('Save As\n\nPath relative to the workspace root:', initial, {
                confirmLabel: 'Save',
                validate: (v) => normalizeSaveAsPath(v).error || null,
            });
            if (raw === null) return; // cancelled
            target = normalizeSaveAsPath(raw).path;

            if (target === srcPath) {
                // Same path: behaves like a normal save.
                state.isSavingAs = false;
                await (isDiff ? saveDiffModifiedFile() : saveEditorFile());
                return;
            }

            const exists = (await fileExistsOnDisk(target)) || registry.files[target] !== undefined;
            if (exists) {
                const note = isFileDirty(target) ? ' Its open tab has unsaved changes that will be lost.' : '';
                const ok = await confirmDialog(`"${target}" already exists. Replace it?${note}`, { confirmLabel: 'Replace', danger: true });
                if (!ok) { initial = raw; continue; } // back to the path prompt
            }
            break;
        }

        const parent = target.split('/').slice(0, -1).join('/');
        if (parent && !(await workspaceDirExists(parent))) {
            const r = await fs.mkdir(parent, { mode: 'ui' });
            if (r && r.error) { showToast(r.error, 'error'); return; }
        }

        const res = await writeDisk(target, content);
        if ((res && res.output && res.output.startsWith('ERROR:')) || registry.files[target] !== content) {
            showToast(`Could not save as ${target}`, 'error');
            return;
        }

        const inheritedViewMode = (state.tabViewModes && state.tabViewModes[srcPath] && getDocumentRenderer(target))
            ? state.tabViewModes[srcPath]
            : undefined;
        await openFileTab(target, inheritedViewMode ? { viewMode: inheritedViewMode } : {});
        await syncWorkspace(false);
    } catch (err) {
        showToast(`Save As failed: ${err.message}`, 'error');
    } finally {
        state.isSavingAs = false;
    }
}

// --- AST_EXPORTS_START ---
window.saveFileAs = saveFileAs;
// --- AST_EXPORTS_END ---

// --- setAccent.js ---
function setAccent(hex) {
    const norm = normalizeHex(hex);
    if (!norm) return;
    AppConfig.set('accent-color', norm);
    updateAccentActiveState();
    applyTheme();
}

// --- AST_EXPORTS_START ---
window.setAccent = setAccent;
// --- AST_EXPORTS_END ---

// --- setDuoSwitch.js ---
function setDuoSwitch(el, isOn) {
    if (!el) return;
    if (el.classList && el.classList.contains('s-switch')) {
        el.setAttribute('aria-checked', String(!!isOn));
        el.classList.toggle('s-switch--on', !!isOn);
        return;
    }
    el.querySelectorAll('[data-val]').forEach(btn => {
        const val = btn.dataset.val;
        const active = (val === 'on') === !!isOn;
        btn.className = `tri-btn ${val} ${active ? 'active ' + val : ''}`;
    });
}

// --- AST_EXPORTS_START ---
window.setDuoSwitch = setDuoSwitch;
// --- AST_EXPORTS_END ---

// --- setEditorSubView.js ---
function setEditorSubView(mode, opts = {}) {
    const normalizedMode = mode === 'preview' ? 'render' : mode;
    const filepath = opts.filepath || state.currentEditorPath;
    const renderer = getDocumentRenderer(filepath);
    const resolvedMode = (normalizedMode === 'render' && renderer) ? 'render' : 'edit';

    state.tabViewModes = state.tabViewModes || {};
    let modeChanged = false;
    if (filepath) {
        if (renderer) {
            modeChanged = state.tabViewModes[filepath] !== resolvedMode;
            state.tabViewModes[filepath] = resolvedMode;
        } else {
            delete state.tabViewModes[filepath];
        }
    }
    state.editorViewMode = resolvedMode;

    const editBtn = typeof btnDocEdit !== 'undefined' && btnDocEdit ? btnDocEdit : document.getElementById('btn-doc-edit');
    const renderBtn = typeof btnDocRender !== 'undefined' && btnDocRender ? btnDocRender : document.getElementById('btn-doc-render');
    if (editBtn) {
        editBtn.classList.toggle('active', resolvedMode === 'edit');
        editBtn.setAttribute('aria-pressed', resolvedMode === 'edit' ? 'true' : 'false');
    }
    if (renderBtn) {
        renderBtn.classList.toggle('active', resolvedMode === 'render');
        renderBtn.setAttribute('aria-pressed', resolvedMode === 'render' ? 'true' : 'false');
    }

    const knownContainerIds = new Set(['monaco-editor-container', 'html-preview-frame', 'markdown-preview-container', 'filetype-viewer-container']);
    DOCUMENT_RENDERERS.forEach(r => { if (r.containerId) knownContainerIds.add(r.containerId); });
    knownContainerIds.forEach(cid => {
        const el = document.getElementById(cid);
        if (el) el.style.display = 'none';
    });

    if (resolvedMode === 'render' && renderer) {
        if (renderer.isFileTypePlugin) {
            if (typeof renderer.render === 'function' && !opts.skipInitialRender) {
                requestAnimationFrame(() => renderer.render(filepath));
            } else {
                const targetContainer = document.getElementById('filetype-viewer-container');
                if (targetContainer) targetContainer.style.display = 'flex';
            }
        } else {
            hideFileTypeSurface();
            const targetContainer = renderer.containerId ? document.getElementById(renderer.containerId) : null;
            if (targetContainer) targetContainer.style.display = 'block';
            if (typeof renderer.render === 'function' && !opts.skipInitialRender) {
                requestAnimationFrame(() => renderer.render(filepath));
            }
        }
    } else {
        hideFileTypeSurface();
        monacoContainer.style.display = 'block';
        if (window.monacoEditor) {
            requestAnimationFrame(() => {
                window.monacoEditor.layout();
                if (opts.focus !== false) window.monacoEditor.focus();
            });
        }
    }

    if (modeChanged && filepath && state.activeTab === filepath) {
        updateDocumentControlBar(filepath);
    }

    if (modeChanged && !opts.skipPersist) {
        renderTabs();
        persistTabState();
    }
}

// --- AST_EXPORTS_START ---
window.setEditorSubView = setEditorSubView;
// --- AST_EXPORTS_END ---

// --- setFaviconBoltColor.js ---
const WORKBENCH_SVG_STATIC = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 200" width="100%" height="100%">
  <polygon points="100,30 160,65 160,135 100,170 40,135 40,65" fill="none" stroke="#334155" stroke-width="8" stroke-linejoin="round" />
  <path d="M68 82 L84 120 L100 94 L116 120 L132 82" fill="none" stroke="#38BDF8" stroke-width="9" stroke-linecap="round" stroke-linejoin="round" />
</svg>`;

const WORKBENCH_SVG_ANIMATED = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 200" width="100%" height="100%">
  <defs>
    <style>
      .hex-edge {
        stroke: #38BDF8;
        stroke-width: 8;
        stroke-linecap: round;
        opacity: 0;
        animation: pulseEdge 6s infinite ease-in-out;
      }
      .edge-1 { animation-delay: 0s; }
      .edge-2 { animation-delay: 1s; }
      .edge-3 { animation-delay: 2s; }
      .edge-4 { animation-delay: 3s; }
      .edge-5 { animation-delay: 4s; }
      .edge-6 { animation-delay: 5s; }

      @keyframes pulseEdge {
        0% {
          opacity: 0;
          filter: drop-shadow(0 0 0px transparent);
        }
        3% {
          opacity: 1;
          filter: drop-shadow(0 0 4px rgba(56, 189, 248, 0.7));
        }
        14% {
          opacity: 1;
          filter: drop-shadow(0 0 4px rgba(56, 189, 248, 0.7));
        }
        20% {
          opacity: 0;
          filter: drop-shadow(0 0 0px transparent);
        }
        100% {
          opacity: 0;
        }
      }
    </style>
  </defs>
  <polygon points="100,30 160,65 160,135 100,170 40,135 40,65" fill="none" stroke="#334155" stroke-width="8" stroke-linejoin="round" />
  <line x1="100" y1="30" x2="160" y2="65" class="hex-edge edge-1" />
  <line x1="160" y1="65" x2="160" y2="135" class="hex-edge edge-2" />
  <line x1="160" y1="135" x2="100" y2="170" class="hex-edge edge-3" />
  <line x1="100" y1="170" x2="40" y2="135" class="hex-edge edge-4" />
  <line x1="40" y1="135" x2="40" y2="65" class="hex-edge edge-5" />
  <line x1="40" y1="65" x2="100" y2="30" class="hex-edge edge-6" />
  <path d="M68 82 L84 120 L100 94 L116 120 L132 82" fill="none" stroke="#38BDF8" stroke-width="9" stroke-linecap="round" stroke-linejoin="round" />
</svg>`;

let isBrandLogoActive = null;

function setBrandLogoActive(active) {
    const isAct = !!active;
    if (isBrandLogoActive === isAct) return;
    isBrandLogoActive = isAct;

    const badge = document.getElementById('header-brand-icon') || document.querySelector('.header-crumb-badge');
    if (badge) {
        badge.innerHTML = isAct ? WORKBENCH_SVG_ANIMATED : WORKBENCH_SVG_STATIC;
    }

    const favicon = document.getElementById('ion-favicon');
    if (favicon) {
        favicon.href = 'data:image/svg+xml,' + encodeURIComponent(isAct ? WORKBENCH_SVG_ANIMATED : WORKBENCH_SVG_STATIC);
    }
}

function setFaviconBoltColor(rgbTriple) {
    setBrandLogoActive(!!rgbTriple && rgbTriple !== '88, 88, 88' && rgbTriple !== '56, 189, 248');
}

// --- AST_EXPORTS_START ---
window.setBrandLogoActive = setBrandLogoActive;
window.setFaviconBoltColor = setFaviconBoltColor;
// --- AST_EXPORTS_END ---

// --- setImgZoom.js ---
// Zooms to `z`; with (cx, cy) offsets from the image centre, that point stays fixed (zoom toward cursor).
function setImgZoom(z, animate, cx = 0, cy = 0) {
    const next = Math.max(IMG_ZOOM_MIN, Math.min(IMG_ZOOM_MAX, z));
    const ratio = next / imgZoom;
    imgPanX = cx - (cx - imgPanX) * ratio;
    imgPanY = cy - (cy - imgPanY) * ratio;
    imgZoom = next;
    applyImgTransform(animate);
}

// --- AST_EXPORTS_START ---
window.setImgZoom = setImgZoom;
// --- AST_EXPORTS_END ---

// --- theme helpers (medium theme) -------------------------------
// These four plus themeColorScheme()/normalizeTheme() are the canonical
// accent-derivation path; main_2.js hand-inlines the same maths because it is
// a dependency-free pre-paint IIFE. Keep both in sync
// (tests/test_theme_medium.py asserts it).

/* The surface the accent text tone is measured against: --bg-main for medium
   (#554b41). Kept as a literal so the helper never depends on a stylesheet
   having loaded yet — pre-paint runs before layout. */
const MEDIUM_BG_MAIN = '#554b41';

function themeColorScheme(theme) {
    const table = (typeof THEME_COLOR_SCHEME !== 'undefined')
        ? THEME_COLOR_SCHEME : { dark: 'dark', medium: 'dark', light: 'light' };
    return table[theme] || 'dark';
}

/* WCAG contrast between #hexA and #hexB. */
function wcagContrast(hexA, hexB) {
    const chan = (h, i) => parseInt((h || '').replace('#', '').slice(i, i + 2), 16) || 0;
    const lin = (v) => {
        v /= 255;
        return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    };
    const lum = (h) => 0.2126 * lin(chan(h, 0)) + 0.7152 * lin(chan(h, 2)) + 0.0722 * lin(chan(h, 4));
    const l1 = lum(hexA), l2 = lum(hexB);
    const hi = Math.max(l1, l2), lo = Math.min(l1, l2);
    return (hi + 0.05) / (lo + 0.05);
}

/* Blend #hex toward white until it clears minRatio against bgHex, stepping t
   from tStart to tMax. Returns the original when it already passes — that is
   the guard the plan calls for, and it is what keeps an already-light accent
   from being blown out to white. Blending (rather than multiplying channels,
   i.e. a shadeHex factor) preserves hue AND saturation, so a blue lifts as a
   blue instead of racing toward cyan. */
function blendToContrast(hex, bgHex, minRatio, tStart, tMax) {
    const h = (hex || '').replace('#', '');
    if (h.length !== 6) return hex;
    if (wcagContrast(hex, bgHex) >= minRatio) return hex;
    const pad = (n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
    const r = parseInt(h.slice(0, 2), 16), g = parseInt(h.slice(2, 4), 16), b = parseInt(h.slice(4, 6), 16);
    let best = null;
    for (let t = tStart; t <= tMax + 1e-9; t += 0.08) {
        const out = '#' + pad(r + (255 - r) * t) + pad(g + (255 - g) * t) + pad(b + (255 - b) * t);
        if (wcagContrast(out, bgHex) >= minRatio) return out;
        best = out;
    }
    return best || hex;
}

/* Accent used as TEXT or icon. Raw coral is only 3.30:1 on brown, so medium
   lightens it to clear AA; dark and light pass the accent through untouched
   (light still has its own #ea580c patches in modern-theme.css). */
function themeAccentText(hex, theme) {
    if (theme !== 'medium') return hex;
    return blendToContrast(hex, MEDIUM_BG_MAIN, 4.5, 0.30, 0.62);
}

/* Accent used as a FILL. Unchanged in every theme — the lift would break the
   white glyph on it, and fills are exactly what --primary is for. Kept as a
   named function so call sites read as intent rather than a no-op. */
function themeAccentFill(hex, theme) {
    return hex;
}

/* Hover partner for --primary-2. Dark and light *darken* (0.82); on a
   mid-dark brown a darkened hover is invisible, so medium lightens toward
   cream instead. */
function themeAccentHover(hex, theme) {
    if (theme !== 'medium') return shadeHex(hex, 0.82);
    const h = (hex || '').replace('#', '');
    if (h.length !== 6) return shadeHex(hex, 0.82);
    const pad = (n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
    const r = parseInt(h.slice(0, 2), 16), g = parseInt(h.slice(2, 4), 16), b = parseInt(h.slice(4, 6), 16);
    return '#' + pad(r + (255 - r) * 0.18) + pad(g + (255 - g) * 0.18) + pad(b + (255 - b) * 0.18);
}

/* Ink to place ON TOP of a filled accent button. White on the shipped coral is
   only 2.58:1 (a pre-existing bug); on brown, dark's white ink is worse still.
   Offer the same two inks theme-medium.css defines and keep the better one, so
   a dark accent like violet still gets white. */
function themeOnAccentInk(hex, theme) {
    if (theme !== 'medium') return '#ffffff';
    return wcagContrast(hex, '#2e2822') > wcagContrast(hex, '#ffffff') ? '#2e2822' : '#ffffff';
}

/* True if a Material Symbols ligature is actually available. The font is
   loaded from Google Fonts as a static family, so an unfamiliar codepoint
   renders as its literal words. Uses the document font stack if the CSS Font
   Loading API is present; errs toward "present" when it is not, so we never
   downgrade a working icon. */
function themeLigaturePresent(name) {
    try {
        if (typeof document !== 'undefined' && document.fonts &&
            typeof document.fonts.check === 'function') {
            return document.fonts.check('16px "Material Symbols Outlined"', name);
        }
    } catch (e) { /* fall through */ }
    return true;
}
// --- end theme helpers ---

// --- shadeHex.js ---
function shadeHex(hex, factor) {
    const h = (hex || '').replace('#', '');
    if (h.length !== 6) return '#e0653f';
    const clamp = (n) => Math.max(0, Math.min(255, Math.round(n)));
    const pad = (n) => clamp(n).toString(16).padStart(2, '0');
    return '#' + pad(parseInt(h.slice(0,2),16)*factor) + pad(parseInt(h.slice(2,4),16)*factor) + pad(parseInt(h.slice(4,6),16)*factor);
}

// --- AST_EXPORTS_START ---
window.shadeHex = shadeHex;
// --- AST_EXPORTS_END ---

// --- showEditorSaveError.js ---
function showEditorSaveError(message) {
    const errorEl = document.getElementById('editor-save-error');
    const textEl = document.getElementById('editor-save-error-text');
    if (errorEl && textEl) {
        textEl.textContent = message;
        errorEl.style.display = 'flex';
    }
}

// --- AST_EXPORTS_START ---
window.showEditorSaveError = showEditorSaveError;
// --- AST_EXPORTS_END ---

// --- showImgZoomBar.js ---
function showImgZoomBar(show) {
    const ctrl = typeof docBarImageControls !== 'undefined' && docBarImageControls
        ? docBarImageControls
        : document.getElementById('doc-bar-image-controls');
    if (ctrl) ctrl.style.display = show ? 'inline-flex' : 'none';
    if (show) resetImgView(false);
}

// --- AST_EXPORTS_START ---
window.showImgZoomBar = showImgZoomBar;
// --- AST_EXPORTS_END ---

// Hide the in-tab PDF viewer surface (container + toolbar controls) and save
// the current PDF tab's scroll/zoom state without losing it.
function hidePdfSurface() {
    if (typeof window.pdfViewer !== 'undefined' && window.pdfViewer && window.pdfViewer.hide) {
        try { window.pdfViewer.hide(); } catch (_) {}
    }
    const pdfCtrl = document.getElementById('doc-bar-pdf-controls');
    if (pdfCtrl) pdfCtrl.style.display = 'none';
}

// True for any tab that is displayed by the in-tab PDF viewer: a workspace
// .pdf file tab, or an attachment: tab whose payload is a PDF.
function isPdfTab(tabId) {
    if (typeof tabId !== 'string' || !tabId) return false;
    if (tabId.startsWith('attachment:')) {
        const att = state.attachmentStore[tabId.replace('attachment:', '')];
        return att && att.type === 'pdf';
    }
    return /\.(pdf)$/i.test(tabId) || isOfficeTab(tabId);
}

// True for a workspace Office document tab (docx/xlsx/pptx/odt/...) that is shown
// in the PDF viewer after LibreOffice conversion (only when the feature is enabled).
function isOfficeTab(tabId) {
    return typeof tabId === 'string' && !!tabId && !tabId.startsWith('attachment:')
        && !!window.officeHost?.isEnabled?.() && !!window.officeHost?.isOfficePath?.(tabId);
}

// Hide the in-tab media (audio/video) viewer surface and save the current
// media tab's playback position without losing it.
function hideMediaSurface() {
    if (typeof window.mediaViewer !== 'undefined' && window.mediaViewer && window.mediaViewer.hide) {
        try { window.mediaViewer.hide(); } catch (_) {}
    }
    const mediaCtrl = document.getElementById('doc-bar-media-controls');
    if (mediaCtrl) mediaCtrl.style.display = 'none';
    const mediaContainer = document.getElementById('media-viewer-container');
    if (mediaContainer) mediaContainer.style.display = 'none';
}

// True for any tab displayed by the in-tab media viewer: a workspace
// audio/video file tab, or an attachment: tab whose payload is media.
function isMediaTab(tabId) {
    if (typeof tabId !== 'string' || !tabId) return false;
    const mv = (typeof window.mediaViewer !== 'undefined') ? window.mediaViewer : null;
    if (!mv) return false;
    if (tabId.startsWith('attachment:')) {
        const att = state.attachmentStore[tabId.replace('attachment:', '')];
        return !!att && att.type === 'media';
    }
    return mv.isMediaPath ? mv.isMediaPath(tabId) : false;
}

// Hide the sandboxed filetype viewer surface without destroying per-tab iframes.
function hideFileTypeSurface() {
    if (typeof window.viewerHost !== 'undefined' && window.viewerHost && window.viewerHost.hide) {
        try { window.viewerHost.hide(); } catch (_) {}
    } else {
        const el = document.getElementById('filetype-viewer-container');
        if (el) el.style.display = 'none';
    }
}

function isSubagentTab(tabId) {
    return typeof tabId === 'string' && tabId.startsWith('subagent:');
}

function subagentIdFromTab(tabId) {
    return isSubagentTab(tabId) ? tabId.slice('subagent:'.length) : '';
}

function hideSubagentSurface() {
    if (window.subagentsUI && typeof window.subagentsUI.hideSubagentView === 'function') {
        try { window.subagentsUI.hideSubagentView(); } catch (_) {}
    } else {
        const el = document.getElementById('subagent-view-container');
        if (el) el.style.display = 'none';
    }
    const bar = typeof docControlBar !== 'undefined' && docControlBar ? docControlBar : document.getElementById('doc-control-bar');
    if (bar && bar.style.display === 'none') bar.style.display = '';
}

// --- AST_EXPORTS_START ---
window.hideMediaSurface = hideMediaSurface;
window.isMediaTab = isMediaTab;
window.hideFileTypeSurface = hideFileTypeSurface;
window.isSubagentTab = isSubagentTab;
window.subagentIdFromTab = subagentIdFromTab;
window.hideSubagentSurface = hideSubagentSurface;
// --- AST_EXPORTS_END ---

// --- switchTab.js ---
function normalizeHeadingSlug(str) {
    return String(str || '')
        .trim()
        .replace(/^#+\s*/, '')
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s-]/gu, '')
        .trim()
        .replace(/[\s-]+/g, '-');
}

function findMarkdownHeadingElement(root, rawHeading) {
    if (!root || !rawHeading) return null;
    let decoded = String(rawHeading);
    try { decoded = decodeURIComponent(decoded); } catch (_) {}
    const targetText = decoded.replace(/^#+\s*/, '').trim().toLowerCase();
    const targetSlug = normalizeHeadingSlug(decoded);
    const headings = root.querySelectorAll('h1, h2, h3, h4, h5, h6');
    for (const h of headings) {
        const text = (h.textContent || '').trim().toLowerCase();
        if (targetText && text === targetText) return h;
        if (targetSlug && normalizeHeadingSlug(text) === targetSlug) return h;
    }
    return null;
}

function scrollToMarkdownHeading(mdContainer, rawHeading) {
    if (!mdContainer || !rawHeading) return false;
    const el = findMarkdownHeadingElement(mdContainer, rawHeading);
    if (!el) return false;
    // Scroll so the heading sits below the app top bar (not flush under it):
    // targetTop should place el at ~48px from the container's visible top.
    const containerRect = mdContainer.getBoundingClientRect();
    const elRect = el.getBoundingClientRect();
    const visibleOffset = elRect.top - containerRect.top;
    const targetTop = Math.max(0, mdContainer.scrollTop + visibleOffset - 48);
    mdContainer.scrollTo({ top: targetTop, behavior: 'smooth' });
    el.classList.remove('md-heading-flash');
    void el.offsetWidth;
    el.classList.add('md-heading-flash');
    setTimeout(() => el.classList.remove('md-heading-flash'), 1400);
    return true;
}

window.normalizeHeadingSlug = normalizeHeadingSlug;
window.findMarkdownHeadingElement = findMarkdownHeadingElement;
window.scrollToMarkdownHeading = scrollToMarkdownHeading;

async function switchTab(tabId, opts = {}) {
    if (typeof tabId === 'string' && tabId.startsWith('render:')) {
        const targetPath = tabId.slice('render:'.length);
        const idx = state.openTabs.indexOf(tabId);
        if (idx !== -1) {
            if (!state.openTabs.includes(targetPath)) {
                state.openTabs[idx] = targetPath;
            } else {
                state.openTabs.splice(idx, 1);
            }
        } else if (!state.openTabs.includes(targetPath)) {
            state.openTabs.push(targetPath);
        }
        return switchTab(targetPath, { ...opts, viewMode: 'render' });
    }

    const isSplit = document.body.classList.contains('split-view-active');
    let focusChat = false;
    if (isSplit && tabId === 'chat') {
        focusChat = true;
        const fileTabs = state.openTabs.filter(t => t !== 'chat');
        if (fileTabs.length > 0) {
            tabId = fileTabs[fileTabs.length - 1];
        }
    }
    
    closeTabsOverflowMenu();
    // If we're switching AWAY from a PDF tab, save its scroll/zoom state BEFORE
    // we update state.activeTab (pdfViewer.activeView() keys off state.activeTab).
    const prevActive = state.activeTab;
    if (prevActive !== tabId && typeof isPdfTab === 'function' && isPdfTab(prevActive)
        && typeof window.pdfViewer !== 'undefined' && window.pdfViewer && window.pdfViewer.hide) {
        try { window.pdfViewer.hide(); } catch (_) {}
    }
    if (prevActive !== tabId && typeof isMediaTab === 'function' && isMediaTab(prevActive)
        && typeof window.mediaViewer !== 'undefined' && window.mediaViewer && window.mediaViewer.saveActiveState) {
        try { window.mediaViewer.saveActiveState(); } catch (_) {}
    }
    state.activeTab = tabId;
    // Any tab switch that did not come from an explorer click re-syncs the explorer highlight to the active tab.
    if (!opts.keepFocus) { explorerSelection.clear(); explorerAnchor = null; explorerSelectionCleared = false; }
    renderTabs();
    updateExplorerSelection();
    persistTabState();

    if (tabId === 'chat') {
        editorView.style.display = 'none';
        diffView.style.display = 'none';
        chatView.style.display = 'flex';
        hidePdfSurface();
        hideMediaSurface();
        hideFileTypeSurface();
        hideSubagentSurface();
        if (!opts.keepFocus) focusPrompt();
    } else if (isSubagentTab(tabId)) {
        chatView.style.display = 'none';
        diffView.style.display = 'none';
        editorView.style.display = 'flex';
        state.currentEditorPath = null;
        hideEditorSaveError();
        hidePdfSurface();
        hideMediaSurface();
        hideFileTypeSurface();
        const bar = typeof docControlBar !== 'undefined' && docControlBar ? docControlBar : document.getElementById('doc-control-bar');
        if (bar) bar.style.display = 'none';
        monacoContainer.style.display = 'none';
        htmlPreviewFrame.style.display = 'none';
        const mdContainer = document.getElementById('markdown-preview-container');
        if (mdContainer) mdContainer.style.display = 'none';
        editorBinaryNotice.style.display = 'none';
        editorImagePreview.style.display = 'none';
        showImgZoomBar(false);
        attachmentTextPreview.style.display = 'none';
        window.subagentsUI?.mountSubagentView?.(subagentIdFromTab(tabId), opts.subagentViewMode || 'live');
        if (focusChat && !opts.keepFocus && window.focusPrompt) {
            window.focusPrompt();
        }
    } else if (tabId.startsWith('filediff:')) {
        chatView.style.display = 'none';
        editorView.style.display = 'none';
        diffView.style.display = 'flex';
        hidePdfSurface();
        hideMediaSurface();
        hideFileTypeSurface();
        hideSubagentSurface();
        const rest = tabId.replace('filediff:', '');
        const parts = rest.split('::');
        const fp = parts[0];
        const checkpointRange = (parts.length === 3) ? { from: parseInt(parts[1], 10), to: parseInt(parts[2], 10) } : null;
        renderFileDiffView(fp, checkpointRange);
    } else if (tabId.startsWith('attachment:')) {
        chatView.style.display = 'none';
        diffView.style.display = 'none';
        editorView.style.display = 'flex';
        state.currentEditorPath = null;
        hideEditorSaveError();
        hidePdfSurface();
        hideMediaSurface();
        hideFileTypeSurface();
        hideSubagentSurface();

        let att = state.attachmentStore[tabId.replace('attachment:', '')];
        monacoContainer.style.display = 'none';
        htmlPreviewFrame.style.display = 'none';
        const mdContainer = document.getElementById('markdown-preview-container');
        if (mdContainer) mdContainer.style.display = 'none';
        attachmentTextPreview.style.display = 'none';

        if (!att) {
            // Rebuild attachment from a still-rendered <img> in chat (e.g. after page reload).
            const imgEl = document.querySelector(`[data-attachment-id="${tabId.replace('attachment:', '')}"] img`);
            if (imgEl) {
                att = {
                    name: imgEl.alt || 'Attachment',
                    dataUrl: imgEl.src,
                    type: 'image',
                    attachmentId: tabId.replace('attachment:', '')
                };
                state.attachmentStore[att.attachmentId] = att;
            }
        }

        const metaCtx = { kind: 'attachment', attachment: att };
        _tabDocMetaCache.set(tabId, metaCtx);
        updateDocumentControlBar(tabId, metaCtx);

        if (!att) {
            editorBinaryNotice.style.display = 'flex';
            editorImagePreview.style.display = 'none';
            showImgZoomBar(false);
            editorBinaryMsg.innerText = 'This attachment is no longer available.';
        } else if (att.type === 'image') {
            editorBinaryNotice.style.display = 'flex';
            editorImagePreview.src = att.dataUrl;
            editorImagePreview.style.display = 'block';
            showImgZoomBar(true);
            editorBinaryMsg.innerText = att.name;
        } else if (att.type === 'pdf') {
            editorBinaryNotice.style.display = 'none';
            editorImagePreview.style.display = 'none';
            showImgZoomBar(false);
            attachmentTextPreview.style.display = 'none';
            const pdfPath = (typeof materializeAttachment === 'function')
                ? materializeAttachment(att)
                : (att.materializedPath || null);
            if (pdfPath && typeof window.pdfViewer !== 'undefined' && window.pdfViewer && window.pdfViewer.open) {
                const pdfCtrl = document.getElementById('doc-bar-pdf-controls');
                const pdfContainer = document.getElementById('pdf-viewer-container');
                if (pdfContainer) pdfContainer.style.display = 'flex';
                if (pdfCtrl) pdfCtrl.style.display = 'inline-flex';
                window.pdfViewer.open(pdfPath, opts);
            } else {
                editorBinaryNotice.style.display = 'flex';
                editorBinaryMsg.innerText = 'This PDF attachment is no longer available.';
            }
        } else if (att.type === 'media') {
            editorBinaryNotice.style.display = 'none';
            editorImagePreview.style.display = 'none';
            showImgZoomBar(false);
            attachmentTextPreview.style.display = 'none';
            const mediaPath = (typeof materializeAttachment === 'function')
                ? materializeAttachment(att)
                : (att.materializedPath || null);
            const mediaCtrl = document.getElementById('doc-bar-media-controls');
            const mediaContainer = document.getElementById('media-viewer-container');
            const mediaMetaCtx = { kind: 'media', attachment: att };
            _tabDocMetaCache.set(tabId, mediaMetaCtx);
            updateDocumentControlBar(tabId, mediaMetaCtx);
            if (mediaPath && typeof window.mediaViewer !== 'undefined' && window.mediaViewer && window.mediaViewer.open) {
                if (mediaContainer) mediaContainer.style.display = 'flex';
                if (mediaCtrl) mediaCtrl.style.display = 'inline-flex';
                window.mediaViewer.open(mediaPath, opts);
            } else {
                editorBinaryNotice.style.display = 'flex';
                editorBinaryMsg.innerText = 'This media attachment is no longer available.';
            }
        } else {
            editorBinaryNotice.style.display = 'none';
            editorImagePreview.style.display = 'none';
            showImgZoomBar(false);
            attachmentTextPreview.style.display = 'block';
            attachmentTextPreview.textContent = att.content;
        }
    } else {
        chatView.style.display = 'none';
        diffView.style.display = 'none';
        editorView.style.display = 'flex';
        state.currentEditorPath = tabId;
        hideEditorSaveError();
        hideSubagentSurface();
        attachmentTextPreview.style.display = 'none';

        // ---- PDF routing (in-tab PDF.js viewer) ----
        if (/\.(pdf)$/i.test(tabId)) {
            monacoContainer.style.display = 'none';
            htmlPreviewFrame.style.display = 'none';
            const mdContainer2 = document.getElementById('markdown-preview-container');
            if (mdContainer2) mdContainer2.style.display = 'none';
            editorBinaryNotice.style.display = 'none';
            editorImagePreview.style.display = 'none';
            showImgZoomBar(false);
            hideFileTypeSurface();

            const pdfCtrl = document.getElementById('doc-bar-pdf-controls');
            const pdfContainer = document.getElementById('pdf-viewer-container');
            if (pdfContainer) pdfContainer.style.display = 'flex';
            if (pdfCtrl) pdfCtrl.style.display = 'inline-flex';

            const metaCtx = { kind: 'pdf' };
            _tabDocMetaCache.set(tabId, metaCtx);
            updateDocumentControlBar(tabId, metaCtx);
            if (typeof window.pdfViewer !== 'undefined' && window.pdfViewer && window.pdfViewer.open) {
                window.pdfViewer.open(tabId, opts);
            }
            return;
        }

        // ---- Office routing (LibreOffice WASM -> PDF, shown in the PDF viewer) ----
        if (isOfficeTab(tabId) && !opts.viewerId) {
            monacoContainer.style.display = 'none';
            htmlPreviewFrame.style.display = 'none';
            const mdContainer3 = document.getElementById('markdown-preview-container');
            if (mdContainer3) mdContainer3.style.display = 'none';
            editorBinaryNotice.style.display = 'none';
            editorImagePreview.style.display = 'none';
            showImgZoomBar(false);
            hideFileTypeSurface();
            hideMediaSurface();

            const pdfCtrl = document.getElementById('doc-bar-pdf-controls');
            const pdfContainer = document.getElementById('pdf-viewer-container');
            if (pdfContainer) pdfContainer.style.display = 'flex';
            if (pdfCtrl) pdfCtrl.style.display = 'inline-flex';

            const metaCtx = { kind: 'pdf' };
            _tabDocMetaCache.set(tabId, metaCtx);
            updateDocumentControlBar(tabId, metaCtx);

            if (typeof window.pdfViewer !== 'undefined' && window.pdfViewer && window.pdfViewer.open) {
                const name = tabId.split('/').pop();
                const st = window.officeHost.getStatus();
                const viewerOpts = { ...opts, loadingText: `Converting ${name} with LibreOffice…` };
                // Conversion happens on server.py; a cached conversion still opens without it.
                if (st.engine !== 'ready') {
                    viewerOpts.errorAction = {
                        label: 'Retry',
                        run: async () => {
                            await window.officeHost.refreshStatus?.();
                            try { window.pdfViewer.close(tabId); } catch (_) {}
                            switchTab(tabId);
                        }
                    };
                }
                window.pdfViewer.open(tabId, viewerOpts);
            }
            return;
        }

        // Not a PDF: make sure the viewer surface is hidden.
        hidePdfSurface();
        hideMediaSurface();

        const activateTextOrRenderedView = () => {
            editorBinaryNotice.style.display = 'none';
            if (opts && opts.viewerId) {
                state.tabViewerIds = state.tabViewerIds || {};
                state.tabViewerIds[tabId] = opts.viewerId.startsWith('viewer:') ? opts.viewerId : `viewer:${opts.viewerId}`;
            }
            const renderer = getDocumentRenderer(tabId);
            state.tabViewModes = state.tabViewModes || {};
            let requestedMode = opts.viewMode === 'preview' ? 'render' : opts.viewMode;
            if (opts && opts.viewerId && !requestedMode) {
                requestedMode = 'render';
            }
            const lineNum = opts && Number.isFinite(parseInt(opts.line, 10)) ? parseInt(opts.line, 10) : null;
            const hasHeading = opts && typeof opts.heading === 'string' && opts.heading.trim();
            if (lineNum != null && lineNum >= 1) {
                requestedMode = 'edit';
            } else if (hasHeading && renderer?.id === 'markdown') {
                requestedMode = 'render';
            }
            const savedMode = state.tabViewModes[tabId];
            const targetMode = renderer
                ? (requestedMode || savedMode || renderer.defaultView || 'edit')
                : 'edit';
            state.tabViewModes[tabId] = targetMode;
            const metaCtx = { kind: 'text' };
            _tabDocMetaCache.set(tabId, metaCtx);
            updateDocumentControlBar(tabId, metaCtx);
            const deferRender = !!opts && ((lineNum != null && lineNum >= 1) || (hasHeading && targetMode === 'render'));
            setEditorSubView(targetMode, { filepath: tabId, focus: !opts.keepFocus, skipPersist: true, skipInitialRender: deferRender });
            renderTabs();
            persistTabState();
        };

        // Deep-link from a Markdown file link: file.md:12 (line), file.md:12-40
        // (jump to the top line of the range — no selection, to avoid accidental
        // edits), or file.md#Heading (scroll to the heading in the rendered view).
        const applyFileDeepLink = async () => {
            const line = opts && Number.isFinite(parseInt(opts.line, 10)) ? parseInt(opts.line, 10) : null;
            const heading = opts && typeof opts.heading === 'string' && opts.heading.trim() ? opts.heading.trim() : null;

            if (line != null && line >= 1 && monacoEditor) {
                if (state.editorViewMode !== 'edit') {
                    setEditorSubView('edit', { filepath: tabId, focus: false, skipPersist: true, skipInitialRender: true });
                }
                requestAnimationFrame(() => {
                    if (state.activeTab !== tabId || !monacoEditor) return;
                    try {
                        monacoEditor.layout();
                        const model = monacoEditor.getModel();
                        const last = model ? model.getLineCount() : 1;
                        const ln = Math.max(1, Math.min(line, last));
                        monacoEditor.setPosition({ lineNumber: ln, column: 1 });
                        monacoEditor.revealLineInCenter(ln);
                        if (!opts.keepFocus) monacoEditor.focus();
                        const decos = monacoEditor.deltaDecorations([], [{
                            range: new MONACO.Range(ln, 1, ln, 1),
                            options: { isWholeLine: true, className: 'editor-deeplink-flash' }
                        }]);
                        setTimeout(() => {
                            try { monacoEditor.deltaDecorations(decos, []); } catch (_) {}
                        }, 1400);
                    } catch (_) {}
                });
                return;
            }

            if (heading) {
                const md = document.getElementById('markdown-preview-container');
                if (!md) return;
                if (getDocumentRenderer(tabId)?.id === 'markdown') {
                    await updateMarkdownPreview(tabId);
                }
                if (state.activeTab !== tabId || md.dataset.renderedPath !== tabId) return;
                scrollToMarkdownHeading(md, heading);
            }
        };

        // Fast path: if Monaco model already exists and its backing cache is still valid, activate immediately
        if (typeof monacoModels !== 'undefined' && monacoModels.has(tabId) && (isFileDirty(tabId) || registry.files[tabId] !== undefined)) {
            if (monacoEditor) {
                const model = monacoModels.get(tabId);
                withDirtyTrackingSuppressed(() => monacoEditor.setModel(model));
                state.isEditorDirty = isFileDirty(tabId);
                clearGutterDiffMarkers();
                scheduleGutterDiffUpdate();
            }

            activateTextOrRenderedView();
            await applyFileDeepLink();

            if (focusChat && !opts.keepFocus && window.focusPrompt) {
                window.focusPrompt();
            }
            return;
        }

        // ---- Media routing (in-tab audio/video player) ----
        const mv = (typeof window.mediaViewer !== 'undefined') ? window.mediaViewer : null;
        if (mv && (mv.isAudioPath(tabId) || mv.isVideoPath(tabId))) {
            monacoContainer.style.display = 'none';
            htmlPreviewFrame.style.display = 'none';
            const mdContainer = document.getElementById('markdown-preview-container');
            if (mdContainer) mdContainer.style.display = 'none';
            editorBinaryNotice.style.display = 'none';
            editorImagePreview.style.display = 'none';
            showImgZoomBar(false);
            hideFileTypeSurface();
            const mediaContainer = document.getElementById('media-viewer-container');
            if (mediaContainer) mediaContainer.style.display = 'flex';
            const mediaCtrl = document.getElementById('doc-bar-media-controls');
            if (mediaCtrl) mediaCtrl.style.display = 'inline-flex';
            const metaCtx = { kind: 'media' };
            _tabDocMetaCache.set(tabId, metaCtx);
            updateDocumentControlBar(tabId, metaCtx);
            if (mv.open) {
                mv.open(tabId, opts);
            }
            return;
        }

        const isImage = /\.(png|jpg|jpeg|gif|ico|svg|webp)$/i.test(tabId);
        const meta = registry.meta[tabId];
        // meta.isBinary === false is only an extension hint from the scan
        // (fastTraverseDirectory stamps isBinaryByExtension, and extensions like
        // .mid are in neither binary list), so it must NOT short-circuit the
        // content sniff. Trust it only when the sniff actually confirmed it:
        // resolveIsBinary sets meta._isBinaryConfirmed on a successful sniff.
        const isBinaryFile = (meta && meta.isBinary === false && meta._isBinaryConfirmed)
            ? false
            : await resolveIsBinary(tabId);

        if (isBinaryFile && !isImage) {
            const explicitViewer = (opts && opts.viewerId && typeof window.getViewerById === 'function')
                ? window.getViewerById(opts.viewerId)
                : null;
            const binViewer = (explicitViewer && explicitViewer.mode === 'binary' && explicitViewer.enabled && !explicitViewer.error)
                ? explicitViewer
                : (typeof window.getPrimaryFileTypeViewer === 'function'
                    ? window.getPrimaryFileTypeViewer(tabId, { mode: 'binary' })
                    : null);
            if (binViewer && window.viewerHost && typeof window.viewerHost.open === 'function') {
                monacoContainer.style.display = 'none';
                htmlPreviewFrame.style.display = 'none';
                const mdContainer = document.getElementById('markdown-preview-container');
                if (mdContainer) mdContainer.style.display = 'none';
                editorBinaryNotice.style.display = 'none';
                editorImagePreview.style.display = 'none';
                showImgZoomBar(false);
                const metaCtx = { kind: 'filetype', viewerId: binViewer.id, size: meta?.size || 0 };
                _tabDocMetaCache.set(tabId, metaCtx);
                window.viewerHost.open(tabId, binViewer.id, opts);
                updateDocumentControlBar(tabId, metaCtx);
                return;
            }
            hideFileTypeSurface();
            monacoContainer.style.display = 'none';
            htmlPreviewFrame.style.display = 'none';
            const mdContainer = document.getElementById('markdown-preview-container');
            if (mdContainer) mdContainer.style.display = 'none';
            editorBinaryNotice.style.display = 'flex';
            editorImagePreview.style.display = 'none';
            showImgZoomBar(false);
            const metaCtx = { kind: 'binary', size: meta?.size || 0 };
            _tabDocMetaCache.set(tabId, metaCtx);
            updateDocumentControlBar(tabId, metaCtx);
            editorBinaryMsg.innerText = `Binary file (${formatFileSize(meta?.size || 0)}) - cannot be displayed in text editor.`;
            return;
        }

        if (isImage && meta?.virtual) {
            // Virtual images store a data URL in registry.files; there is no disk handle.
            const dataUrl = await readImageDataUrl(tabId);
            if (dataUrl) {
                hideFileTypeSurface();
                monacoContainer.style.display = 'none';
                htmlPreviewFrame.style.display = 'none';
                const mdContainer = document.getElementById('markdown-preview-container');
                if (mdContainer) mdContainer.style.display = 'none';
                editorBinaryNotice.style.display = 'flex';
                editorImagePreview.src = dataUrl;
                editorImagePreview.style.display = 'block';
                showImgZoomBar(true);
                const metaCtx = { kind: 'image', size: meta.size || 0 };
                _tabDocMetaCache.set(tabId, metaCtx);
                updateDocumentControlBar(tabId, metaCtx);
                editorBinaryMsg.innerText = `${tabId.split('/').pop()} (${formatFileSize(meta.size || 0)})`;
                return;
            }
        }

        if (isImage && rootHandle) {
            try {
                const handle = await getHandleByPath(tabId);
                const file = await handle.getFile();
                const url = URL.createObjectURL(file);
                hideFileTypeSurface();
                monacoContainer.style.display = 'none';
                htmlPreviewFrame.style.display = 'none';
                const mdContainer = document.getElementById('markdown-preview-container');
                if (mdContainer) mdContainer.style.display = 'none';
                editorBinaryNotice.style.display = 'flex';
                editorImagePreview.src = url;
                editorImagePreview.style.display = 'block';
                showImgZoomBar(true);
                const metaCtx = { kind: 'image', size: file.size };
                _tabDocMetaCache.set(tabId, metaCtx);
                updateDocumentControlBar(tabId, metaCtx);
                editorBinaryMsg.innerText = `${tabId.split('/').pop()} (${formatFileSize(file.size)})`;
                return;
            } catch(e) {}
        }

        // A binary file can slip past resolveIsBinary() when the sniff fails
        // (e.g. a concurrent getFile() was aborted) and meta still holds the
        // scan's extension hint. readFileContent then decodes it as text and
        // the editor shows garbage. Re-check the content itself: if it looks
        // binary, treat it as binary (and re-run the viewer routing) rather
        // than rendering it as plaintext.
        let content;
        try {
            content = await readFileContent(tabId, { throwOnError: true });
        } catch (e) {
            // Failed read: never create/overwrite a model with "" (a genuine empty
            // file is the only case where "" is valid). Keep the last good model if
            // we have one, otherwise surface the failure instead of a blank editor.
            if (state.activeTab !== tabId) return;
            const existing = typeof monacoModels !== 'undefined' ? monacoModels.get(tabId) : null;
            if (existing && monacoEditor) {
                withDirtyTrackingSuppressed(() => monacoEditor.setModel(existing));
                state.isEditorDirty = isFileDirty(tabId);
                activateTextOrRenderedView();
            } else if (typeof showToast === 'function') {
                showToast(`Failed to load ${tabId}: ${e && e.message ? e.message : e}`, 'error');
            }
            return;
        }
        // The user may have switched tabs while the read was in flight; attaching
        // this model now would blank/replace the visible tab's editor.
        if (state.activeTab !== tabId || !state.openTabs.includes(tabId)) return;
        if (typeof window.isBinaryContent === 'function' && window.isBinaryContent(content)) {
            if (typeof window.getPrimaryFileTypeViewer === 'function' && window.viewerHost && typeof window.viewerHost.open === 'function') {
                const binViewer = window.getPrimaryFileTypeViewer(tabId, { mode: 'binary' });
                if (binViewer) {
                    hideFileTypeSurface();
                    monacoContainer.style.display = 'none';
                    htmlPreviewFrame.style.display = 'none';
                    const mdContainer = document.getElementById('markdown-preview-container');
                    if (mdContainer) mdContainer.style.display = 'none';
                    editorBinaryNotice.style.display = 'none';
                    editorImagePreview.style.display = 'none';
                    showImgZoomBar(false);
                    _tabDocMetaCache.set(tabId, { kind: 'filetype', viewerId: binViewer.id, size: meta?.size || 0 });
                    window.viewerHost.open(tabId, binViewer.id, opts);
                    updateDocumentControlBar(tabId, _tabDocMetaCache.get(tabId));
                    return;
                }
            }
            hideFileTypeSurface();
            monacoContainer.style.display = 'none';
            htmlPreviewFrame.style.display = 'none';
            const mdContainer = document.getElementById('markdown-preview-container');
            if (mdContainer) mdContainer.style.display = 'none';
            editorBinaryNotice.style.display = 'flex';
            editorImagePreview.style.display = 'none';
            showImgZoomBar(false);
            _tabDocMetaCache.set(tabId, { kind: 'binary', size: meta?.size || 0 });
            updateDocumentControlBar(tabId, _tabDocMetaCache.get(tabId));
            editorBinaryMsg.innerText = `Binary file (${formatFileSize(meta?.size || 0)}) - cannot be displayed in text editor.`;
            return;
        }
        if (monacoEditor) {
            const model = getOrCreateModel(tabId, content, { unconfirmed: false });
            withDirtyTrackingSuppressed(() => monacoEditor.setModel(model));
            state.isEditorDirty = isFileDirty(tabId);
            clearGutterDiffMarkers();
            scheduleGutterDiffUpdate();
        }

        activateTextOrRenderedView();
        await applyFileDeepLink();

        if (focusChat && !opts.keepFocus && window.focusPrompt) {
            window.focusPrompt();
        }
    }
}

// --- AST_EXPORTS_START ---
window.switchTab = switchTab;
// --- AST_EXPORTS_END ---

// --- toggleMobileSidebar.js ---
function toggleMobileSidebar(show) {
    if (show === undefined) {
        show = !sidebarEl.classList.contains('mobile-open');
    }
    if (show && window.innerWidth <= 768) sidebarEl.classList.remove('collapsed'); // desktop 'collapsed' hides #sidebar-content
    sidebarEl.classList.toggle('mobile-open', show);
    sidebarOverlay.classList.toggle('visible', show);
}

// --- AST_EXPORTS_START ---
window.toggleMobileSidebar = toggleMobileSidebar;
// --- AST_EXPORTS_END ---

// --- toggleNavTab.js ---
function toggleNavTab(navTab, viewEl) {
    if (!window.rootHandle) return;
    const isCollapsed = sidebarEl.classList.contains('collapsed');
    const isActive = navTab.classList.contains('active');
    if (isCollapsed || !isActive) {
        setSidebarCollapsed(false);
        activateSidebarView(navTab, viewEl);
    } else {
        setSidebarCollapsed(true);
    }
}

// --- AST_EXPORTS_START ---
window.toggleNavTab = toggleNavTab;
// --- AST_EXPORTS_END ---

// --- updateAccentActiveState.js ---
function updateAccentActiveState() {
    const wrap = document.getElementById('settings-accent-swatches');
    if (!wrap) return;
    const cur = currentAccent().toLowerCase();
    const customIsDefault = ACCENT_PRESETS.every(p => p.hex.toLowerCase() !== cur);
    wrap.querySelectorAll('.accent-swatch').forEach(btn => {
        btn.classList.toggle('active', (btn.getAttribute('data-hex') || '').toLowerCase() === cur);
    });
    const custom = wrap.querySelector('.accent-custom');
    if (custom) {
        if (custom.value !== cur) custom.value = cur;
        custom.classList.toggle('active', customIsDefault);
    }
}

// --- AST_EXPORTS_START ---
window.updateAccentActiveState = updateAccentActiveState;
// --- AST_EXPORTS_END ---

// --- updateAgentFilesSwitch.js ---
function updateAgentFilesSwitch() {
    const sw = document.getElementById('shield-agent-switch');
    if (!sw) return;
    const isHidden = AppConfig.get('hide-agent-files', 'true') === 'true';
    sw.querySelectorAll('[data-agent-val]').forEach(btn => {
        const val = btn.dataset.agentVal;
        const active = (val === 'hide' && isHidden) || (val === 'show' && !isHidden);
        if (btn.classList.contains('s-segment')) {
            btn.classList.toggle('s-segment--active', active);
            return;
        }
        btn.className = `tri-btn ${val === 'hide' ? 'never' : 'always'} ${active ? 'active ' + (val === 'hide' ? 'never' : 'always') : ''}`;
    });
}

// --- AST_EXPORTS_START ---
window.updateAgentFilesSwitch = updateAgentFilesSwitch;
// --- AST_EXPORTS_END ---

// --- updateGenGlow.js ---
function updateGenGlow() {
    const glowEl = document.getElementById('dock-glow');
    if (!glowEl) return;
    // #dock-glow-bottom is a masked overlay that re-brightens the dock's
    // bottom edge (the bottom gutter stretches the orbiting ring's bright
    // phase). Drive it exactly like the main ring.
    const glowBottomEl = document.getElementById('dock-glow-bottom');

    const activeGen = getGenState(state.activeSessionId);
    const enabled = AppConfig.get('glow-enabled', 'true') !== 'false';
    let status = null;
    if (activeGen.retryStatusActive) status = 'retrying';
    else if (permQueue.some(r => r.sessionId === state.activeSessionId)
          || pendingUIQueue.some(r => r.sessionId === state.activeSessionId)) status = 'asking';
    else if (activeGen.compressionInFlight || activeGen.isRunning) status = 'generating';

    glowEl.classList.toggle('on', enabled && !!status);
    if (status) glowEl.style.setProperty('--glow-rgb', GLOW_STATUS_COLORS[status]);
    else glowEl.style.removeProperty('--glow-rgb');

    if (glowBottomEl) {
        glowBottomEl.classList.toggle('on', enabled && !!status);
        if (status) glowBottomEl.style.setProperty('--glow-rgb', GLOW_STATUS_COLORS[status]);
        else glowBottomEl.style.removeProperty('--glow-rgb');
    }

    const anyViewerBusy = !!(window.viewerHost && typeof window.viewerHost.isAnyBusy === 'function' && window.viewerHost.isAnyBusy());
    const anySubagentBusy = !!(window.subagentsCore && typeof window.subagentsCore.hasActiveSubagents === 'function' && window.subagentsCore.hasActiveSubagents());
    const anyChatBusy = (!!status && (status === 'generating' || status === 'asking' || status === 'retrying'))
        || !!(typeof isAnySessionRunning === 'function' && isAnySessionRunning());
    const logoActive = anyChatBusy || anyViewerBusy || anySubagentBusy;
    setBrandLogoActive(logoActive);

    const logoEl = document.getElementById('ion-logo');
    if (logoEl) {
        logoEl.classList.toggle('active', logoActive);
        if (logoActive) {
            const logoRgb = (status && GLOW_STATUS_COLORS[status]) || GLOW_STATUS_COLORS.generating;
            logoEl.style.setProperty('--glow-rgb', logoRgb);
        }
    }

    updateTabBusyStates();
}

// --- AST_EXPORTS_START ---
window.updateGenGlow = updateGenGlow;
// --- AST_EXPORTS_END ---

// --- updateHtmlPreview.js ---
function updateHtmlPreview(filepath, content) {
    const targetPath = filepath || state.currentEditorPath;
    if (!targetPath) return;
    let htmlContent = content;
    if (htmlContent === undefined) {
        const model = typeof monacoModels !== 'undefined' ? monacoModels.get(targetPath) : null;
        htmlContent = model ? model.getValue() : (registry.files[targetPath] || '');
    }
    htmlPreviewFrame.srcdoc = withShortcutBridge(withStorageShim(htmlContent));
}

// --- withShortcutBridge.js ---
/* App-level shortcuts (Ctrl/Cmd+[, ], PageUp/PageDown) are swallowed while focus
   sits inside the HTML preview iframe: a keydown dispatched in a frame is handled
   by that frame's document and never reaches this one, not even in capture phase,
   so on macOS Cmd+[ falls through to the browser's Back. Same bridge shape as the
   viewer host's (viewer_host.js): forward inside the frame, act in the host. */
function withShortcutBridge(html) {
    const shim = `<script>
      (function(){
        function map(e){
          if (!(e.ctrlKey || e.metaKey) || e.altKey) return null;
          var k = e.key || '';
          if (k === '[' || e.code === 'BracketLeft') return 'sidebar';
          if (k === ']' || e.code === 'BracketRight') return 'splitview';
          if (k === 'PageUp') return 'tabprev';
          if (k === 'PageDown') return 'tabnext';
          return null;
        }
        document.addEventListener('keydown', function(e){
          var key = map(e);
          if (!key) return;
          e.preventDefault();
          e.stopPropagation();
          parent.postMessage({ __ionHtmlPreview: true, type: 'shortcut', key: key }, '*');
        }, true);
      })();
    <\/script>`;
    if (/<head[^>]*>/i.test(html)) return html.replace(/<head[^>]*>/i, m => m + shim);
    return shim + html;
}

// The frame is sandboxed without allow-same-origin, so its contentDocument is
// unreachable — the message event is the only channel. Identity is checked by
// source window: this iframe element is the one and only thing that can post as
// __ionHtmlPreview. Keys are whitelisted by handleGlobalShortcut itself.
window.addEventListener('message', (e) => {
    const msg = e.data;
    if (!msg || msg.__ionHtmlPreview !== true || msg.type !== 'shortcut') return;
    if (!htmlPreviewFrame || e.source !== htmlPreviewFrame.contentWindow) return;
    // Ignore when the preview is not the visible surface.
    if (htmlPreviewFrame.style.display === 'none') return;
    handleGlobalShortcut(msg.key);
});

// --- AST_EXPORTS_START ---
window.updateHtmlPreview = updateHtmlPreview;
// --- AST_EXPORTS_END ---

// --- updateMarkdownPreview.js ---
async function updateMarkdownPreview(filepath, content, opts = {}) {
    const mdContainer = document.getElementById('markdown-preview-container');
    if (!mdContainer) return;

    let latestContent = content;
    if (latestContent === undefined) {
        const model = typeof monacoModels !== 'undefined' ? monacoModels.get(filepath) : null;
        if (model) {
            latestContent = model.getValue();
        } else {
            latestContent = await window.readFileContent(filepath);
        }
        if (latestContent === undefined || latestContent === null) {
            latestContent = '';
        }
    }

    const renderKey = `${filepath}\0${latestContent.length}\0${typeof hashString === 'function' ? hashString(latestContent) : latestContent.slice(0, 128)}`;
    if (!opts.force && mdContainer.dataset.renderedKey === renderKey && mdContainer.firstElementChild) {
        return;
    }

    const scrollPos = mdContainer.dataset.renderedPath === filepath ? mdContainer.scrollTop : 0;
    mdContainer.innerHTML = `<div class="md-content">${window.formatMarkdownSnippet(latestContent, filepath, { wikiLinks: true, renderFrontmatter: true })}</div>`;
    mdContainer.dataset.renderedPath = filepath || '';
    mdContainer.dataset.renderedKey = renderKey;
    mdContainer.scrollTop = scrollPos;
    if (window.resolveMarkdownImages) {
        await window.resolveMarkdownImages(mdContainer, filepath);
    }
}

// --- AST_EXPORTS_START ---
window.updateMarkdownPreview = updateMarkdownPreview;
// --- AST_EXPORTS_END ---

// --- withDirtyTrackingSuppressed.js ---
function withDirtyTrackingSuppressed(fn) {
    state.suppressDirtyTracking = true;
    try {
        fn();
    } finally {
        state.suppressDirtyTracking = false;
    }
}

// --- AST_EXPORTS_START ---
window.withDirtyTrackingSuppressed = withDirtyTrackingSuppressed;
// --- AST_EXPORTS_END ---

// --- withStorageShim.js ---
function withStorageShim(html) {
    const shim = `<script>
      (function(){
        try { localStorage.getItem('x'); return; } catch(e) {}
        var mem = Object.create(null);
        var fake = {
          getItem: function(k){ return Object.prototype.hasOwnProperty.call(mem,k) ? mem[k] : null; },
          setItem: function(k,v){ mem[k] = String(v); },
          removeItem: function(k){ delete mem[k]; },
          clear: function(){ for (var k in mem) delete mem[k]; },
          key: function(i){ return Object.keys(mem)[i] || null; },
          get length(){ return Object.keys(mem).length; }
        };
        try {
          Object.defineProperty(window, 'localStorage', { value: fake, configurable: true });
          Object.defineProperty(window, 'sessionStorage', { value: fake, configurable: true });
        } catch(e) { /* fall through: some content may still read the real one and fail */ }
      })();
    <\/script>`;
    // Insert right after <head> if present, else prepend.
    if (/<head[^>]*>/i.test(html)) return html.replace(/<head[^>]*>/i, m => m + shim);
    return shim + html;
}

// --- AST_EXPORTS_START ---
window.withStorageShim = withStorageShim;
window.withShortcutBridge = withShortcutBridge;
// --- AST_EXPORTS_END ---

// --- workspaceLeaseUI.js ---
function _formatLeaseAge(ageMs) {
    const sec = Math.max(0, Math.floor((ageMs || 0) / 1000));
    if (sec < 60) return `${Math.max(1, sec)}s`;
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min}m`;
    const hr = Math.floor(min / 60);
    return `${hr}h`;
}

function _ensureLeaseBannerBound(banner) {
    if (!banner || banner._leaseBound) return;
    banner._leaseBound = true;

    const refreshBtn = document.getElementById('btn-lease-refresh');
    const takeoverBtn = document.getElementById('btn-lease-takeover');
    const closeBtn = document.getElementById('btn-lease-close');

    if (refreshBtn) {
        refreshBtn.addEventListener('click', async () => {
            if (refreshBtn.disabled) return;
            refreshBtn.disabled = true;
            try {
                if (typeof window.remoteRefreshReadOnlyWorkspace === 'function') {
                    await window.remoteRefreshReadOnlyWorkspace();
                }
            } finally {
                updateWorkspaceLeaseBanner();
            }
        });
    }

    if (takeoverBtn) {
        takeoverBtn.addEventListener('click', () => {
            if (takeoverBtn.disabled) return;
            if (typeof window.remoteTakeOverWorkspace === 'function') {
                window.remoteTakeOverWorkspace();
            }
        });
    }

    if (closeBtn) {
        closeBtn.addEventListener('click', () => {
            if (closeBtn.disabled) return;
            const exitBtn = document.getElementById('btn-exit-workspace');
            if (exitBtn) exitBtn.click();
            else if (typeof window.closeWorkspace === 'function') window.closeWorkspace();
        });
    }
}

function updateWorkspaceLeaseBanner() {
    const banner = document.getElementById('workspace-lease-banner');
    if (!banner) return;
    _ensureLeaseBannerBound(banner);

    const lease = typeof window.getWorkspaceLeaseState === 'function'
        ? window.getWorkspaceLeaseState()
        : null;

    const shouldShow = !!(window.rootHandle && lease && (lease.mode === 'readonly' || lease.revoking));
    if (!shouldShow) {
        banner.style.display = 'none';
        banner.classList.remove('is-busy', 'is-free', 'is-revoking');
        return;
    }

    const msgEl = document.getElementById('workspace-lease-msg');
    const refreshBtn = document.getElementById('btn-lease-refresh');
    const takeoverBtn = document.getElementById('btn-lease-takeover');
    const closeBtn = document.getElementById('btn-lease-close');
    const takeoverLabel = takeoverBtn ? takeoverBtn.querySelector('span:last-child') : null;

    const holder = lease.holder || null;
    const label = (holder && holder.label) ? holder.label : 'another window';

    let text = '';
    if (lease.revoking) {
        text = 'Handing over…';
    } else if (!holder) {
        text = 'The other window closed. Take Over to edit.';
    } else if (holder.busy) {
        text = `${label} is generating a response. Read-only.`;
    } else if (lease.revoked) {
        text = `Control moved to ${label}. This window is read-only.`;
    } else if (lease.myClientId && holder.clientId && holder.clientId === lease.myClientId) {
        text = 'Open in another tab of this browser. This tab is read-only.';
    } else {
        const ageText = _formatLeaseAge(holder.ageMs);
        text = `Open in ${label} (active ${ageText} ago). Read-only.`;
    }

    if (msgEl) msgEl.textContent = text;

    const disableAll = !!lease.revoking;
    const disableActions = disableAll || !!lease.takingOver;
    if (refreshBtn) refreshBtn.disabled = disableActions;
    if (takeoverBtn) takeoverBtn.disabled = disableActions;
    if (closeBtn) closeBtn.disabled = disableAll;
    if (takeoverLabel) {
        takeoverLabel.textContent = lease.takingOver ? 'Taking over…' : 'Take Over';
    }

    banner.classList.toggle('is-revoking', !!lease.revoking);
    banner.classList.toggle('is-busy', !lease.revoking && !!(holder && holder.busy));
    banner.classList.toggle('is-free', !lease.revoking && !holder);
    banner.style.display = 'flex';
}

function setWorkspaceReadOnly(ro) {
    const isRO = !!ro;
    document.body.classList.toggle('workspace-readonly', isRO);

    if (typeof monacoEditor !== 'undefined' && monacoEditor) {
        try { monacoEditor.updateOptions({ readOnly: isRO }); } catch (e) {}
    }
    if (typeof monacoDiffEditor !== 'undefined' && monacoDiffEditor) {
        try {
            monacoDiffEditor.updateOptions({ readOnly: isRO });
            const modEd = typeof monacoDiffEditor.getModifiedEditor === 'function'
                ? monacoDiffEditor.getModifiedEditor()
                : null;
            if (modEd) modEd.updateOptions({ readOnly: isRO });
        } catch (e) {}
    }

    const cmdEl = document.getElementById('cmd');
    if (cmdEl) {
        cmdEl.disabled = isRO;
        if (isRO) {
            cmdEl.placeholder = 'Read-only, Take Over to chat';
        } else {
            const cfg = (typeof MODE_CONFIG !== 'undefined' && state && MODE_CONFIG[state.mode])
                || (typeof MODE_CONFIG !== 'undefined' && MODE_CONFIG.code);
            cmdEl.placeholder = (cfg && cfg.placeholder) || 'Ask agent or type / for commands, @ for files...';
        }
    }

    if (window.viewerHost && typeof window.viewerHost.notifyReadOnlyChanged === 'function') {
        window.viewerHost.notifyReadOnlyChanged(isRO);
    }

    updateWorkspaceLeaseBanner();
}

// --- AST_EXPORTS_START ---
window.setWorkspaceReadOnly = setWorkspaceReadOnly;
window.updateWorkspaceLeaseBanner = updateWorkspaceLeaseBanner;
// --- AST_EXPORTS_END ---

// --- keyboardShortcuts.js ---
/* Map a keydown to one of the app-level chrome shortcuts, or null.
   `e.code` is checked alongside `e.key` because a frame (or a non-US layout) can
   hand us a dead `e.key` while still reporting which physical key went down. */
function globalShortcutForKeyEvent(e) {
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return null;
    const k = e.key || '';
    if (k === '[' || e.code === 'BracketLeft') return 'sidebar';
    if (k === ']' || e.code === 'BracketRight') return 'splitview';
    if (k === 'PageUp') return 'tabprev';
    if (k === 'PageDown') return 'tabnext';
    return null;
}

/* The app-level chrome shortcuts, callable from anywhere.

   Kept separate from the keydown listener because a sandboxed viewer iframe
   (html preview, csv, workflow, model3d, ...) swallows its own key events: a
   keydown dispatched inside a frame never reaches the parent document, not even
   in capture phase. Those surfaces reach us through the viewer bridge instead
   (viewer_host.js posts {type:'shortcut', key} and calls this), so Ctrl+[ keeps
   working while a preview has focus — and, importantly, Cmd+[ no longer falls
   through to the browser's Back. Returns true when handled. */
function handleGlobalShortcut(key) {
    // Ctrl+[ or Cmd+[ -> Toggle Sidebar
    if (key === 'sidebar') {
        if (!window.rootHandle) return false;
        const sidebar = document.getElementById('sidebar');
        if (sidebar && window.setSidebarCollapsed) {
            window.setSidebarCollapsed(!sidebar.classList.contains('collapsed'));
        } else {
            const collapseBtn = document.getElementById('btn-sidebar-collapse');
            if (collapseBtn) collapseBtn.click();
        }
        return true;
    }

    // Ctrl+] or Cmd+] -> Toggle Widescreen Split View
    if (key === 'splitview') {
        const current = AppConfig.get('split-view-enabled') === 'true';
        AppConfig.set('split-view-enabled', current ? 'false' : 'true');
        const sw = document.getElementById('settings-split-view');
        if (sw) setDuoSwitch(sw, !current);
        if (window.applySplitView) window.applySplitView();
        return true;
    }

    // Ctrl+PageUp / Ctrl+PageDown -> Cycle Tabs
    if (key === 'tabprev' || key === 'tabnext') {
        const isSplit = document.body.classList.contains('split-view-active');
        let tabs = state.openTabs || [];

        // In split view, the chat tab is pinned left, so we only cycle file tabs on the right
        if (isSplit) {
            tabs = tabs.filter(t => t !== 'chat');
        }

        if (tabs.length > 1) {
            let currentIdx = tabs.indexOf(state.activeTab);

            // If somehow the active tab isn't in our valid list, pick a sensible starting point
            if (currentIdx === -1) currentIdx = 0;

            const nextIdx = key === 'tabnext'
                ? (currentIdx + 1) % tabs.length
                : (currentIdx - 1 + tabs.length) % tabs.length;

            switchTab(tabs[nextIdx]);
        }
        return true;
    }

    return false;
}

document.addEventListener('keydown', (e) => {
    const key = globalShortcutForKeyEvent(e);
    if (!key) return;
    if (!handleGlobalShortcut(key)) return;
    e.preventDefault();
    // This also overrides the browser's own use of these keys (Cmd+[ = Back,
    // Ctrl+PageUp/Down = tab history).
    e.stopPropagation();
}, true); // Use capture phase to intercept the keys before the Monaco editor can

// --- AST_EXPORTS_START ---
window.globalShortcutForKeyEvent = globalShortcutForKeyEvent;
window.handleGlobalShortcut = handleGlobalShortcut;
// --- AST_EXPORTS_END ---

// --- goToShortcuts.js ---
(function initGoToShortcuts() {
    const GO_TIMEOUT_MS = 1200;
    let gPendingAt = 0;

    function isEditable(el) {
        if (!el || el === document.body || el === document.documentElement) return false;
        if (el.isContentEditable) return true;
        const tag = el.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
        return !!(el.closest && el.closest('.monaco-editor, [contenteditable="true"], [contenteditable=""]'));
    }

    function blockingModalOpen() {
        const flex = ['yesno-modal-overlay', 'settings-modal-overlay', 'cleardata-modal-overlay', 'webdav-modal-overlay'];
        const block = ['model-picker-overlay', 'model-select-overlay', 'explorer-context-menu'];
        const visible = ['msg-delete-modal-overlay', 'msg-edit-modal-overlay'];
        const byId = (id) => document.getElementById(id);
        if (flex.some(id => byId(id)?.style.display === 'flex')) return true;
        if (block.some(id => byId(id)?.style.display === 'block')) return true;
        if (visible.some(id => byId(id)?.classList.contains('visible'))) return true;
        return false;
    }

    document.addEventListener('keydown', (e) => {
        if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.isComposing) { gPendingAt = 0; return; }
        if (isEditable(e.target) || isEditable(document.activeElement)) { gPendingAt = 0; return; }
        if (!window.rootHandle) { gPendingAt = 0; return; }

        if (e.key === 'g' && !e.shiftKey && !e.repeat) { gPendingAt = Date.now(); return; }

        const pending = gPendingAt && (Date.now() - gPendingAt) <= GO_TIMEOUT_MS;
        gPendingAt = 0;
        if (!pending || e.shiftKey || blockingModalOpen()) return;

        if (e.key === 'c') {
            e.preventDefault();
            if (typeof window.showSessionPopover === 'function') window.showSessionPopover();
        } else if (e.key === 'w') {
            e.preventDefault();
            if (typeof window.showWorkspacePopover === 'function') window.showWorkspacePopover();
        }
    });
})();
