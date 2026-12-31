import { SpeechAudioController } from './speech_audio.js';
import { SpeechTranscriptionQueue } from './speech_transcription.js';
import { captureSpeechTarget, insertCapturedSpeechTarget } from './speech_insert.js';

let speechSession = null;
let speechInitialized = false;
let speechFocusRestore = null;

function speechElements() {
    return {
        overlay: document.getElementById('speech-dictation-overlay'),
        text: document.getElementById('speech-dictation-text'),
        status: document.getElementById('speech-dictation-status'),
        error: document.getElementById('speech-dictation-error'),
        insert: document.getElementById('speech-dictation-insert'),
        cancel: document.getElementById('speech-dictation-cancel'),
        close: document.getElementById('speech-dictation-close'),
        button: document.getElementById('btn-speech-dictation')
    };
}

function isSpeechDictationOpen() {
    return !!speechSession && speechSession.state !== 'idle';
}

function speechCanStop() {
    return ['initializing', 'listening', 'processing', 'stopping'].includes(speechSession?.state);
}

function updateSpeechUI(status, isError = false) {
    const elements = speechElements();
    if (!elements.overlay) return;
    if (status) elements.status.textContent = status;
    if (elements.error) {
        elements.error.textContent = isError ? (status || '') : '';
        elements.error.hidden = !isError;
    }
    const active = isSpeechDictationOpen();
    elements.button?.classList.toggle('active', active);
    elements.button?.setAttribute('aria-pressed', String(active));
    if (elements.button) {
        elements.button.title = active ? 'Dictation open — click to stop recording or edit transcript' : 'Dictate with microphone (double Right Ctrl)';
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
}

function setSpeechState(state, status, isError = false) {
    if (!speechSession) return;
    speechSession.state = state;
    updateSpeechUI(status || speechSession.status, isError);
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
    updateSpeechUI('', false);
    if (commit && session.target) {
        try {
            insertCapturedSpeechTarget(session.target, session.textarea.value);
        } catch (error) {
            // A failed commit must not destroy the transcript. Recreate a review session.
            speechSession = session;
            session.state = 'error';
            if (elements.overlay) elements.overlay.style.display = 'flex';
            document.addEventListener('keydown', session.onKeyDown, true);
            window.addEventListener('pagehide', session.onPageHide);
            updateSpeechUI(error.message, true);
            elements.text.focus();
            return;
        }
    }
    if (speechFocusRestore && document.contains(speechFocusRestore)) speechFocusRestore.focus();
    speechFocusRestore = null;
}

function onSpeechStatus(status, detail) {
    if (!speechSession || ['stopping', 'stopped', 'error', 'closing'].includes(speechSession.state)) return;
    speechSession.status = detail === 'speaking' ? 'Listening — speaking…' : detail === 'listening' ? 'Listening…' : 'Opening microphone…';
    if (status === 'listening') speechSession.state = 'listening';
    else if (status === 'processing') speechSession.state = 'processing';
    updateSpeechUI(speechSession.status);
}

function onSpeechError(error) {
    if (!speechSession) return;
    speechSession.audio.cancel();
    setSpeechState('error', error.message || String(error), true);
}

function onTranscriptionError(message) {
    if (!speechSession || ['closing', 'error'].includes(speechSession.state)) return;
    speechSession.transcriptionError = message;
    updateSpeechUI(message, true);
}

async function openSpeechDictation() {
    if (isSpeechDictationOpen()) {
        if (speechCanStop()) await stopSpeechRecording();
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
    speechFocusRestore = document.activeElement;
    const target = captureSpeechTarget();
    const transcription = new SpeechTranscriptionQueue({
        onText: text => {
            if (!speechSession || speechSession.transcription !== transcription || ['closing', 'error'].includes(speechSession.state)) return;
            appendSpeechText(text);
            if (!['stopping', 'stopped'].includes(speechSession.state)) {
                speechSession.state = 'listening';
                updateSpeechUI(speechSession.transcriptionError ? 'Transcription error; you can edit and insert the current text.' : 'Listening…', !!speechSession.transcriptionError);
            } else if (speechSession.state === 'stopped') {
                updateSpeechUI('Recording stopped. Transcript updated; edit it, then Insert & close.', !!speechSession.transcriptionError);
            }
        },
        onError: onTranscriptionError,
        onPendingChange: pending => {
            if (!speechSession || speechSession.transcription !== transcription) return;
            speechSession.pending = pending;
            if (pending && speechSession.state === 'stopped') {
                updateSpeechUI(`Recording stopped. Transcribing ${pending} segment${pending === 1 ? '' : 's'}… You can edit now; Insert commits the visible text.`);
            } else if (!pending && speechSession.state === 'stopped') {
                updateSpeechUI('Recording stopped. Edit the transcript, then Insert & close.', !!speechSession.transcriptionError);
            }
        }
    });
    const audio = new SpeechAudioController({
        onStatus: (status, detail) => {
            if (speechSession?.audio === audio) onSpeechStatus(status, detail);
        },
        onSegment: blob => {
            if (!speechSession || speechSession.audio !== audio || speechSession.state === 'closing') return;
            speechSession.state = 'processing';
            updateSpeechUI('Transcribing speech…');
            transcription.enqueue(blob);
        },
        onStopped: () => {
            if (!speechSession || speechSession.audio !== audio) return;
            speechSession.state = 'stopped';
            updateSpeechUI('Recording stopped. Edit the transcript, then Insert & close.');
            elements.text.focus();
        },
        onError: error => {
            if (speechSession?.audio === audio) onSpeechError(error);
        }
    });
    speechSession = {
        state: 'initializing', target, audio, transcription,
        textarea: elements.text, status: 'Opening microphone…', transcriptionError: '', pending: 0,
        onKeyDown: null, onPageHide: null
    };
    window.speechTapDetector?.suppress('opened');
    elements.text.value = '';
    elements.error.textContent = '';
    elements.error.hidden = true;
    elements.overlay.style.display = 'flex';
    updateSpeechUI('Opening microphone…');
    elements.text.focus();

    const session = speechSession;
    session.onKeyDown = event => {
        if (!isSpeechDictationOpen() || speechSession !== session) return;
        if (event.key === 'Escape') {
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
        onSpeechError(error);
    }
}

async function stopSpeechRecording() {
    if (!speechSession || !speechCanStop()) return;
    const session = speechSession;
    session.state = 'stopping';
    window.speechTapDetector?.suppress('stopped');
    updateSpeechUI('Stopping recording…');
    await session.audio.stopAndFlush();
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
    elements.close?.addEventListener('click', commitSpeechDictation);
    elements.overlay.addEventListener('click', event => {
        if (event.target === elements.overlay) commitSpeechDictation();
    });
    elements.button?.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        if (elements.button.getAttribute('aria-disabled') === 'true') return;
        openSpeechDictation();
    });
    speechInitialized = true;
    updateSpeechFeatureUI(window.AppConfig?.get('speech-to-text-enabled', 'false') === 'true');
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initSpeechDictation, { once: true });
else initSpeechDictation();

// --- AST_EXPORTS_START ---
window.openSpeechDictation = openSpeechDictation;
window.stopSpeechRecording = stopSpeechRecording;
window.commitSpeechDictation = commitSpeechDictation;
window.cancelSpeechDictation = cancelSpeechDictation;
window.isSpeechDictationOpen = isSpeechDictationOpen;
window.handleSpeechFeatureToggle = handleSpeechFeatureToggle;
window.initSpeechDictation = initSpeechDictation;
// --- AST_EXPORTS_END ---

export { openSpeechDictation, stopSpeechRecording, commitSpeechDictation, cancelSpeechDictation, isSpeechDictationOpen, handleSpeechFeatureToggle, initSpeechDictation };
