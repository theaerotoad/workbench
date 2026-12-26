/* ---- Monaco theme (re-applied when the accent changes) ---- */
function defineMonacoThemes() {
    if (!MONACO || !MONACO.editor || !MONACO.editor.defineTheme) return;
    const accent = currentAccent();
    const cls = document.documentElement.classList;
    /* Three-way palette instead of an isLight boolean, so a third theme can
       never silently fall through to dark. Medium is a dark-variant theme: it
       keeps base 'vs-dark' (light text) and only re-points the surfaces to the
       brown ramp used by styles/theme-medium.css. The rules[] syntax hues are
       One-Dark and mostly still clear 3:1 on brown, but two do not — those are
       lifted per-theme via kw/cm below rather than shared.
       bg/fg/hl/sel/line/ws mirror --bg-main/--fg/--bg-panel/--bg-card, and keep
       dark's DIRECTION: line-highlight, selection and whitespace all sit ABOVE
       the editor background, never below it.
       `kw`/`cm` are the two One-Dark syntax hues that fall below 3:1 once the
       background rises to brown (keyword 2.89:1, comment 1.93:1) — they are
       lifted here, hue preserved (286deg -> 287deg, 232deg -> 231deg). The rest
       of the One-Dark set still clears 3:1 on brown and is left untouched. */
    const pal = cls.contains('theme-medium')
        ? { base: 'vs-dark', bg: '#554b41', fg: '#f4efea', hl: '#5c5147', sel: '#6b6053',
            line: '#a89b8c', ws: '#6b6053', kw: 'cc86e0', cm: '9da0b2' }
        : cls.contains('theme-light')
        ? { base: 'vs', bg: '#ffffff', fg: '#1e1e24', hl: '#f0f0f4', sel: '#e0e0e6',
            line: '#a0a0b0', ws: '#e0e0e6', kw: 'c678dd', cm: '737791' }
        : { base: 'vs-dark', bg: '#0e0e10', fg: '#dcdfe7', hl: '#17171a', sel: '#2e2e2e',
            line: '#5a5a5a', ws: '#2e2e2e', kw: 'c678dd', cm: '737791' };
    MONACO.editor.defineTheme('agent2-dark', {
        base: pal.base,
        inherit: true,
        rules: [
            { token: '', background: pal.bg.slice(1), foreground: pal.fg.slice(1) },
            { token: 'keyword', foreground: pal.kw, fontStyle: 'bold' },
            { token: 'string', foreground: '98c379' },
            { token: 'number', foreground: 'd19a66' },
            { token: 'comment', foreground: pal.cm, fontStyle: 'italic' },
            { token: 'type', foreground: 'e5c07b' },
            { token: 'function', foreground: '61afef' },
            { token: 'identifier', foreground: pal.fg.slice(1) }
        ],
        colors: {
            'editor.background': pal.bg,
            'editor.foreground': pal.fg,
            'editor.lineHighlightBackground': pal.hl,
            'editor.selectionBackground': pal.sel,
            'editorCursor.foreground': accent,
            'editorWhitespace.foreground': pal.ws,
            'editorLineNumber.foreground': pal.line,
            'editorLineNumber.activeForeground': accent,
            'editorGutter.background': pal.bg,
            'minimap.background': pal.bg,
            'diffEditor.insertedTextBackground': '#98c37922',
            'diffEditor.removedTextBackground': '#e06c7522'
        }
    });
    /* Name stays 'agent2-dark' in all three themes — consumers at :97 and :191
       create their editors with it, so only re-running this function (which
       applyTheme() does) is needed when the theme flips. */
    MONACO.editor.setTheme('agent2-dark');
}

/* ---- Word wrap ----
   The single source of truth for the `editor-word-wrap` setting. Everything that
   needs the Monaco spelling of it goes through here rather than re-deriving it,
   so a change made in the settings panel, at workspace open, or during remote
   hydration can be pushed to the live editors without a reload. */
function wordWrapValue() {
    return window.AppConfig.get('editor-word-wrap') === 'true' ? 'on' : 'off';
}

