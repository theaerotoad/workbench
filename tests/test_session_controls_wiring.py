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
            "prompt-delivery-toggle", "prompt-symbol", "prompt-stop",
            "prompt-stop-correct",
        ):
            self.assertIn(f'id="{element_id}"', template)
        self.assertIn('id="status-tokens"', template)
        self.assertLess(template.index('id="status-tokens"'), template.index('id="prompt-delivery-controls"'))
        self.assertNotIn('id="prompt-deliver"', template)
        self.assertNotIn('id="prompt-delivery-hint"', template)
        self.assertIn('aria-pressed="false"', template)
        modes = read("unpacked/js/modules/prompt_modes.js")
        self.assertIn("'Queue follow-up'", modes)
        self.assertIn("'Steer now'", modes)
        self.assertNotIn("getElementById('prompt-deliver')", modes)
        self.assertIn("promptSymbol.innerHTML = '<span class=\"icon\">&gt;</span>'", modes)
        self.assertIn("toggle.setAttribute('aria-pressed'", modes)
        self.assertIn("'<span class=\"icon\">near_me</span>'", modes)
        self.assertNotIn("steering-wheel-icon", modes)
        self.assertIn("toggle.innerHTML = intentIcon", modes)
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
        self.assertIn("const nextMode = getPromptDeliveryMode(state.activeSessionId) === 'queue' ? 'steer' : 'queue';", ui)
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
            "getQueuedPrompts", "getSteerRequests", "enqueueQueuedPrompt",
            "dequeueQueuedPrompt", "cancelQueuedPrompt", "cancelSteerRequest",
            "prependQueuedPrompts", "prependSteerRequests", "setPromptDeliveryMode",
            "getPromptDeliveryMode", "resolveComposerDelivery", "enqueueSteerRequest",
            "consumeSteerRequestsForRun", "deferSteerRequestsToQueue",
            "hasPendingControlInput", "clearSessionControls", "clearAllSessionControls",
            "appendSteeringRecords",
        ):
            self.assertRegex(export_block, rf"\b{name}\b")

    def test_session_switch_and_destruction_refresh_or_clear_controls(self):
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
