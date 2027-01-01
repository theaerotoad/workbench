// Pure-tap Right Ctrl detection. Ctrl+other-key chords never count as taps.

const SPEECH_DOUBLE_TAP_MS = 500;

function createSpeechTapDetector(callbacks = {}) {
    // opened allows one stop tap; stopped allows a fresh double tap to resume.
    let phase = 'idle';
    let candidate = false;
    let interrupted = false;
    let lastTapAt = 0;

    const clearCandidate = () => { candidate = false; interrupted = false; };
    const isRightControl = event => event.code === 'ControlRight' && (event.location === 0 || event.location === 2);
    const canUse = event => event.isTrusted && !event.repeat && !event.isComposing && !event.shiftKey && !event.altKey && !event.metaKey;

    const suppress = (nextPhase = 'stopped') => {
        phase = nextPhase;
        clearCandidate();
        lastTapAt = 0;
    };

    const onKeyDown = event => {
        if (!canUse(event)) {
            clearCandidate();
            if (phase === 'armed') phase = 'idle';
            return;
        }
        if (isRightControl(event)) {
            candidate = true;
            interrupted = false;
            return;
        }
        clearCandidate();
        if (phase === 'armed') phase = 'idle';
    };

    const onKeyUp = event => {
        if (!isRightControl(event)) return;
        if (!candidate || interrupted) {
            clearCandidate();
            if (phase === 'armed') phase = 'idle';
            return;
        }
        clearCandidate();
        const wasStopped = phase === 'stopped';
        const wasOpened = phase === 'opened';
        callbacks.onTap?.();
        // Stop callbacks can synchronously suppress the detector phase. Use the
        // phase from before onTap so the stop tap cannot arm a resume double-tap.
        if (wasOpened) {
            suppress('stopped');
            return;
        }
        if (wasStopped) {
            // Arm a fresh double tap; the tap that stopped recording is excluded.
            lastTapAt = Date.now();
            phase = 'armed';
            return;
        }
        const now = Date.now();
        if (phase === 'armed' && now - lastTapAt <= SPEECH_DOUBLE_TAP_MS) {
            lastTapAt = 0;
            phase = 'idle';
            callbacks.onDoubleTap?.();
            phase = window.isSpeechDictationOpen?.() ? 'opened' : 'idle';
            if (phase === 'opened') suppress('opened');
        } else {
            lastTapAt = now;
            phase = 'armed';
        }
    };

    const onBlur = () => {
        lastTapAt = 0;
        clearCandidate();
        if (phase === 'armed') phase = 'idle';
    };

    const release = () => {
        phase = 'idle';
        lastTapAt = 0;
        clearCandidate();
    };

    return { onKeyDown, onKeyUp, onBlur, release, suppress };
}

function initSpeechShortcuts() {
    if (window.speechTapDetector) return;
    const detector = createSpeechTapDetector({
        onTap: () => {
            if (!window.isSpeechDictationOpen?.()) return;
            if (window.isSpeechDictationRecording?.()) window.stopSpeechRecording?.();
        },
        onDoubleTap: () => {
            if (window.isSpeechDictationRecording?.()) return;
            if (window.isSpeechDictationOpen?.()) {
                Promise.resolve(window.resumeSpeechDictation?.()).catch(error => {
                    detector.release();
                    console.error('Could not resume speech dictation', error);
                });
                return;
            }
            const enabled = window.AppConfig?.get('speech-to-text-enabled', 'false') === 'true';
            const workspaceActive = window.isWorkspaceActiveView?.() ?? !!window.rootHandle;
            const otherModal = ['settings-modal-overlay', 'yesno-modal-overlay', 'webdav-modal-overlay']
                .some(id => document.getElementById(id)?.style.display === 'flex');
            if (!enabled || !workspaceActive || otherModal) return;
            detector.suppress('opened');
            Promise.resolve(window.openSpeechDictation?.()).catch(error => {
                detector.release();
                console.error('Could not open speech dictation', error);
            });
        }
    });
    window.speechTapDetector = detector;
    const keyDown = event => detector.onKeyDown(event);
    const keyUp = event => detector.onKeyUp(event);
    const blur = () => detector.onBlur();
    window.addEventListener('keydown', keyDown, true);
    window.addEventListener('keyup', keyUp, true);
    window.addEventListener('blur', blur);
    document.addEventListener('compositionstart', blur);

}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initSpeechShortcuts, { once: true });
else initSpeechShortcuts();

// --- AST_EXPORTS_START ---
window.createSpeechTapDetector = createSpeechTapDetector;
window.initSpeechShortcuts = initSpeechShortcuts;
// --- AST_EXPORTS_END ---

export { createSpeechTapDetector, initSpeechShortcuts };
