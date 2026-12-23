"""Source contracts for composer queue/steer/stop integration.

Behavior is covered by the standalone HTML harnesses. These tests intentionally
check stable wiring rather than large function bodies or the generated bundle.
"""

import os
import unittest

TEST_DIR = os.path.dirname(os.path.abspath(__file__))
WORKBENCH_DIR = os.path.dirname(TEST_DIR)
UNPACKED = os.path.join(WORKBENCH_DIR, "unpacked")
MODULES = os.path.join(UNPACKED, "js", "modules")


def read(relative):
    with open(os.path.join(WORKBENCH_DIR, relative), encoding="utf-8") as handle:
        return handle.read()


class TestComposerWiring(unittest.TestCase):
    def test_controls_module_loads_before_consumers(self):
        ui = read("unpacked/js/ui_chat.js")
        self.assertLess(ui.index("./modules/session_controls.js"), ui.index("./modules/task_runner.js"))
        for name in ("chat_input.js", "prompt_modes.js", "task_runner.js"):
            self.assertIn("import './session_controls.js';", read(f"unpacked/js/modules/{name}"))

    def test_icon_controls_and_dynamic_action_labels_exist(self):
        template = read("unpacked/index.template.html")
        for element_id in (
            "btn-steer", "btn-queue", "pending-tray", "prompt-symbol", "prompt-stop",
            "prompt-stop-correct",
            "pending-modal-overlay", "pending-modal", "btn-modal-pause", "btn-modal-close",
            "pending-modal-body", "pending-modal-add-input", "btn-modal-add-steer",
            "btn-modal-add-queue", "btn-modal-clear-all", "btn-modal-done",
        ):
            self.assertIn(f'id="{element_id}"', template)
        # The single cycling toolbar toggle is superseded by footer buttons.
        self.assertNotIn('id="prompt-delivery-toggle"', template)
        self.assertNotIn('id="prompt-delivery-controls"', template)
        self.assertNotIn('id="queued-prompt-banner"', template)
        self.assertNotIn('id="prompt-deliver"', template)
        self.assertNotIn('id="prompt-delivery-hint"', template)
        self.assertIn('id="status-tokens"', template)
        self.assertIn('aria-pressed="false"', template)
        # Iconography: near_me (known-good steer glyph) and timer (queue).
        self.assertIn('<span class="icon">near_me</span>', template)
        self.assertIn('<span class="icon">timer</span>', template)
        self.assertNotIn('<span class="icon">navigate</span>', template)
        modes = read("unpacked/js/modules/prompt_modes.js")
        self.assertIn("'Queue follow-up'", modes)
        self.assertIn("'Steer now'", modes)
        self.assertNotIn("getElementById('prompt-deliver')", modes)
        self.assertIn("promptSymbol.innerHTML = '<span class=\"icon\">chevron_right</span>'", modes)
        self.assertIn("document.getElementById('btn-steer')", modes)
        self.assertIn("document.getElementById('btn-queue')", modes)
        self.assertIn("function renderPendingTray()", modes)
        self.assertIn("pending-tray-clear", modes)
        self.assertIn("clearAllPending", modes)
        self.assertIn("near_me", modes)
        self.assertNotIn("navigate icon", modes)
        # Footer row below the textarea: attach stays in the text row,
        # lane buttons and Stop/Send live in the footer row.
        self.assertIn('id="prompt-composer-card"', template)
        self.assertIn('id="prompt-footer-row"', template)
        self.assertIn('id="prompt-footer-left"', template)
        self.assertIn('id="prompt-footer-right"', template)
        self.assertLess(template.index('id="cmd"'), template.index('id="prompt-footer-row"'))
        self.assertLess(template.index('id="prompt-footer-row"'), template.index('id="btn-steer"'))
        self.assertLess(template.index('id="btn-steer"'), template.index('id="prompt-stop"'))
        self.assertLess(template.index('id="prompt-stop"'), template.index('id="prompt-symbol"'))
        # Stop-correct stays beside the textarea, not in the footer.
        self.assertLess(template.index('id="prompt-stop-correct"'), template.index('id="prompt-footer-row"'))
        self.assertNotIn("format_list_bulleted", modes)
        self.assertNotIn("prompt-delivery-hint", modes)
        self.assertNotIn("Stop generation (Esc)", modes)

    def test_submit_icon_is_explicitly_centered(self):
        css = read("unpacked/styles/prompt.css")
        submit_icon = css.split("#prompt-symbol .icon {", 1)[1].split("}", 1)[0]
        self.assertIn("display: inline-flex", submit_icon)
        self.assertIn("align-items: center", submit_icon)
        self.assertIn("justify-content: center", submit_icon)
        self.assertIn("line-height: 1", submit_icon)

    def test_shortcut_uses_selected_intent_after_autocomplete(self):
        ui = read("unpacked/js/ui_chat.js")
        self.assertIn("if (e.ctrlKey || e.metaKey)", ui)
        self.assertIn(
            "await submitPrompt({ deliveryMode: getPromptDeliveryMode(state.activeSessionId) });",
            ui,
        )
        # File autocomplete still resolves and returns before submission.
        self.assertIn("selectAutocompleteItem(chosen);\n                        return;", ui)

    def test_explicit_button_intents_are_not_overridden_by_selection(self):
        chat = read("unpacked/js/modules/chat_input.js")
        self.assertIn("resolveComposerDelivery({", chat)
        self.assertIn("requestedMode,", chat)
        self.assertIn("if (!options.preserveQueuedDrainSuppression)", chat)
        self.assertIn("await submitPrompt({ deliveryMode: 'queue', preserveQueuedDrainSuppression: true });", chat)
        ui = read("unpacked/js/ui_chat.js")
        self.assertIn("getPromptDeliveryMode(state.activeSessionId)", ui)
        self.assertIn("submitPrompt({ deliveryMode: getPromptDeliveryMode(state.activeSessionId) });", ui)
        # Footer buttons submit the draft into their lane instead of cycling
        # a toolbar toggle.
        self.assertIn("['btn-steer', 'steer'], ['btn-queue', 'queue']", ui)
        self.assertIn("submitPrompt({ deliveryMode: lane });", ui)
        self.assertNotIn("prompt-delivery-toggle", ui)
        self.assertIn("import './modules/pending_messages.js';", ui)
        self.assertIn("window.stopAndCorrect = stopAndCorrect;", chat)


