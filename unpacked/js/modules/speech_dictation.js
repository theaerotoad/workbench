import { SpeechAudioController } from './speech_audio.js';
import { SpeechTranscriptionQueue } from './speech_transcription.js';
import { captureSpeechTarget, insertCapturedSpeechTarget } from './speech_insert.js';

let speechSession = null;
let speechInitialized = false;
let speechFocusRestore = null;
let speechPointerOpen = null;

function speechElements() {
    return {
        overlay: document.getElementById('speech-dictation-overlay'),
        text: document.getElementById('speech-dictation-text'),
        modal: document.getElementById('speech-dictation-modal'),
        status: document.getElementById('speech-dictation-status'),
        pill: document.getElementById('speech-dictation-status-pill'),
        pillLabel: document.getElementById('speech-dictation-pill-label'),
        indicator: document.getElementById('speech-dictation-indicator'),
        micBadge: document.getElementById('speech-dictation-mic-badge'),
        error: document.getElementById('speech-dictation-error'),
        wordCount: document.getElementById('speech-dictation-word-count'),
        detail: document.getElementById('speech-dictation-detail'),
        detailText: document.getElementById('speech-dictation-detail-text'),
        micToggle: document.getElementById('speech-dictation-mic-toggle'),
        micToggleIcon: document.querySelector('#speech-dictation-mic-toggle .icon'),
        micToggleLabel: document.getElementById('speech-dictation-mic-toggle-label'),
        hintRecord: document.getElementById('speech-dictation-hint-record'),
        hintResume: document.getElementById('speech-dictation-hint-resume'),
        insert: document.getElementById('speech-dictation-insert'),
        cancel: document.getElementById('speech-dictation-cancel'),
        close: document.getElementById('speech-dictation-close'),
        button: document.getElementById('btn-speech-dictation')
    };
}

function speechPillLabel(state, session) {
    switch (state) {
        case 'initializing': return 'Opening microphone…';
        case 'speaking': return 'Speech detected';
        case 'listening': return 'Listening · Quiet';
        case 'processing': return session?.speaking ? 'Speech detected' : 'Transcribing…';
        case 'stopping': return 'Stopping…';
        case 'stopped': return 'Mic off';
        case 'error': return 'Needs attention';
        case 'closing': return 'Closing…';
        default: return 'Mic off';
    }
}

function speechDetailText(state, session) {
    const pending = session?.pending || 0;
    switch (state) {
        case 'initializing': return 'Mic opening…';
        case 'speaking': return 'Mic live · Receiving speech';
        case 'listening': return 'Mic open · Speak whenever ready';
        case 'processing': return session?.speaking ? 'Mic live · Transcribing…' : `Transcribing ${pending || ''} segment${pending === 1 ? '' : 's'}…`.trim();
        case 'stopping': return 'Turning mic off…';
        case 'stopped': return 'Mic turned off · Safe to review & edit';
        case 'error': return 'Mic unavailable · Check the error above';
        case 'closing': return 'Closing…';
        default: return '';
    }
}

function speechWordCount(value) {
    const trimmed = String(value || '').trim();
    if (!trimmed) return '0 words';
    const count = trimmed.split(/\s+/).length;
    return `${count} word${count === 1 ? '' : 's'}`;
}

function isSpeechDictationOpen() {
    return !!speechSession && speechSession.state !== 'idle';
}

function speechCanStop() {
    return ['initializing', 'listening', 'processing', 'stopping'].includes(speechSession?.state);
}

function isSpeechDictationRecording() {
    return speechCanStop();
}

function speechStatusMessage() {
    const session = speechSession;
    if (!session) return '';
    const pending = session.pending || 0;
    const transcribing = pending > 0
        ? `Transcribing ${pending} segment${pending === 1 ? '' : 's'}…`
        : 'Transcribing speech…';
    switch (session.state) {
        case 'initializing': return 'Opening microphone…';
        case 'listening': return session.speaking ? 'Speech detected — keep talking…' : 'Listening — speak now';
        case 'processing': return session.speaking ? `Speech detected — ${transcribing}` : transcribing;
        case 'stopping': return 'Stopping recording…';
        case 'stopped': return pending > 0
            ? `Recording stopped. ${transcribing}. Double Right Ctrl to resume.`
            : 'Recording stopped — double Right Ctrl to resume, or edit and insert';
        case 'error': return 'Dictation needs attention';
        default: return '';
    }
}

