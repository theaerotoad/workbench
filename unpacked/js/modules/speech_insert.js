// Target snapshots and insertion for speech dictation.

function captureSpeechTarget() {
    const active = document.activeElement;
    const state = window.state;
    const mainEditor = window.monacoEditor;
    const diff = window.monacoDiffEditor;
    const diffEditor = diff?.getModifiedEditor?.();
    const diffOriginalEditor = diff?.getOriginalEditor?.();
    const mainFocused = !!mainEditor?.getDomNode?.()?.contains(active);
    const diffFocused = !!diffEditor?.getDomNode?.()?.contains(active);
    const diffOriginalFocused = !!diffOriginalEditor?.getDomNode?.()?.contains(active);

    // Monaco uses a hidden textarea for keyboard input. Check editor DOM
    // containment before the generic field branch so that textarea is never
    // mistaken for a normal editable field.
    if (mainFocused) {
        if (String(state?.activeTab || '').startsWith('filediff:')) {
            return { kind: 'unsupported', message: 'The main editor is not the active file tab. Your transcript is still in the dialog.' };
        }
        return captureMonacoTarget(mainEditor, state?.currentEditorPath, false);
    }
    if (diffFocused) return captureMonacoTarget(diffEditor, state?.currentDiffFilepath, true);
    if (diffOriginalFocused || active?.closest?.('.monaco-editor')) {
        return { kind: 'unsupported', message: 'The original or read-only editor pane cannot receive dictated text. Your transcript is still in the dialog.' };
    }

    if (active === window.input || active === document.getElementById('cmd')) {
        return { kind: 'composer', sessionId: state?.activeSessionId, revision: state?.composerRevision || 0 };
    }
    if (active && /^(INPUT|TEXTAREA)$/.test(active.tagName) && !active.disabled && !active.readOnly) {
        const supportsSelection = typeof active.selectionStart === 'number';
        return {
            kind: 'field', element: active,
            start: supportsSelection ? active.selectionStart : active.value.length,
            end: supportsSelection ? active.selectionEnd : active.value.length,
            value: active.value
        };
    }
    return { kind: 'composer', sessionId: state?.activeSessionId, revision: state?.composerRevision || 0 };
}

function captureMonacoTarget(editor, filepath, isDiff) {
    const model = editor?.getModel();
    if (!model || !filepath) {
        return { kind: 'unsupported', message: 'The focused editor has no active file target. Your transcript is still in the dialog.' };
    }
    const readOnlyOption = window.monaco?.EditorOption?.readOnly;
    if (window.isWorkspaceReadOnly?.() || (readOnlyOption !== undefined && editor.getOption?.(readOnlyOption))) {
        return { kind: 'unsupported', message: 'The focused editor is read-only. Your transcript is still in the dialog.' };
    }
    const selection = editor.getSelection();
    return {
        kind: 'monaco', editor, model, filepath, isDiff,
        modelUri: model.uri.toString(),
        range: selection ? {
            startLineNumber: selection.startLineNumber,
            startColumn: selection.startColumn,
            endLineNumber: selection.endLineNumber,
            endColumn: selection.endColumn
        } : null
    };
}

function insertCapturedSpeechTarget(target, text) {
    if (!target) throw new Error('No speech insertion target was captured.');
    if (target.kind === 'unsupported') throw new Error(target.message || 'The original insertion target is not supported.');
    if (target.kind === 'field') {
        const element = target.element;
        if (!document.contains(element) || element.value !== target.value || element.disabled || element.readOnly) {
            throw new Error('The original text field changed or is no longer available. Your transcript is still in the dialog.');
        }
        const start = Math.max(0, Math.min(target.start, element.value.length));
        const end = Math.max(start, Math.min(target.end, element.value.length));
        element.value = element.value.slice(0, start) + text + element.value.slice(end);
        const caret = start + text.length;
        element.focus();
        if (typeof element.setSelectionRange === 'function') element.setSelectionRange(caret, caret);
        element.dispatchEvent(new Event('input', { bubbles: true }));
        return;
    }
    if (target.kind === 'monaco') {
        const state = window.state;
        const activePath = target.isDiff ? state?.currentDiffFilepath : state?.currentEditorPath;
        if (target.editor?.getModel() !== target.model || target.model.uri.toString() !== target.modelUri || activePath !== target.filepath) {
            throw new Error('The original editor or file changed. Your transcript is still in the dialog.');
        }
        const readOnlyOption = window.monaco?.EditorOption?.readOnly;
        if (window.isWorkspaceReadOnly?.() || (readOnlyOption !== undefined && target.editor.getOption?.(readOnlyOption))) {
            throw new Error('The original editor is read-only. Your transcript is still in the dialog.');
        }
        const Range = window.monaco?.Range;
        if (!Range) throw new Error('Monaco is not available. Your transcript is still in the dialog.');
        const range = target.range ? new Range(
            target.range.startLineNumber, target.range.startColumn,
            target.range.endLineNumber, target.range.endColumn
        ) : target.model.getFullModelRange();
        target.editor.executeEdits('speech-dictation', [{ range: target.model.validateRange(range), text }]);
        target.editor.focus();
        return;
    }
    if (target.kind === 'composer') {
        if (window.state?.activeSessionId !== target.sessionId || (window.state?.composerRevision || 0) !== target.revision || typeof window.insertSpeechIntoComposer !== 'function') {
            throw new Error('The chat session changed. Your transcript is still in the dialog.');
        }
        window.insertSpeechIntoComposer(text);
        return;
    }
    throw new Error('The original insertion target is not supported.');
}

// --- AST_EXPORTS_START ---
window.captureSpeechTarget = captureSpeechTarget;
window.insertCapturedSpeechTarget = insertCapturedSpeechTarget;
// --- AST_EXPORTS_END ---

export { captureSpeechTarget, insertCapturedSpeechTarget };
