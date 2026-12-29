"""Source contracts for the context-accounting fixes.

Behavioral checks live in test_context_meter.html (browser harness). These
tests pin the wiring that must not regress: tolerant context_window parsing,
single-axis meter, retention default, and main-loop overflow recovery.
"""

import os
import unittest

TEST_DIR = os.path.dirname(os.path.abspath(__file__))
WORKBENCH_DIR = os.path.dirname(TEST_DIR)


def read(relative):
    with open(os.path.join(WORKBENCH_DIR, relative), encoding="utf-8") as handle:
        return handle.read()


class TestContextWindowParsing(unittest.TestCase):
    def test_parser_accepts_k_m_and_commas(self):
        models = read("unpacked/js/models.js")
        self.assertIn("function parseContextWindowValue", models)
        self.assertIn(r"[kKmM]", models)
        self.assertIn("replace(/,/g, '')", models)
        # No silent DEFAULT_CONTEXT_WINDOW substitution for invalid input.
        chat_models = read("unpacked/js/modules/chat_models.js")
        self.assertNotIn("Number.isFinite(n) && n > 0 ? n : DEFAULT_CONTEXT_WINDOW", chat_models)
        self.assertIn("Invalid context window", chat_models)
        self.assertIn("parseContextWindowValue(raw)", chat_models)
        # Read side uses the parser (via resolveModelParams) and only falls back for absent/tiny values.
        self.assertIn("const cw = parseContextWindowValue(cwRaw);", models)
        self.assertIn("cw >= 4096 ? cw : DEFAULT_CONTEXT_WINDOW", models)


class TestImageTokenEstimation(unittest.TestCase):
    def test_jpeg_and_webp_headers_parsed(self):
        pc = read("unpacked/js/modules/prompt_compression.js")
        self.assertIn("function _imageDataUrlDims", pc)
        self.assertIn("0xc0 || marker === 0xc1 || marker === 0xc2", pc)  # JPEG SOF
        self.assertIn("'VP8X'", pc)
        self.assertIn("'VP8L'", pc)
        # Fallback scales with payload instead of flat 765.
        self.assertIn("765 + Math.floor(url.length / 16384) * 85", pc)


class TestMeterIsSingleAxis(unittest.TestCase):
    def test_ring_uses_token_axis_only(self):
        pc = read("unpacked/js/modules/prompt_compression.js")
        self.assertNotIn("meterPct = Math.max(pct, charPct)", pc)
        self.assertIn("buildContextFillIcon(pct)", pc)
        self.assertIn("Est. current context", pc)
        # estimateCurrentContextTokens floors on prompt_tokens, not total_tokens.
        self.assertIn("Math.max(estimate, lastPrompt)", pc)
        self.assertNotIn("s.lastTokenUsage.total_tokens", pc)
        self.assertIn("s.lastTokenUsage?.prompt_tokens", pc)
        # Char axis uses the enforced limit, not the raw config.
        self.assertIn("window.getRequestCharLimit(session?.providerName, model)", pc)


class TestRetentionAndCompressAxes(unittest.TestCase):
    def test_retention_on_by_default(self):
        constants = read("unpacked/js/constants.js")
        self.assertIn("'image-retention-enabled': 'true'", constants)
        runner = read("unpacked/js/modules/task_runner.js")
        self.assertIn("AppConfig.get('image-retention-enabled', 'true')", runner)

    def test_auto_compress_checks_char_axis_and_toasts(self):
        pc = read("unpacked/js/modules/prompt_compression.js")
        self.assertIn("const charPct = charLimit > 0 ? (chars / charLimit) * 100 : 0;", pc)
        self.assertIn("if (pct < thresholdPct && charPct < thresholdPct) return;", pc)
        self.assertIn("Auto-compress failed:", pc)