function updateSpeechUI() {
    const elements = speechElements();
    if (!elements.overlay) return;
    const session = speechSession;
    const state = session?.state || 'idle';
    const visualState = session?.speaking && state === 'listening' ? 'speaking' : state;
    const indicatorState = session?.speaking ? 'speaking' : state;
    const status = speechStatusMessage();
    if (elements.status) elements.status.textContent = status;
    if (elements.pillLabel) elements.pillLabel.textContent = speechPillLabel(visualState, session);
    if (elements.pill) elements.pill.setAttribute('aria-pressed', String(['initializing', 'listening', 'processing', 'speaking'].includes(visualState)));
    if (elements.modal) elements.modal.dataset.state = visualState;
    if (elements.modal) elements.modal.setAttribute('aria-busy', String(['initializing', 'processing', 'stopping'].includes(state)));
    if (elements.indicator) elements.indicator.dataset.state = indicatorState;
    if (elements.micBadge) elements.micBadge.dataset.state = visualState;
    if (elements.wordCount) elements.wordCount.textContent = speechWordCount(elements.text?.value || '');
    if (elements.detail) elements.detail.dataset.state = visualState;
    if (elements.detailText) elements.detailText.textContent = speechDetailText(visualState, session);
    if (elements.micToggle) {
        const busy = ['initializing', 'stopping', 'closing'].includes(state);
        elements.micToggle.disabled = busy || state === 'error';
        elements.micToggle.setAttribute('aria-pressed', String(!busy && state !== 'stopped' && state !== 'error'));
    }
    if (elements.micToggleIcon) elements.micToggleIcon.textContent = state === 'stopped' ? 'mic' : 'stop';
    if (elements.micToggleLabel) elements.micToggleLabel.textContent = state === 'stopped' ? 'Resume' : 'Stop';
    if (elements.hintRecord) elements.hintRecord.hidden = state === 'stopped';
    if (elements.hintResume) elements.hintResume.hidden = state !== 'stopped';
    if (elements.error) {
        const error = state === 'error'
            ? (session?.error || session?.transcriptionError || 'Dictation could not start.')
            : session?.transcriptionError || '';
        elements.error.textContent = error;
        elements.error.hidden = !error;
    }
    const active = isSpeechDictationOpen();
    elements.button?.classList.toggle('active', active);
    elements.button?.setAttribute('aria-pressed', String(active));
    if (elements.button) {
        const enabled = elements.button.getAttribute('aria-disabled') !== 'true';
        elements.button.title = active
            ? 'Dictation dialog is open — use Right Ctrl or the dialog controls'
            : enabled ? 'Dictate with microphone (double Right Ctrl)' : 'Enable Speech-to-text in Settings → Workspace';
    }
}

function appendSpeechText(text) {
    const elements = speechElements();
    const textarea = elements.text;
    if (!textarea || !text) return;
    const oldLength = textarea.value.length;
    const atEnd = textarea.selectionStart === oldLength && textarea.selectionEnd === oldLength;
    const separator = textarea.value && !/[\s]$/.test(textarea.value) ? ' ' : '';
    textarea.value += separator + text;
    if (atEnd) textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    updateSpeechUI();
}

function setSpeechState(state, error = '') {
    if (!speechSession) return;
    speechSession.state = state;
    speechSession.error = error;
    updateSpeechUI();
}

function teardownSpeechSession(commit) {
    const session = speechSession;
    if (!session) return;
    speechSession = null;
    window.speechTapDetector?.release();
    if (commit) session.audio.stopAndFlush();
    session.audio.cancel();
    session.transcription.invalidate();
    const elements = speechElements();
    if (elements.overlay) elements.overlay.style.display = 'none';
    document.removeEventListener('keydown', session.onKeyDown, true);
    window.removeEventListener('pagehide', session.onPageHide);
    updateSpeechUI();
    let inserted = false;
    if (commit && session.target) {
        try {
            insertCapturedSpeechTarget(session.target, session.textarea.value);
            inserted = true;
        } catch (error) {
            // A failed commit must not destroy the transcript. Recreate a review session.
            speechSession = session;
            session.state = 'error';
            session.error = error.message || String(error);
            if (elements.overlay) elements.overlay.style.display = 'flex';
            document.addEventListener('keydown', session.onKeyDown, true);
            window.addEventListener('pagehide', session.onPageHide);
            updateSpeechUI();
            elements.text.focus();
            return;
        }
    }
    if (!inserted && speechFocusRestore && document.contains(speechFocusRestore)) speechFocusRestore.focus();
    speechFocusRestore = null;
}

function onSpeechStatus(status, detail) {
    const session = speechSession;
    if (!session || ['stopping', 'stopped', 'error', 'closing'].includes(session.state)) return;
    session.speaking = detail === 'speaking';
    if (status === 'listening') {
        session.state = session.pending > 0 ? 'processing' : 'listening';
    }
    updateSpeechUI();
}

function onSpeechError(error) {
    if (!speechSession) return;
    speechSession.audio.cancel();
    setSpeechState('error', error.message || String(error));
}

