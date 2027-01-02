"""Structural checks for the speech dictation source integration."""

import os
import unittest

_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))


def read(relative):
    with open(os.path.join(_ROOT, relative), encoding="utf-8") as handle:
        return handle.read()


TEMPLATE = read("unpacked/index.template.html")
INSERT = read("unpacked/js/modules/speech_insert.js")
CONSTANTS = read("unpacked/js/constants.js")
CHAT = read("unpacked/js/ui_chat.js")
LAYOUT = read("unpacked/js/modules/ui_layout.js")
DIALOGS = read("unpacked/js/modules/ui_dialogs.js")
AUDIO = read("unpacked/js/modules/speech_audio.js")
TRANSCRIPTION = read("unpacked/js/modules/speech_transcription.js")
DICTATION = read("unpacked/js/modules/speech_dictation.js")
SPEECH_CSS = read("unpacked/styles/speech-dictation.css")
SHORTCUTS = read("unpacked/js/modules/speech_shortcuts.js")


class TestSpeechTemplate(unittest.TestCase):
    def test_dialog_controls_and_module_registration(self):
        for element_id in (
            "speech-dictation-overlay", "speech-dictation-text",
            "speech-dictation-status", "speech-dictation-status-pill",
            "speech-dictation-pill-label", "speech-dictation-error",
            "speech-dictation-insert", "speech-dictation-cancel",
            "speech-dictation-close", "btn-speech-dictation",
            "speech-dictation-indicator", "speech-dictation-mic-badge",
            "speech-dictation-word-count", "speech-dictation-detail",
            "speech-dictation-detail-text", "speech-dictation-mic-toggle",
            "speech-dictation-mic-toggle-label",
            "speech-dictation-hint-record", "speech-dictation-hint-resume",
            "settings-speech-to-text-enabled",
        ):
            self.assertIn(f'id="{element_id}"', TEMPLATE)
        for module in ("speech_audio", "speech_transcription", "speech_insert", "speech_dictation", "speech_shortcuts"):
            self.assertIn(f'src="./js/modules/{module}.js"', TEMPLATE)
        self.assertIn('href="./styles/speech-dictation.css"', TEMPLATE)
        self.assertIn('class="btn-confirm">Cancel', TEMPLATE)
        self.assertIn('class="btn-confirm primary">Insert', TEMPLATE)
        self.assertNotIn('class="s-button s-button--ghost">Cancel', TEMPLATE)
        self.assertNotIn('class="s-button s-button--primary">Insert', TEMPLATE)

    def test_record_button_hidden_on_landing_and_disabled_when_off(self):
        self.assertIn("body.no-workspace #btn-speech-dictation", SPEECH_CSS)
        self.assertIn("button.hidden = !!document.body?.classList.contains('no-workspace')", DICTATION)
        self.assertIn("button.disabled = !enabled", DICTATION)

    def test_record_button_is_above_theme_and_disabled_when_off(self):
        self.assertLess(TEMPLATE.index('id="btn-speech-dictation"'), TEMPLATE.index('id="btn-theme-toggle"'))
        record = TEMPLATE.split('id="btn-speech-dictation"', 1)[1].split('</div>', 1)[0]
        self.assertIn('disabled', record)
        self.assertNotIn('display:none', record)
        self.assertIn('margin-top: auto', record)

    def test_default_off_and_settings_owner(self):
        self.assertIn("'speech-to-text-enabled': 'false'", CONSTANTS)
        self.assertIn("AppConfig.set('speech-to-text-enabled'", DIALOGS)
        self.assertIn('handleSpeechFeatureToggle?.(speechEnabled)', DIALOGS)


class TestSpeechModalIntegration(unittest.TestCase):
    def test_back_and_escape_integration(self):
        self.assertIn("{ id: 'speech-dictation-overlay', isOpen: el => el.style.display === 'flex' }", CHAT)
        self.assertIn('window.cancelSpeechDictation?.()', CHAT)
        self.assertIn("'speech-dictation-overlay'", LAYOUT)
        self.assertIn('window.isWorkspaceActiveView = isWorkspaceActive', CHAT)
        self.assertIn("document.addEventListener('keydown', session.onKeyDown, true)", DICTATION)
        self.assertIn('event.stopPropagation()', DICTATION)

    def test_composer_insert_does_not_submit(self):
        helper = CHAT.split('function insertSpeechIntoComposer', 1)[1].split('window.insertSpeechIntoComposer', 1)[0]
        self.assertIn('resizePrompt()', helper)
        self.assertIn('state.composerRevision', helper)
        self.assertNotIn('submitPrompt(', helper)