class TestOverflowRecovery(unittest.TestCase):
    def test_char_guard_outside_fetch_try_and_flagged(self):
        runner = read("unpacked/js/modules/task_runner.js")
        # Guard throws a 'chars'-tagged error before the fetch try block.
        self.assertIn("err.overflowish = 'chars';", runner)
        self.assertIn("err.bodyChars = bodyStr.length;", runner)
        guard_idx = runner.index("if (charLimit > 0 && bodyStr.length > charLimit) {")
        fetch_idx = runner.index("resp = await fetch(reqUrl,")
        self.assertLess(guard_idx, fetch_idx)

    def test_provider_overflow_marked_and_learned_cap_recorded(self):
        runner = read("unpacked/js/modules/task_runner.js")
        self.assertIn("httpErr.overflowish = 'context';", runner)
        self.assertIn("setLearnedRequestCharLimit(providerName, model", runner)
        self.assertIn("resp.status === 413", runner)
        # Learned caps only from provider rejections, not local guard trips.
        self.assertNotIn("if (e && e.overflowish && typeof setLearnedRequestCharLimit === 'function' && e.bodyChars)", runner)

    def test_chars_recovery_elides_before_compress_and_respects_setting(self):
        runner = read("unpacked/js/modules/task_runner.js")
        # 'chars' branch elides first; compression only on attempt 2 and only
        # when compress-enabled is on.
        self.assertIn("if (e.overflowish === 'chars') {", runner)
        self.assertIn("const compressAllowed = AppConfig.get('compress-enabled', 'true') !== 'false';", runner)
        self.assertIn("if (compressAllowed) {", runner)
        self.assertIn("Request too large (chars) — eliding older images", runner)
        # 'context' branch still compresses first.
        self.assertIn("Context was trimmed to fit the model window", runner)

    def test_max_request_chars_is_configurable_in_settings(self):
        template = read("unpacked/index.template.html")
        self.assertIn('id="settings-max-request-chars"', template)
        self.assertIn('value="10000000"', template)
        self.assertIn('min="0"', template)
        dialogs = read("unpacked/js/modules/ui_dialogs.js")
        self.assertIn("const mrc = document.getElementById('settings-max-request-chars');", dialogs)
        self.assertIn("mrc.value = AppConfig.get('max-request-chars', '10000000');", dialogs)
        self.assertIn("AppConfig.set('max-request-chars'", dialogs)
        # 0 = unlimited, negative/invalid falls back to the default.
        self.assertIn("Number.isFinite(v) && v >= 0 ? String(v) : '10000000'", dialogs)
        # The enforcement sites already read this key via getRequestCharLimit.
        self.assertIn("'max-request-chars': '10000000'", read("unpacked/js/constants.js"))

    def test_popover_warns_when_chars_hot_but_tokens_cool(self):
        pc = read("unpacked/js/modules/prompt_compression.js")
        self.assertIn("charPct >= 0.9 && d.pct < 0.9", pc)
        self.assertIn("this is a payload-size limit (image base64), not the model window", pc)

class TestContextStatusPopover(unittest.TestCase):
    def test_template_has_popover_markup(self):
        template = read("unpacked/index.template.html")
        for element_id in (
            "status-tokens", "context-status-overlay", "context-status-popover",
            "context-status-ring", "context-status-rows", "context-status-note",
            "context-status-text", "context-status-copy", "context-status-close",
        ):
            self.assertIn(f'id="{element_id}"', template)
        # The badge is a button now, not a bare span.
        self.assertIn('<button type="button" id="status-tokens"', template)
        self.assertNotIn('<span id="status-tokens"', template)

    def test_popover_shares_data_with_tooltip(self):
        pc = read("unpacked/js/modules/prompt_compression.js")
        self.assertIn("function _buildContextStatusData(usage)", pc)
        self.assertIn("function _contextStatusTooltip(d)", pc)
        self.assertIn("el.title = _contextStatusTooltip(d);", pc)
        self.assertIn("function renderContextStatusPopover()", pc)
        self.assertIn("function _contextStatusReportText(d)", pc)
        self.assertIn("window.openContextStatusPopover = openContextStatusPopover;", pc)
        self.assertIn("window.renderContextStatusPopover = renderContextStatusPopover;", pc)
        self.assertIn("window._contextStatusReportText = _contextStatusReportText;", pc)
        self.assertIn("navigator.clipboard.writeText(text)", pc)
        # Auto-compression state in the popover data: settings + recorded history.
        self.assertIn("compressEnabled: AppConfig.get('compress-enabled', 'true') !== 'false'", pc)
        self.assertIn("compressPreserve: Math.max(1, parseInt(AppConfig.get('compress-preserve', '6'), 10) || 6)", pc)
        self.assertIn("const history = (ctx.baseline?.compressionHistory || session?._compressionHistory || []);", pc)
        self.assertIn("['Messages kept on compress'", pc)
        self.assertIn("['Compressions this session'", pc)
        self.assertIn("Compressed: never in this session", pc)
        # Rows are built with HTML escaping, not raw interpolation of values.
        self.assertIn("_escHtml(label)", pc)
        self.assertIn("_escHtml(value)", pc)

    def test_popover_styled(self):
        css = read("unpacked/styles/prompt.css")
        self.assertIn("#context-status-popover", css)
        self.assertIn("#context-status-overlay", css)
        self.assertIn(".context-status-row", css)
        self.assertIn("#context-status-text", css)


class TestOverflowRecoveryRetryCount(unittest.TestCase):
    def test_recovery_retries_twice_then_fatal(self):
        runner = read("unpacked/js/modules/task_runner.js")
        self.assertIn("(runGen.overflowRetries || 0) < 2", runner)
        self.assertIn("await compressContext(runSessionId, { silent: false, manual: false });", runner)
        self.assertIn("runGen.overflowElideKeep = 4;", runner)
        self.assertIn("runGen.overflowElideKeep = 0;", runner)
        self.assertIn("Context was trimmed to fit the model window", runner)


if __name__ == "__main__":
    unittest.main()