/* Push the word-wrap setting onto every live Monaco surface.
   Idempotent, so callers may run it as often as they like. Two options are
   needed, not one: `wordWrap` on the two sub-editors wraps ordinary lines, but
   the diff editor has its own `diffWordWrap` (monaco >= 0.52, default 'off')
   which governs lines *inside* a changed region — setting only the former is
   why diffs used to ignore the setting. Note that `diffWordWrap: 'on'` makes
   Monaco render the inline diff side-by-side; inline diff cannot wrap. */
function applyWordWrapToMonaco() {
    const wv = wordWrapValue();
    if (window.monacoEditor) {
        window.monacoEditor.updateOptions({ wordWrap: wv });
    }
    if (window.monacoDiffEditor) {
        window.monacoDiffEditor.updateOptions({ diffWordWrap: wv });
        window.monacoDiffEditor.getModifiedEditor().updateOptions({ wordWrap: wv });
        window.monacoDiffEditor.getOriginalEditor().updateOptions({ wordWrap: wv });
    }
}

function initMonaco() {
    return new Promise((resolve) => {
        let settled = false;
        const settle = () => {
            if (settled) return;
            settled = true;
            resolve();
        };
        const timeoutId = setTimeout(() => {
            console.warn('Monaco editor failed to load within 15s (CDN unreachable?) - continuing without it.');
            settle();
        }, 15000);

        try {
            window.require.config({ paths: { vs: 'https://cdn.jsdelivr.net/npm/monaco-editor@0.55.1/min/vs' } });
        } catch(e) {
            clearTimeout(timeoutId);
            settle();
            return;
        }
        window.MonacoEnvironment = {
            getWorkerUrl: () => `data:text/javascript;charset=utf-8,${encodeURIComponent("self.MonacoEnvironment={baseUrl:'https://cdn.jsdelivr.net/npm/monaco-editor@0.55.1/min/'};importScripts('https://cdn.jsdelivr.net/npm/monaco-editor@0.55.1/min/vs/base/worker/workerMain.js');")}`
        };
        window.require(['vs/editor/editor.main'], () => {
            try {
                MONACO = window.monaco;
                window.MONACO = MONACO; // constants.js snapshotted null at init; keep window in sync
                if (!MONACO || !MONACO.editor || typeof MONACO.editor.createModel !== 'function') {
                    throw new Error('Monaco loaded but editor API is incomplete');
                }

            defineMonacoThemes();

            const editorHost = document.getElementById('monaco-editor-container');
            const wordWrapConfig = wordWrapValue();
            monacoEditor = MONACO.editor.create(editorHost, {
                theme: 'agent2-dark',
                automaticLayout: true,
                fontSize: 13,
                fontFamily: "'JetBrains Mono', 'Fira Code', Consolas, monospace",
                fontLigatures: true,
                minimap: { enabled: true },
                scrollBeyondLastLine: false,
                smoothScrolling: false,
                cursorBlinking: 'smooth',
                cursorSmoothCaretAnimation: 'off',
                renderWhitespace: 'selection',
                bracketPairColorization: { enabled: true },
                glyphMargin: false,
                lineDecorationsWidth: 10,
                tabSize: 4,
                wordWrap: wordWrapConfig,
                readOnly: !!window.isWorkspaceReadOnly?.()
            });

            monacoEditor.addCommand(MONACO.KeyMod.CtrlCmd | MONACO.KeyCode.KeyS, () => {
                saveEditorFile();
            });

            monacoEditor.addAction({
                id: 'agent.referenceSelection',
                label: 'Reference in Prompt (@)',
                contextMenuGroupId: '1_modification',
                keybindings: [MONACO.KeyMod.CtrlCmd | MONACO.KeyCode.KeyR],
                run: (ed) => {
                    const sel = ed.getSelection();
                    const model = ed.getModel();
                    if (!sel || sel.isEmpty() || !model || !state.currentEditorPath) return;

                    const selectedCode = model.getValueInRange(sel);
                    attachReference({
                        type: 'snippet',
                        filepath: state.currentEditorPath,
                        startLine: sel.startLineNumber,
                        endLine: sel.endLineNumber,
                        code: selectedCode
                    });
                    
                    if (!document.body.classList.contains('split-view-active')) {
                        switchTab('chat');
                    }
                }
            });

            monacoEditor.onDidChangeModelContent(() => {
                if (state.currentEditorPath && !state.suppressDirtyTracking) {
                    markFileDirty(state.currentEditorPath);
                }
                scheduleGutterDiffUpdate();
            });

            let _lastPickerLine = -1;
            monacoEditor.onDidChangeCursorPosition((e) => {
                if (!state.currentEditorPath || !state.currentEditorPath.endsWith('models.json')) {
                    hideModelPickerWidget();
                    _lastPickerLine = -1;
                    return;
                }

                const line = e.position.lineNumber;
                const model = monacoEditor.getModel();
                if (!model) return;

                const lineContent = model.getLineContent(line);
                if (getModelValueEndPosition(lineContent)) {
                    if (line !== _lastPickerLine) {
                        _lastPickerLine = line;
                        showModelPickerWidget(line);
                    }
                } else {
                    if (_lastPickerLine !== -1) {
                        hideModelPickerWidget();
                        _lastPickerLine = -1;
                    }
                }
            });

            document.addEventListener('mousedown', (e) => {
                if (!_modelPickerState || !_modelPickerState.visible) return;
                if (modelPickerDropdown.contains(e.target)) return;
                const widgetNode = document.querySelector('.inline-model-picker-btn');
                if (widgetNode && widgetNode.contains(e.target)) return;
                const mmTrigger = e.target.closest && e.target.closest('.mm-model-search-btn');
                if (mmTrigger) return;
                hideModelPicker();
            });

            const diffHost = document.getElementById('monaco-diff-container');
            const initialReadOnly = !!window.isWorkspaceReadOnly?.();
            monacoDiffEditor = MONACO.editor.createDiffEditor(diffHost, {
                theme: 'agent2-dark',
                automaticLayout: true,
                fontSize: 13,
                fontFamily: "'JetBrains Mono', 'Fira Code', Consolas, monospace",
                readOnly: initialReadOnly,
                originalEditable: false,
                renderSideBySide: state.diffSideBySide,
                renderMarginRevertIcon: true,
                glyphMargin: true,
                diffCodeLens: true,
                scrollBeyondLastLine: false,
                smoothScrolling: false,
                enableSplitViewResizing: true,
                renderIndicators: true,
                ignoreTrimWhitespace: false,
                diffWordWrap: wordWrapConfig
            });
            monacoDiffEditor.getModifiedEditor().updateOptions({ wordWrap: wordWrapConfig, readOnly: initialReadOnly });
            monacoDiffEditor.getOriginalEditor().updateOptions({ wordWrap: wordWrapConfig });

            monacoDiffEditor.getModifiedEditor().addCommand(MONACO.KeyMod.CtrlCmd | MONACO.KeyCode.KeyS, () => {
                saveDiffModifiedFile();
            });

            monacoDiffEditor.getOriginalEditor().addCommand(MONACO.KeyMod.CtrlCmd | MONACO.KeyCode.KeyS, () => {
                saveDiffModifiedFile();
            });

            if (window.state && window.state.activeTab && window.state.activeTab !== 'chat') {
                window.switchTab(window.state.activeTab, { keepFocus: true }).catch(console.error);
            } else {
                requestAnimationFrame(() => {
                    if (window.monacoEditor) window.monacoEditor.layout();
                });
            }

            // Settings may have been hydrated (server state, .agent/config.json) after
            // AppConfig.load() but while Monaco was still loading asynchronously, so
            // apply once more now that both editors exist.
            applyWordWrapToMonaco();

            clearTimeout(timeoutId);
            settle();
            } catch(e) {
                console.warn('Monaco editor failed to initialize:', e.message);
                clearTimeout(timeoutId);
                settle();
            }
        }, (err) => {
            console.warn('Monaco editor failed to load:', err && err.message ? err.message : err);
            clearTimeout(timeoutId);
            settle();
        });
    });
}