class TestSpeechImplementationInvariants(unittest.TestCase):
    def test_named_file_and_no_duplicate_model_for_call_model(self):
        self.assertIn("new File([wavBlob], 'audio.wav'", TRANSCRIPTION)
        direct = TRANSCRIPTION.split('if (!entry.useProxy)', 1)[1].split('const form = new FormData()', 1)[0]
        self.assertNotIn("form.append('model'", direct)
        self.assertIn("form.append('model', entry.name)", TRANSCRIPTION)

    def test_cancel_is_generation_aware(self):
        self.assertIn('this.generation++', TRANSCRIPTION)
        self.assertIn('if (generation !== this.generation) return;', TRANSCRIPTION)
        self.assertIn('this.controllers.forEach(controller => controller.abort())', TRANSCRIPTION)

    def test_dialog_keyboard_commit_and_cancel(self):
        self.assertIn("event.key === 'Enter' && (event.ctrlKey || event.metaKey)", DICTATION)
        self.assertIn('cancelSpeechDictation();', DICTATION)
        self.assertIn('title="Close without inserting (Escape)"', TEMPLATE)
        self.assertIn('Ctrl/⌘ + Enter', TEMPLATE)
        self.assertIn('speech-dictation-hint-record', TEMPLATE)
        self.assertIn('speech-dictation-hint-resume', TEMPLATE)

    def test_stop_preserves_modal_and_commit_does_not_await_jobs(self):
        self.assertIn("speechSession.state = 'stopped'", DICTATION)
        self.assertIn("case 'stopped': return pending > 0", DICTATION)
        commit = DICTATION.split('function commitSpeechDictation()', 1)[1].split('function cancelSpeechDictation()', 1)[0]
        self.assertNotIn('await', commit)
        self.assertIn('insertCapturedSpeechTarget(session.target, session.textarea.value)', DICTATION)

    def test_tap_detector_has_open_stop_and_resume_phases(self):
        self.assertIn("suppress('opened')", SHORTCUTS)
        self.assertIn("phase === 'opened'", SHORTCUTS)
        self.assertIn("suppress('stopped')", SHORTCUTS)
        self.assertIn('window.resumeSpeechDictation?.()', SHORTCUTS)
        self.assertIn('window.isSpeechDictationRecording?.()', SHORTCUTS)
        self.assertIn('callbacks.onTap?.()', SHORTCUTS)
        self.assertNotIn('preventDefault()', SHORTCUTS)
        self.assertNotIn('stopPropagation()', SHORTCUTS)

    def test_resume_preserves_transcript_and_replaces_audio(self):
        self.assertIn('async function resumeSpeechDictation()', DICTATION)
        self.assertIn('session.audio = session.createAudio()', DICTATION)
        self.assertIn('window.resumeSpeechDictation = resumeSpeechDictation', DICTATION)
        self.assertIn('2× R Ctrl', TEMPLATE)
        self.assertIn('Resume', TEMPLATE)

    def test_monaco_target_precedes_generic_fields(self):
        capture = INSERT.split('function captureSpeechTarget()', 1)[1].split('function captureMonacoTarget()', 1)[0]
        self.assertLess(capture.index('if (mainFocused)'), capture.index('/^(INPUT|TEXTAREA)$/'))
        self.assertIn("kind: 'unsupported'", capture)
        self.assertIn('executeEdits(\'speech-dictation\'', INSERT)

    def test_status_states_and_pointer_target_preservation(self):
        self.assertIn('speech-dictation-indicator', TEMPLATE)
        self.assertIn('data-state="initializing"', TEMPLATE)
        self.assertIn("case 'processing': return session.speaking", DICTATION)
        self.assertIn('const transcribing = pending > 0', DICTATION)
        self.assertIn("session.state = session.pending > 0 ? 'processing' : 'listening'", DICTATION)
        self.assertIn("addEventListener('pointerdown', preserveSpeechPointerTarget)", DICTATION)
        self.assertIn("prefers-reduced-motion: reduce", SPEECH_CSS)

    def test_optional_vad_settings_and_keyboard_hints(self):
        for element_id in (
            'settings-speech-positive-threshold', 'settings-speech-negative-threshold',
            'settings-speech-redemption-ms', 'settings-speech-detection-error'
        ):
            self.assertIn(f'id="{element_id}"', TEMPLATE)
        self.assertIn('placeholder="Default"', TEMPLATE)
        self.assertIn('Speech to text detection', TEMPLATE)
        self.assertIn('resolveSpeechVadOptions', AUDIO)
        self.assertIn('speech-positive-threshold', AUDIO)
        self.assertIn('speech-negative-threshold', AUDIO)
        self.assertIn('speech-redemption-ms', AUDIO)

    def test_vad_loader_waits_for_global_then_falls_back_to_esm(self):
        self.assertIn('function detectVadLibrary()', AUDIO)
        self.assertIn('function waitForVadLibrary', AUDIO)
        self.assertIn('function loadVadViaEsm()', AUDIO)
        self.assertIn("import('https://cdn.jsdelivr.net/npm/@ricky0123/vad-web@0.0.29/+esm')", AUDIO)
        self.assertIn('Speech VAD did not expose MicVAD via the script global or the ESM bundle', AUDIO)
        self.assertNotIn("if (!window.vad?.MicVAD) throw new Error('Speech VAD did not initialize.')", AUDIO)
        self.assertIn("worker-src 'self' blob: data: https://cdn.jsdelivr.net", TEMPLATE)

    def test_audio_teardown_and_single_flush(self):
        self.assertIn('this.stream?.getTracks().forEach(track => track.stop())', AUDIO)
        self.assertIn('this.vad.destroy()', AUDIO)
        self.assertIn('this.audioContext.close()', AUDIO)
        stop = AUDIO.split('async stopAndFlush()', 1)[1].split('cancel()', 1)[0]
        self.assertEqual(stop.count('callbacks.onSegment?.'), 1)
        self.assertLess(stop.index('this.active = false'), stop.index('callbacks.onSegment?.'))


if __name__ == '__main__':
    unittest.main()