class TestRunnerBoundaries(unittest.TestCase):
    def test_steering_has_one_injection_point_before_request_construction(self):
        runner = read("unpacked/js/modules/task_runner.js")
        self.assertEqual(runner.count("consumeSteerRequestsForRun(runSessionId, mySeq)"), 1)
        self.assertLess(runner.index("consumeSteerRequestsForRun(runSessionId, mySeq)"), runner.index("const reqMessages = sanitizeMessages"))
        self.assertIn("appendSteeringRecords(runCtx.messages, steeringRecords, mySeq)", runner)
        self.assertIn("steeringRenderHTML = steeringRecords.map(record => record.preparedPrompt?.html)", runner)
        controls = read("unpacked/js/modules/session_controls.js")
        clean_records = controls.index("const cleanRecords = records.map")
        self.assertLess(clean_records, controls.index("messages.push(...cleanRecords)"))
        self.assertNotIn("delete record.preparedPrompt", controls)
        self.assertIn("if (isSuperseded() || runGen.retryCancelled) break;", runner)

    def test_cleanup_defers_unconsumed_steering_before_drain(self):
        runner = read("unpacked/js/modules/task_runner.js")
        self.assertLess(runner.index("deferSteerRequestsToQueue(runSessionId, mySeq)"), runner.index("drainQueuedPrompt(runSessionId, mySeq)"))
        self.assertIn("settleRun();", runner)

    def test_transcript_guard_checks_all_tool_results(self):
        controls = read("unpacked/js/modules/session_controls.js")
        self.assertIn("function isSafeSteeringBoundary(messages)", controls)
        self.assertIn("pending.get(message.tool_call_id) + 1", controls)
        self.assertIn("return [...pending.values()].every(count => count === 1);", controls)