function _ensureGutterDiffEditor() {
    if (_gutterDiffEditor) return _gutterDiffEditor;
    _gutterDiffHost = document.createElement('div');
    _gutterDiffHost.style.position = 'absolute';
    _gutterDiffHost.style.width = '1px';
    _gutterDiffHost.style.height = '1px';
    _gutterDiffHost.style.top = '-9999px';
    _gutterDiffHost.style.left = '-9999px';
    _gutterDiffHost.style.visibility = 'hidden';
    document.body.appendChild(_gutterDiffHost);
    _gutterDiffEditor = MONACO.editor.createDiffEditor(_gutterDiffHost, {
        automaticLayout: false,
        renderSideBySide: false,
        ignoreTrimWhitespace: false
    });
    return _gutterDiffEditor;
}

function scheduleGutterDiffUpdate() {
    if (_gutterDiffTimer) clearTimeout(_gutterDiffTimer);
    _gutterDiffTimer = setTimeout(updateGutterDiffMarkers, 250);
}

function clearGutterDiffMarkers() {
    if (monacoEditor && _gutterDecorationIds.length) {
        _gutterDecorationIds = monacoEditor.deltaDecorations(_gutterDecorationIds, []);
    }
}

function updateGutterDiffMarkers() {
    if (!monacoEditor || !MONACO || !state.currentEditorPath) return;
    const filepath = state.currentEditorPath;
    const model = monacoEditor.getModel();
    if (!model) return;

    const originalContent = registry.originalFiles ? registry.originalFiles[filepath] : undefined;
    if (originalContent === undefined && !state.modifiedFiles.has(filepath)) {
        clearGutterDiffMarkers();
        return;
    }

    const baseline = originalContent !== undefined ? originalContent : '';

    const diffEditor = _ensureGutterDiffEditor();
    const originalModel = MONACO.editor.createModel(baseline, model.getLanguageId ? model.getLanguageId() : undefined);
    diffEditor.setModel({ original: originalModel, modified: model });

    const applyFromChanges = () => {
        const changes = diffEditor.getLineChanges() || [];
        const decorations = [];
        if (originalContent === undefined && model.getLineCount() > 0) {
            for (let i = 1; i <= model.getLineCount(); i++) {
                decorations.push(_makeDiffDecoration(i, i, 'added'));
            }
        } else {
            for (const change of changes) {
                const modStart = change.modifiedStartLineNumber;
                const modEnd = change.modifiedEndLineNumber;
                const origStart = change.originalStartLineNumber;
                const origEnd = change.originalEndLineNumber;

                if (modEnd === 0 && origEnd > 0) {
                    decorations.push(_makeDiffDecoration(Math.max(modStart, 1), Math.max(modStart, 1), 'deleted'));
                } else if (origEnd === 0 && modEnd > 0) {
                    decorations.push(_makeDiffDecoration(modStart, modEnd, 'added'));
                } else if (modEnd > 0) {
                    decorations.push(_makeDiffDecoration(modStart, modEnd, 'modified'));
                }
            }
        }

        if (state.currentEditorPath === filepath && monacoEditor.getModel() === model) {
            _gutterDecorationIds = monacoEditor.deltaDecorations(_gutterDecorationIds, decorations);
        }
        diffEditor.setModel(null);
        originalModel.dispose();
    };

    const existing = diffEditor.getLineChanges();
    if (existing !== null) {
        applyFromChanges();
    } else {
        const sub = diffEditor.onDidUpdateDiff(() => {
            sub.dispose();
            applyFromChanges();
        });
    }
}

// --- AST_EXPORTS_START ---
window.defineMonacoThemes = defineMonacoThemes;
window.wordWrapValue = wordWrapValue;
window.applyWordWrapToMonaco = applyWordWrapToMonaco;
window.initMonaco = initMonaco;
window._ensureGutterDiffEditor = _ensureGutterDiffEditor;
window.scheduleGutterDiffUpdate = scheduleGutterDiffUpdate;
window.clearGutterDiffMarkers = clearGutterDiffMarkers;
window.updateGutterDiffMarkers = updateGutterDiffMarkers;
// --- AST_EXPORTS_END ---