function onTranscriptionError(message) {
    if (!speechSession || ['closing', 'error'].includes(speechSession.state)) return;
    speechSession.transcriptionError = message;
    updateSpeechUI();
}

async function openSpeechDictation(pointerOpen = null) {
    if (isSpeechDictationOpen()) {
        if (speechCanStop()) await stopSpeechRecording();
        else if (speechSession?.state === 'stopped') await resumeSpeechDictation();
        else speechElements().text?.focus();
        return;
    }
    if (window.AppConfig?.get('speech-to-text-enabled', 'false') !== 'true') {
        window.speechTapDetector?.release();
        window.showToast?.('Enable Speech-to-text in Settings → Workspace first.', 'info');
        return;
    }
    const elements = speechElements();
    if (!elements.overlay || !elements.text) {
        window.speechTapDetector?.release();
        return;
    }
    if (!pointerOpen) speechPointerOpen = null;
    speechFocusRestore = pointerOpen?.focus || document.activeElement;
    const target = pointerOpen?.target || captureSpeechTarget();
    const transcription = new SpeechTranscriptionQueue({
        onText: text => {
            if (!speechSession || speechSession.transcription !== transcription || ['closing', 'error'].includes(speechSession.state)) return;
            appendSpeechText(text);
            updateSpeechUI();
        },
        onError: onTranscriptionError,
        onPendingChange: pending => {
            if (!speechSession || speechSession.transcription !== transcription) return;
            speechSession.pending = pending;
            if (pending > 0 && ['listening', 'processing'].includes(speechSession.state)) {
                speechSession.state = 'processing';
            } else if (!pending && speechSession.state === 'processing' && speechSession.audio.active) {
                speechSession.state = 'listening';
            }
            updateSpeechUI();
        }
    });
    const createAudio = () => {
        let controller;
        controller = new SpeechAudioController({
            onStatus: (status, detail) => {
                if (speechSession?.audio === controller) onSpeechStatus(status, detail);
            },
            onSegment: blob => {
                if (!speechSession || speechSession.audio !== controller || speechSession.state === 'closing') return;
                speechSession.state = 'processing';
                speechSession.speaking = false;
                updateSpeechUI();
                transcription.enqueue(blob);
            },
            onStopped: () => {
                if (!speechSession || speechSession.audio !== controller) return;
                speechSession.state = 'stopped';
                speechSession.speaking = false;
                window.speechTapDetector?.suppress('stopped');
                updateSpeechUI();
                elements.text.focus();
            },
            onError: error => {
                if (speechSession?.audio === controller) onSpeechError(error);
            }
        });
        return controller;
    };
    const audio = createAudio();
    speechSession = {
        state: 'initializing', target, audio, transcription,
        textarea: elements.text, speaking: false, transcriptionError: '', error: '', pending: 0,
        onKeyDown: null, onPageHide: null, createAudio
    };
    window.speechTapDetector?.suppress('opened');
    elements.text.value = '';
    elements.error.textContent = '';
    elements.error.hidden = true;
    elements.overlay.style.display = 'flex';
    updateSpeechUI();
    elements.text.focus();

    const session = speechSession;
    session.onKeyDown = event => {
        if (!isSpeechDictationOpen() || speechSession !== session) return;
        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            cancelSpeechDictation();
        } else if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
            event.preventDefault();
            event.stopPropagation();
            commitSpeechDictation();
        } else if (event.key === 'Tab') {
            const focusable = Array.from(elements.overlay.querySelectorAll('button:not(:disabled), textarea, [tabindex]:not([tabindex="-1"])'))
                .filter(element => element.offsetParent !== null);
            if (!focusable.length) return;
            const first = focusable[0];
            const last = focusable[focusable.length - 1];
            if (event.shiftKey && document.activeElement === first) {
                event.preventDefault(); last.focus();
            } else if (!event.shiftKey && document.activeElement === last) {
                event.preventDefault(); first.focus();
            }
        }
    };
    session.onPageHide = () => teardownSpeechSession(false);
    document.addEventListener('keydown', session.onKeyDown, true);
    window.addEventListener('pagehide', session.onPageHide);
    try {
        await audio.start();
    } catch (error) {
        if (speechSession === session) onSpeechError(error);
    }
}

async function stopSpeechRecording() {
    if (!speechSession || !speechCanStop()) return;
    const session = speechSession;
    session.state = 'stopping';
    session.speaking = false;
    updateSpeechUI();
    await session.audio.stopAndFlush();
    // Keep the dialog recoverable if a controller was already inactive or a
    // terminal callback was otherwise dropped, without overwriting a new session.
    if (speechSession === session && session.state === 'stopping') {
        session.state = 'stopped';
        window.speechTapDetector?.suppress('stopped');
        updateSpeechUI();
        speechElements().text?.focus();
    }
}