class TestTransientStateAndCleanup(unittest.TestCase):
    def test_transient_state_is_not_session_persistence(self):
        state = read("unpacked/js/state_manager.js")
        self.assertIn("queuedPrompts: {},", state)
        self.assertIn("steerRequests: {},", state)
        self.assertRegex(state, r"promptDeliveryMode:\s*\{\},?")
        storage = read("unpacked/js/modules/sessions_storage.js")
        self.assertNotIn("state.steerRequests", storage)
        self.assertNotIn("state.promptDeliveryMode", storage)
        self.assertNotIn("state.queuedPrompts", storage)

    def test_native_module_control_exports_cover_direct_callers(self):
        controls = read("unpacked/js/modules/session_controls.js")
        export_block = controls.split("Object.assign(window, {", 1)[1].split("});", 1)[0]
        for name in (
            "isSteerQueueEnabled",
            "getQueuedPrompts", "getSteerRequests", "enqueueQueuedPrompt",
            "dequeueQueuedPrompt", "cancelQueuedPrompt", "cancelSteerRequest",
            "prependQueuedPrompts", "prependSteerRequests", "setPromptDeliveryMode",
            "getPromptDeliveryMode", "resolveComposerDelivery", "enqueueSteerRequest",
            "consumeSteerRequestsForRun", "deferSteerRequestsToQueue",
            "hasPendingControlInput", "clearSessionControls", "clearAllSessionControls",
            "appendSteeringRecords", "moveSteerToQueue", "moveQueueToSteer",
            "reorderQueuedPrompt", "reorderSteerRequest", "editPendingItem",
            "clearAllPending", "isRunPaused", "setRunPaused", "waitWhilePaused",
            "releasePauseWaiters",
        ):
            self.assertRegex(export_block, rf"\b{name}\b")

    def test_pause_gates_exist_in_run_loop(self):
        runner = read("unpacked/js/modules/task_runner.js")
        self.assertEqual(runner.count("window.waitWhilePaused(runGen)"), 2)
        # Gate 1 sits before steering injection; gate 2 inside the tool-batch loop.
        self.assertLess(runner.index("window.waitWhilePaused(runGen)"),
                        runner.index("consumeSteerRequestsForRun(runSessionId, mySeq)"))
        self.assertIn("while (ci < toolCalls.length)", runner)
        self.assertIn("window.releasePauseWaiters(runGen)", runner)
        chat = read("unpacked/js/modules/chat_input.js")
        self.assertIn("window.releasePauseWaiters(gen)", chat)

    def test_steer_queue_opt_in_gate(self):
        controls = read("unpacked/js/modules/session_controls.js")
        self.assertIn("function isSteerQueueEnabled()", controls)
        self.assertIn("AppConfig.get('steer-queue-enabled', 'false') === 'true'", controls)
        resolve_fn = controls.split("function resolveComposerDelivery", 1)[1].split("function enqueueSteerRequest", 1)[0]
        self.assertIn("if (!isSteerQueueEnabled()) return 'send';", resolve_fn)
        modes = read("unpacked/js/modules/prompt_modes.js")
        self.assertIn("if (typeof isSteerQueueEnabled === 'function' && !isSteerQueueEnabled())", modes)
        # Off + running: primary button becomes the stop button.
        self.assertIn("promptSymbol.innerHTML = '<span class=\"icon\">stop</span>';", modes)
        self.assertIn("if (stop) stop.style.display = (running && enabled)", modes)
        ui = read("unpacked/js/ui_chat.js")
        self.assertIn("abortGeneration({ toast: 'Generation stopped' });", ui)
        modal = read("unpacked/js/modules/pending_messages.js")
        self.assertIn("if (typeof isSteerQueueEnabled === 'function' && !isSteerQueueEnabled()) return;", modal)
        # Settings switch exists in the first (Workspace) tab, wired, default off.
        template = read("unpacked/index.template.html")
        self.assertIn('id="settings-steer-queue-enabled"', template)
        self.assertIn('Enable LLM steering and message queuing', template)
        self.assertLess(template.index('id="settings-pane-workspace"'),
                        template.index('id="settings-steer-queue-enabled"'))
        dialogs = read("unpacked/js/modules/ui_dialogs.js")
        self.assertIn("initDuoSwitch('settings-steer-queue-enabled'", dialogs)
        self.assertIn("AppConfig.get('steer-queue-enabled', 'false') === 'true'", dialogs)
        self.assertIn("AppConfig.set('steer-queue-enabled'", dialogs)

    def test_managing_pending_pauses_by_default(self):
        modal = read("unpacked/js/modules/pending_messages.js")
        open_fn = modal.split("function openPendingMessagesModal()", 1)[1].split("function closePendingMessagesModal()", 1)[0]
        self.assertIn("setRunPaused(sessionId, true)", open_fn)
        self.assertIn("isSessionRunning(sessionId)", open_fn)
        self.assertIn("!isRunPaused(sessionId)", open_fn)
        # Closing must not auto-resume.
        close_fn = modal.split("function closePendingMessagesModal()", 1)[1].split("function _bindModal()", 1)[0]
        self.assertNotIn("setRunPaused", close_fn)

    def test_submit_arrow_not_nudged(self):
        # The send glyph is the chevron_right Material Symbols ligature, which
        # is drawn centered in its em box (unlike the old literal `>` text
        # glyph). A translate nudge therefore made it look off-center, so
        # the rule must carry no transform.
        css = read("unpacked/styles/prompt.css")
        rule = css.split("#prompt-symbol .icon {", 1)[1].split("}", 1)[0]
        self.assertNotIn("translate(", rule)
        self.assertIn("transform: none", rule)

    def test_session_switch_and_destruction_refresh_or_clear_controls(self):
        # renderQueuedPromptBanner is a legacy alias delegating to the tray.
        self.assertIn("function renderQueuedPromptBanner() { renderPendingTray(); }",
                      read("unpacked/js/modules/prompt_modes.js"))
        self.assertIn("renderQueuedPromptBanner()", read("unpacked/js/modules/sessions_storage.js"))
        self.assertIn("clearSessionControls(sessionId)", read("unpacked/js/modules/sessions_core.js"))
        workspace = read("unpacked/js/modules/workspace_core.js")
        self.assertGreaterEqual(workspace.count("clearAllSessionControls()"), 2)
        self.assertIn("clearAllSessionControls()", read("unpacked/js/remote_store.js"))

    def test_generated_bundle_is_not_a_source_dependency(self):
        # Source edits belong under unpacked; the native build remains separate.
        self.assertTrue(os.path.exists(os.path.join(UNPACKED, "index.template.html")))
        self.assertFalse(read("unpacked/js/modules/session_controls.js").startswith("import "))


if __name__ == "__main__":
    unittest.main()
