"""Source contracts for the configurable subagent image caps.

The caps used to be hard-coded constants (4 per call / 6 in context) in
subagents_core.js. They are now AppConfig settings, read per use through
clamped getters, mirroring subagent-max-turns / subagent-timeout-sec.
"""

import os
import unittest

TEST_DIR = os.path.dirname(os.path.abspath(__file__))
WORKBENCH_DIR = os.path.dirname(TEST_DIR)


def read(relative):
    with open(os.path.join(WORKBENCH_DIR, relative), encoding="utf-8") as handle:
        return handle.read()


class TestSubagentImageCapsConfigurable(unittest.TestCase):
    def test_template_has_both_fields(self):
        template = read("unpacked/index.template.html")
        self.assertIn('id="settings-subagent-max-images-per-call"', template)
        self.assertIn('value="4" min="0" max="8"', template)
        self.assertIn('id="settings-subagent-max-images-in-context"', template)
        self.assertIn('value="6" min="0" max="128"', template)
        # 0 = unlimited is documented in the labels.
        self.assertIn('Images per subagent tool call (0 = unlimited, 1-8)', template)
        self.assertIn('Images kept in subagent context (0 = unlimited, 1-128)', template)

    def test_constants_defaults(self):
        constants = read("unpacked/js/constants.js")
        self.assertIn("'subagent-max-images-per-call': '4'", constants)
        self.assertIn("'subagent-max-images-in-context': '6'", constants)

    def test_core_uses_settings_backed_getters(self):
        core = read("unpacked/js/modules/subagents_core.js")
        self.assertIn("function getMaxImagesPerCall()", core)
        self.assertIn("function getMaxImagesInContext()", core)
        self.assertIn("window.AppConfig?.get('subagent-max-images-per-call', '4')", core)
        self.assertIn("window.AppConfig?.get('subagent-max-images-in-context', '6')", core)
        # 0 = unlimited (Infinity); negative/invalid falls back to the default.
        self.assertIn("if (raw === 0) return Infinity;", core)
        self.assertIn("Math.min(Math.max(raw, 1), 8)", core)
        self.assertIn("Math.min(Math.max(raw, 1), 128)", core)
        # Both call sites go through the getters; no bare constants remain.
        self.assertIn("images.slice(0, cap)", core)
        self.assertIn("limitImagesInMessages(sa.messages, getMaxImagesInContext(), { exact: true })", core)
        self.assertNotIn("SUBAGENT_MAX_IMAGES_PER_CALL)", core)
        self.assertNotIn("SUBAGENT_MAX_IMAGES_IN_CONTEXT)", core)
        # Exported for tests / other modules.
        self.assertIn("getMaxImagesPerCall,", core)
        self.assertIn("getMaxImagesInContext,", core)

    def test_per_call_cap_drop_is_surfaced_to_model(self):
        core = read("unpacked/js/modules/subagents_core.js")
        self.assertIn("subagent per-call image cap of ${cap} reached", core)
        self.assertIn("let modelOutput = output;", core)
        self.assertIn("output: modelOutput,", core)
        self.assertIn("return { call, output: modelOutput, images: cappedImages };", core)

    def test_dialogs_wires_both_fields(self):
        dialogs = read("unpacked/js/modules/ui_dialogs.js")
        self.assertIn("const saMaxImagesPerCallEl = document.getElementById('settings-subagent-max-images-per-call');", dialogs)
        self.assertIn("const saMaxImagesInContextEl = document.getElementById('settings-subagent-max-images-in-context');", dialogs)
        self.assertIn("AppConfig.set('subagent-max-images-per-call', String(clamped))", dialogs)
        self.assertIn("AppConfig.set('subagent-max-images-in-context', String(clamped))", dialogs)
        # 0 passes through as unlimited; negative/invalid restores the default.
        self.assertIn("parsed === 0 ? 0 : Math.min(Math.max(parsed, 1), 8)", dialogs)
        self.assertIn("parsed === 0 ? 0 : Math.min(Math.max(parsed, 1), 128)", dialogs)

    def test_main_loop_retention_keep_zero_is_unlimited(self):
        runner = read("unpacked/js/modules/task_runner.js")
        self.assertIn("_keepRaw === 0 ? Infinity", runner)
        self.assertIn("const configuredKeep = !Number.isFinite(_keepRaw) || _keepRaw < 0 ? 8", runner)

    def test_dialogs_listener_guards(self):
        dialogs = read("unpacked/js/modules/ui_dialogs.js")
        # Listener guards so re-opening Settings does not stack handlers.
        self.assertEqual(dialogs.count("saMaxImagesPerCallEl._hasConfigListener"), 2)
        self.assertEqual(dialogs.count("saMaxImagesInContextEl._hasConfigListener"), 2)


if __name__ == "__main__":
    unittest.main()