async function resumeSpeechDictation() {
    const session = speechSession;
    if (!session || session.state !== 'stopped' || session.audio.active) return;
    session.state = 'initializing';
    session.speaking = false;
    session.error = '';
    session.audio.cancel();
    session.audio = session.createAudio();
    window.speechTapDetector?.suppress('opened');
    updateSpeechUI();
    try {
        await session.audio.start();
    } catch (error) {
        if (speechSession === session) onSpeechError(error);
    }
}

function commitSpeechDictation() {
    if (!speechSession || speechSession.state === 'closing') return;
    const session = speechSession;
    if (session.pending > 0 && !window.confirm('Transcription is still pending. Insert the visible transcript now and discard pending results?')) return;
    session.state = 'closing';
    // Invalidate late appends before teardown; the visible textarea is the commit snapshot.
    session.transcription.invalidate();
    teardownSpeechSession(true);
}

function cancelSpeechDictation() {
    if (!speechSession) return;
    speechSession.state = 'closing';
    teardownSpeechSession(false);
}

function handleSpeechFeatureToggle(enabled) {
    updateSpeechFeatureUI(enabled);
    if (!enabled && isSpeechDictationOpen()) {
        if (speechElements().text.value.trim()) commitSpeechDictation();
        else cancelSpeechDictation();
    }
}

function updateSpeechFeatureUI(enabled) {
    const button = speechElements().button;
    if (!button) return;
    // CSS hides this on body.no-workspace before this module runs; JS only
    // owns the disabled state. Re-applying here keeps it in sync when the
    // setting changes in the Settings modal.
    button.hidden = !!document.body?.classList.contains('no-workspace');
    button.disabled = !enabled;
    button.setAttribute('aria-disabled', String(!enabled));
    button.title = enabled ? 'Dictate with microphone (double Right Ctrl)' : 'Enable Speech-to-text in Settings → Workspace';
}

function initSpeechDictation() {
    if (speechInitialized) return;
    const elements = speechElements();
    if (!elements.overlay) return;
    elements.insert?.addEventListener('click', commitSpeechDictation);
    elements.cancel?.addEventListener('click', cancelSpeechDictation);
    elements.close?.addEventListener('click', cancelSpeechDictation);
    const toggleRecording = () => {
        if (!speechSession) return;
        if (speechSession.state === 'stopped') resumeSpeechDictation();
        else if (speechCanStop()) stopSpeechRecording();
    };
    elements.micToggle?.addEventListener('click', toggleRecording);
    elements.pill?.addEventListener('click', toggleRecording);
    elements.text?.addEventListener('input', updateSpeechUI);
    elements.overlay.addEventListener('click', event => {
        if (event.target === elements.overlay) cancelSpeechDictation();
    });
    const preserveSpeechPointerTarget = event => {
        if (event.button !== 0 || elements.button.getAttribute('aria-disabled') === 'true') return;
        // Capture before the browser can move focus from Monaco/a field.
        event.preventDefault();
        if (speechPointerOpen) return;
        speechPointerOpen = { target: captureSpeechTarget(), focus: document.activeElement };
    };
    elements.button?.addEventListener('pointerdown', preserveSpeechPointerTarget);
    elements.button?.addEventListener('mousedown', preserveSpeechPointerTarget);
    elements.button?.addEventListener('pointercancel', () => { speechPointerOpen = null; });
    elements.button?.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        if (elements.button.getAttribute('aria-disabled') === 'true') {
            speechPointerOpen = null;
            return;
        }
        const pointerOpen = speechPointerOpen;
        speechPointerOpen = null;
        // Keyboard-generated clicks have no preceding pointer snapshot.
        openSpeechDictation(pointerOpen);
    });
    speechInitialized = true;
    updateSpeechFeatureUI(window.AppConfig?.get('speech-to-text-enabled', 'false') === 'true');
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initSpeechDictation, { once: true });
else initSpeechDictation();

// --- AST_EXPORTS_START ---
window.openSpeechDictation = openSpeechDictation;
window.stopSpeechRecording = stopSpeechRecording;
window.resumeSpeechDictation = resumeSpeechDictation;
window.isSpeechDictationRecording = isSpeechDictationRecording;
window.commitSpeechDictation = commitSpeechDictation;
window.cancelSpeechDictation = cancelSpeechDictation;
window.isSpeechDictationOpen = isSpeechDictationOpen;
window.handleSpeechFeatureToggle = handleSpeechFeatureToggle;
window.initSpeechDictation = initSpeechDictation;
// --- AST_EXPORTS_END ---

export { openSpeechDictation, stopSpeechRecording, resumeSpeechDictation, commitSpeechDictation, cancelSpeechDictation, isSpeechDictationOpen, isSpeechDictationRecording, handleSpeechFeatureToggle, initSpeechDictation };
