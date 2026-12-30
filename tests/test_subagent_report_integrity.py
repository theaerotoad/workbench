"""Regression tests for subagent report integrity & budget telemetry.

Source-structure tests in the style of test_subagent_tool_grants.py: the behaviour lives in
browser modules that need a DOM plus a model endpoint, so what is asserted here is that the
invariants the design depends on are still wired the way they must be. Each assertion names
the invariant it protects.

The invariants, briefly:
  * A finished report reaches the human whole and as markdown (no 1200-char plaintext card).
  * A report survives parent-side compaction at both ends — its caveats live at the END.
  * finish_reason='length' is treated as a cut, with a bounded number of continuations.
  * No loop exit hands the parent a bare 'ERROR:' or a mislabeled fragment.
  * Cancels salvage findings; bulk aborts stay silent.
  * The context guard elides content, never deletes messages (pairing by construction).
  * Budget telemetry never quotes cumulative billed tokens as if it were headroom.
"""

import os
import re
import sys
import unittest

_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
sys.path.insert(0, _ROOT)

JS = lambda *p: os.path.join(_ROOT, "unpacked/js", *p)


def read(path):
    # Literal-ish paths keep lazy-load sandboxes able to prefetch the file.
    with open(path, "r", encoding="utf-8") as f:
        return f.read()


CONSTANTS = read(JS("constants.js"))
CORE = read(JS("modules/subagents_core.js"))
UI = read(JS("modules/subagents_ui.js"))
COMPRESSION = read(JS("modules/prompt_compression.js"))
DIALOGS = read(JS("modules/ui_dialogs.js"))
TEMPLATE = read(os.path.join(_ROOT, "unpacked/index.template.html"))


def slice_between(src, start_marker, end_marker, name):
    try:
        start = src.index(start_marker)
        end = src.index(end_marker, start) + len(end_marker)
    except ValueError as e:
        raise AssertionError(f"cannot slice {name}: {e}") from e
    return src[start:end]


# Bounded slices: an assertion must not pass by matching an adjacent function.
UI_CARD = slice_between(UI, "function buildParentCardHtml", "\nfunction updateStatusBarPill", "parent card")
CORE_FALLBACK_CARD = slice_between(CORE, "function _buildFallbackParentCardHtml",
                                   "\nfunction buildParentCardHtml", "fallback card")
FORMAT_REPORT = slice_between(CORE, "function formatSubagentReport",
                              "\nfunction _removePendingCompletion", "report formatter")
CANCEL_FN = slice_between(CORE, "function cancelSubagent(", "\nfunction abortSubagentsForSession", "cancelSubagent")
ABORT_SESSION = slice_between(CORE, "function abortSubagentsForSession",
                              "\nfunction abortAllSubagents", "abortSubagentsForSession")
ABORT_ALL = slice_between(CORE, "function abortAllSubagents", "\nfunction clearSubagentsForSession", "abortAllSubagents")
TOOL_EXEC = slice_between(CORE, "async function executeSubagentTool(", "\nconst subagentsCore", "executeSubagentTool")
CANCEL_ACTION = slice_between(CORE, "function _handleCancelAction", "\nasync function executeSubagentTool", "cancel action")
ENQUEUE = slice_between(CORE, "function _enqueuePendingCompletion", "\nfunction peekPendingCompletions", "enqueue")
CONTEXT_GUARD = slice_between(CORE, "function _applyContextGuard", "\n// --- budget telemetry", "context guard")
BUDGET_LINE = slice_between(CORE, "function _budgetLine", "\n// A cancelled run's provisional", "budget line")
TURN_FN = slice_between(CORE, "async function _runSubagentTurn", "\nasync function _runSubagentLoop", "turn body")
LOOP_FN = slice_between(CORE, "async function _runSubagentLoop", "\nfunction cancelSubagent", "loop driver")
ERROR_BRANCH = slice_between(CORE, "sa.status = 'error';\n            sa.error = err?.message",
                             "\n        return sa;\n    } finally {", "error branch")
PROMPT_FN = slice_between(CORE, "function buildSubagentSystemPrompt", "\nfunction _drainCriticSlotQueue", "system prompt")
CLIP_FN = slice_between(COMPRESSION, "function _clipHeadTail", "\nfunction serializeMessagesForCompression", "clip")
SERIALIZE = slice_between(COMPRESSION, "function serializeMessagesForCompression",
                          "// --- AST_EXPORTS_START ---\nwindow.serializeMessagesForCompression", "serialize")


class TestReportReachesTheHuman(unittest.TestCase):
    """L1: the 1200-char escaped plaintext card."""

    def test_ui_card_no_longer_clips_at_1200_chars(self):
        self.assertNotIn("slice(0, 1200)", UI_CARD,
                         "the parent card must not hard-clip the report at 1200 chars")
        self.assertIn("previewCap", UI_CARD, "the card must use a settings-driven preview cap")

    def test_ui_card_renders_the_report_as_markdown(self):
        self.assertIn("formatMarkdownSnippet", UI_CARD,
                      "the report must render as markdown, not escaped plaintext")
        self.assertIn("md-content", UI_CARD, "markdown output must carry the shared md class")
        # The escaped path stays as a degradation route, never as the primary one.
        self.assertIn("_esc(previewText)", UI_CARD, "escaped-plaintext fallback must remain")

    def test_ui_card_defaults_open_and_reports_the_char_count(self):
        self.assertIn('<details class="subagent-card-preview" open>', UI_CARD,
                      "the report <details> must default to open")
        self.assertIn("chars", UI_CARD, "the summary must state the report's char count")

    def test_card_degrades_if_the_markdown_helpers_throw(self):
        # formatMarkdownSnippet() calls a bare escapeHTML(), which lives in ui_dialogs.js and
        # is only reachable as a global. A load-order slip therefore makes rendering throw,
        # and a report is the one thing in this UI that must never be lost to a throw.
        self.assertIn("try {\n            reportBody = window.normalizeBlockHTML", UI_CARD,
                      "markdown rendering must be guarded — a throw would blank the report")
        self.assertIn("if (!hasMarkdown) reportBody = _esc(previewText);", UI_CARD,
                      "escaped plaintext must remain the fallback")
        self.assertIn("_esc(previewText)", UI_CARD, "and must actually be used")

    def test_preview_cap_is_one_accessor_shared_by_both_cards(self):
        self.assertIn("function getReportPreviewChars()", CORE,
                      "a single accessor must define the preview cap")
        self.assertIn("getReportPreviewChars", CORE_FALLBACK_CARD,
                      "the fallback card must use the same cap as the real card")
        self.assertIn("window.subagentsCore?.getReportPreviewChars?.()", UI_CARD)
        # Load order must not be able to lower the cap back to the old 1200.
        self.assertRegex(UI_CARD, r"getReportPreviewChars\?\.\(\)\s*\|\|\s*(\d{4,})")
        fallback = re.search(r"getReportPreviewChars\?\.\(\)\s*\|\|\s*(\d+)", UI_CARD).group(1)
        self.assertGreaterEqual(int(fallback), 4000,
                                "the load-order fallback default must stay high, not revert to 1200")

    def test_parent_card_resets_inherited_pre_wrap(self):
        # .tool-box-body / #chat set white-space: pre-wrap; without a root reset, the
        # indented card template's newlines render as blank bands in the card.
        css = read(os.path.join(_ROOT, "unpacked/styles/subagents.css"))
        card = slice_between(css, ".subagent-parent-card {", "}", "parent card css")
        self.assertIn("white-space: normal;", card,
                      "the card root must reset inherited pre-wrap")
        # The plaintext fallback must still keep its intentional line breaks.
        fallback = slice_between(
            css, ".subagent-parent-card .subagent-card-preview-body:not(.md-content) {",
            "}", "plaintext fallback css")
        self.assertIn("white-space: pre-wrap;", fallback)

    def test_preview_body_is_taller_than_thirteen_lines(self):
        css = read(os.path.join(_ROOT, "unpacked/styles/subagents.css"))
        body = slice_between(css, ".subagent-parent-card .subagent-card-preview-body {", "}", "preview body css")
        self.assertNotIn("max-height: 220px", body, "220px showed ~13 lines of a report")
        m = re.search(r"max-height:\s*(\d+)px", body)
        self.assertTrue(m, "preview body must still cap its height")
        self.assertGreaterEqual(int(m.group(1)), 400)
        self.assertIn("overflow-y: auto", body, "and must scroll, not truncate")
        # pre-wrap must survive for the escaped-plaintext fallback only.
        self.assertIn(".subagent-card-preview-body:not(.md-content)", css,
                      "pre-wrap must be scoped so markdown keeps its own spacing")
        self.assertNotIn("max-height:180px", CORE_FALLBACK_CARD,
                         "the fallback card's inline cap must be raised too")


class TestCompactionKeepsBothEnds(unittest.TestCase):
    """L2: a head-only clip deleted exactly the caveats the parent needs."""

    def test_subagent_report_cap_is_raised_past_4000(self):
        m = re.search(r"const SUBAGENT_REPORT_COMPRESSION_CAP\s*=\s*(\d+)", COMPRESSION)
        self.assertTrue(m, "the subagent report compression cap must be a named constant")
        self.assertGreater(int(m.group(1)), 4000,
                           "reports observed in practice run 5.5k-7k chars; 4000 clipped them")

    def test_report_clip_keeps_the_tail(self):
        self.assertIn("text.slice(text.length - tail)", CLIP_FN,
                      "the tail (gaps / dead ends) must survive the clip")
        self.assertIn("…[middle of subagent report elided]…", CLIP_FN,
                      "the elision must be marked, not silent")

    def test_only_subagent_reports_get_head_tail_treatment(self):
        self.assertIn("_clipHeadTail(content, cap)", SERIALIZE)
        self.assertIn("isSubagentReport ? SUBAGENT_REPORT_COMPRESSION_CAP : 800", SERIALIZE,
                      "ordinary tool results must stay at the 800-char cap")


class TestTruncationIsNotCompletion(unittest.TestCase):
    """L3: finish_reason='length' was recorded as a complete `done` report."""

    def test_loop_reads_finish_reason(self):
        self.assertIn("streamRes.finishReason === 'length'", TURN_FN,
                      "a 'length' cut must not be delivered as a finished report")

    def test_continuation_is_bounded(self):
        self.assertIn("_lengthContinues < SUBAGENT_LENGTH_CONTINUES_MAX", TURN_FN,
                      "an unbounded continue loop would consume the whole run")
        m = re.search(r"const SUBAGENT_LENGTH_CONTINUES_MAX\s*=\s*(\d+)", CORE)
        self.assertTrue(m, "the continuation bound must be a named module-level constant")
        self.assertLessEqual(int(m.group(1)), 3, "and stay small — 2 extra calls, not 10")
        self.assertIn("turn < sa.maxTurns", TURN_FN, "and respect the turn budget too")

    def test_continuation_keeps_the_earlier_fragment(self):
        # assistantText on the continuation turn holds ONLY that turn's output. Without
        # accumulating the parts, the "reassembled" report would be the tail alone.
        cont = slice_between(TURN_FN, "if (streamRes.finishReason === 'length' && !toolCalls.length",
                             "if (toolCalls.length === 0) {", "length continuation branch")
        self.assertIn("sa._reportParts", cont,
                      "the truncated segment is discarded — the report would lose its first half")
        self.assertIn(".push(assistantText)", cont)
        done = slice_between(TURN_FN, "if (toolCalls.length === 0) {",
                             "// The final turn ships no tools", "final-report exit")
        self.assertIn("_reportParts", done, "the final report must join the saved segments")
        self.assertIn("parts.join('')", done,
                      "segments resume mid-sentence, so they join with no separator")
        self.assertIn("(sa._reportParts || [])", done, "must tolerate a record without the field")

    def test_reassembled_report_says_so(self):
        self.assertIn("reassembled after", TURN_FN,
                      "a stitched-together report must be labelled for the parent")
        self.assertIn("reassembled after", FORMAT_REPORT, "and appear in the report meta")

    def test_a_cut_that_cannot_be_continued_is_still_disclosed(self):
        # On the last turn (or once the bound is spent) there is no continuation available, so
        # the half sentence is all there will ever be. It must be flagged, not shipped clean.
        done_block = slice_between(TURN_FN, "if (toolCalls.length === 0) {",
                                   "// The final turn ships no tools", "final-report exit")
        self.assertIn("sa._finalTruncated = true", done_block,
                      "a 'length' cut with no continuation left is delivered as if complete")
        self.assertIn("cut off mid-way", done_block, "the body must warn the reader")
        self.assertIn("TRUNCATED", FORMAT_REPORT, "and the meta line must carry it")

    def test_finish_reason_is_still_returned_by_the_client(self):
        # The port depends on llm_client surfacing it; if that ever stops, this test tells us.
        client = read(JS("modules/llm_client.js"))
        self.assertIn("finishReason", client)


class TestNoLoopExitIsSilent(unittest.TestCase):
    """L4: exits that returned a bare error or mislabeled chatter."""

    def test_execute_tool_never_returns_a_bare_error_line(self):
        self.assertNotIn("failed: ${sa.error", TOOL_EXEC,
                         "a bare ERROR line discarded the salvaged body")
        self.assertNotIn("was cancelled.`", TOOL_EXEC,
                         "a bare cancelled line discarded the salvaged body")

    def test_error_and_cancelled_branches_return_the_full_report(self):
        branch = slice_between(TOOL_EXEC, "if (sa.status === 'error' || sa.status === 'cancelled')",
                              "return {\n        output: formatSubagentReport(sa),\n        displayHtml: cardHtml,\n        summary: summaryLabel",
                              "error/cancel return")
        self.assertIn("formatSubagentReport(sa)", branch)

    def test_wrapup_grace_is_bounded(self):
        m = re.search(r"const SUBAGENT_WRAPUP_GRACE\s*=\s*(\d+)", CORE)
        self.assertTrue(m, "grace turns must be a named module-level constant")
        self.assertLessEqual(int(m.group(1)), 2, "one grace turn is the point; more is a stall")
        self.assertIn("turn < sa.maxTurns + graceTurns", LOOP_FN,
                      "the driver must be a while bounded by maxTurns + graceTurns")
        self.assertIn("isWrapUpTurn && toolCalls.length", TURN_FN,
                      "wrap-up tool calls must be intercepted, not executed")
        self.assertIn("sa.incomplete = true", TURN_FN,
                      "a run that still stalls must be labelled incomplete")

    def test_wrapup_interception_answers_every_tool_call(self):
        block = slice_between(TURN_FN, "if (isWrapUpTurn && toolCalls.length)",
                              "if (graceTurns < SUBAGENT_WRAPUP_GRACE)", "wrapup interception")
        self.assertIn("for (const call of toolCalls)", block,
                      "every tool_call_id must receive a result, or pairing breaks")
        self.assertIn("role: 'tool'", block)
        self.assertIn("tool_call_id: call.id", block)

    def test_budget_exhausted_fall_through_is_labelled(self):
        branch = slice_between(LOOP_FN, "} else if (sa.status !== 'done') {", "\n        return sa;",
                               "turn-budget fall-through")
        self.assertIn("sa.incomplete = true", branch,
                      "turn chatter must never be delivered as a clean 'done' report")
        self.assertIn("_salvageNotes(sa)", branch,
                      "and the body must be honest about what is there")
        self.assertIn("sa.status = 'done'", branch,
                      "status stays 'done' — the queue/delivery gates branch on that enum")

    def test_report_meta_surfaces_the_flags(self):
        for token in ("INCOMPLETE:", "elided to fit context"):
            self.assertIn(token, FORMAT_REPORT,
                          f"the meta line must carry {token} — the parent quotes it verbatim")


class TestSalvageOnErrorAndCancel(unittest.TestCase):
    """Kills the loss on error / cancel paths."""

    def test_error_branch_carries_partial_findings(self):
        self.assertIn("Salvaged partial findings", ERROR_BRANCH,
                      "an error used to destroy everything the run had learned")
        self.assertIn("_salvageNotes(sa)", ERROR_BRANCH,
                      "salvage wording must not claim a timeout on a non-timeout exit")
        self.assertNotIn("_buildTimeoutFallbackSummary(sa)", ERROR_BRANCH,
                         "that helper asserts 'before timing out' — wrong on this path")

    def test_cancelled_report_meta_names_who_stopped_it(self):
        # The meta line is what the parent quotes verbatim; a bare 'Status: cancelled'
        # leaves it guessing whether the user, the parent itself, or a bulk abort
        # ended the run. cancelReason (set by every cancelSubagent caller) must be
        # surfaced — and only for cancelled runs, where it is the distinguishing fact.
        self.assertIn("if (sa.status === 'cancelled' && sa.cancelReason) meta += ` | Cancelled: ${sa.cancelReason}`;",
                      FORMAT_REPORT,
                      "cancelled reports must say who stopped the run")

    def test_cancel_branch_salvages_like_timeout(self):
        # Two assignment sites (post-loop and catch) plus the definition itself.
        self.assertEqual(CORE.count("sa.summary = _salvageCancelSummary(sa);"), 2,
                         "both cancel branches (post-loop and catch) must salvage")
        self.assertNotIn("sa.summary || 'Subagent was cancelled.'", CORE,
                         "the old discard-everything default must be gone")

    def test_explicit_cancel_opts_into_partial_delivery(self):
        self.assertIn("deliverPartial: true", CANCEL_ACTION,
                      "subagent(action:\"cancel\") must deliver partial findings")
        self.assertIn("sa.deliverPartial = true", CANCEL_FN)
        self.assertIn("sa.deliveredToParent = true", CANCEL_FN)
        # deliveredToParent only in the non-deliverPartial path.
        guard = slice_between(CANCEL_FN, "if (opts.deliverPartial)", "try { sa.abortCtrl.abort()", "cancel split")
        self.assertIn("else", guard,
                      "an opting-in cancel must not mark the record already delivered")

    def test_bulk_aborts_do_not_opt_in(self):
        for name, block in (("abortSubagentsForSession", ABORT_SESSION), ("abortAllSubagents", ABORT_ALL)):
            with self.subTest(fn=name):
                self.assertNotIn("deliverPartial", block,
                                 f"{name} must stay silent — the parent pressed stop")

    def test_enqueue_gate_accepts_opted_in_cancels(self):
        self.assertIn("_isDeliverableStatus(sa)", ENQUEUE,
                      "the enqueue gate must share one rule with the async delivery gate")
        helper = slice_between(CORE, "function _isDeliverableStatus", "\nasync function _runSubagentLoop", "deliverable")
        self.assertIn("sa.status === 'done' || sa.status === 'error' || sa.status === 'timeout'", helper)
        self.assertIn("sa.deliverPartial === true", helper)
        self.assertIn("_isDeliverableStatus(sa)", TOOL_EXEC,
                      "the async completion gate must use the same rule")


class TestContextGuardElidesNeverDeletes(unittest.TestCase):
    """The guard degrades a long exploration instead of killing it."""

    def test_guard_rewrites_content_and_never_removes_messages(self):
        self.assertIn("m.role === 'tool'", CONTEXT_GUARD,
                      "only tool results may be elided — the brief and all prose stay")
        for bad in (".splice(", "sa.messages.filter(", "delete sa.messages"):
            self.assertNotIn(bad, CONTEXT_GUARD,
                             f"'{bad}' would orphan a tool_calls/tool_call_id pair")

    def test_guard_never_touches_the_newest_results(self):
        self.assertIn("SUBAGENT_CONTEXT_KEEP_RECENT_TOOLS", CONTEXT_GUARD)
        self.assertIn("if (toolIdxs.length <= keepRecent) return 0", CONTEXT_GUARD)

    def test_elision_is_marked_and_recoverable(self):
        self.assertIn("[elided ~", CONTEXT_GUARD, "the stub must say what happened")
        self.assertIn("re-run the tool", CONTEXT_GUARD, "and how to get the content back")
        self.assertIn("sa._pressureElided", CONTEXT_GUARD, "and be counted for the report meta")

    def test_trigger_and_target_are_separate_constants(self):
        trig = float(re.search(r"const SUBAGENT_CONTEXT_GUARD_TRIGGER\s*=\s*([\d.]+)", CORE).group(1))
        target = float(re.search(r"const SUBAGENT_CONTEXT_GUARD_TARGET\s*=\s*([\d.]+)", CORE).group(1))
        self.assertLess(target, trig, "eliding must stop below the trigger, or it thrashes")
        self.assertLessEqual(trig, 0.9, "trigger must leave room for the reply itself")

    def test_proactive_and_reactive_paths_are_both_wired(self):
        self.assertIn("projected >= SUBAGENT_CONTEXT_GUARD_TRIGGER", TURN_FN,
                      "elide before sending, using the estimate of the exact array being sent")
        self.assertIn("_recoverContextOverflow(sa, err)", LOOP_FN,
                      "and trim-and-retry once an overflow 400 arrives")
        self.assertIn("turn--", LOOP_FN, "the retried turn must reuse its turn number")
        retry = slice_between(CORE, "function _recoverContextOverflow", "\n// One model turn", "overflow recovery")
        self.assertIn("getSubagentContextGuard() === 'off'", retry, "honour the settings kill switch")
        self.assertIn("_pressureRetries", retry, "and bound the retries")
        self.assertIn("sa._turnDispatched", retry,
                      "replaying a turn after content landed would duplicate it and orphan a tool_call_id")
        self.assertIn("SUBAGENT_CONTEXT_GUARD_RETRY_TARGET", retry,
                      "a rejection needs a deeper cut than the proactive target, or the retry re-triggers")

    def test_retry_target_is_deeper_than_the_proactive_target(self):
        retry_t = float(re.search(r"const SUBAGENT_CONTEXT_GUARD_RETRY_TARGET\s*=\s*([\d.]+)", CORE).group(1))
        target = float(re.search(r"const SUBAGENT_CONTEXT_GUARD_TARGET\s*=\s*([\d.]+)", CORE).group(1))
        self.assertLess(retry_t, target,
                        "reactive trim must go deeper than the proactive one; the provider already rejected the body")

    def test_guard_is_exported_for_tests(self):
        exports = slice_between(CORE, "const subagentsCore = {", "};", "exports")
        for name in ("_applyContextGuard", "_contextPressure", "getSubagentContextGuard",
                     "getReportPreviewChars", "getBudgetNudgeMode"):
            self.assertIn(name, exports, f"{name} must stay reachable on window.subagentsCore")


class TestBudgetTelemetry(unittest.TestCase):
    """Nudges must inform without lying about what was measured."""

    def test_budget_line_never_quotes_billed_tokens(self):
        # usage.total_tokens is CUMULATIVE BILLED across turns — summing 14 prompts that mostly
        # re-send the same content. Presenting it as headroom is what made four subagents
        # report 250k-466k "tokens" against 128k windows.
        self.assertNotIn("usage.total_tokens", BUDGET_LINE,
                         "cumulative billed tokens are a cost figure, not context")
        self.assertNotIn("readChars", BUDGET_LINE,
                         "chars must never be shown where a token count is implied")
        self.assertNotIn("%", BUDGET_LINE, "coarse buckets, never a percentage of a chars/4 guess")

    def test_budget_states_turn_count_and_mode_gating(self):
        self.assertIn("turn ${turn}/${sa.maxTurns}", BUDGET_LINE)
        self.assertIn("if (mode === 'off') return ''", BUDGET_LINE)
        self.assertIn("context ${b}", BUDGET_LINE, "'full' adds a coarse context bucket")
        self.assertIn("nudgeMode !== 'off' && i === outcomes.length - 1", TURN_FN,
                      "exactly one budget line per turn, on the last tool result only")

    def test_budget_is_stated_once_in_the_system_prompt(self):
        self.assertIn("'BUDGET:'", PROMPT_FN)
        self.assertIn("buildSubagentSystemPrompt(sa.profile, sa.scope, availableTools, sa.maxTurns)", LOOP_FN,
                      "the frozen per-record maxTurns must actually reach the prompt")
        self.assertIn("run out of turns", PROMPT_FN,
                      "the prompt must say a partial answer is only acceptable on budget exhaustion")

    def test_nudge_accounting_is_not_inflated_by_nudge_text(self):
        # sa.readChars is bumped inside _executeSubagentToolCall, before the loop appends the
        # nudge — so "Read: …c" in the report stays a true measure of tool output.
        exec_fn = slice_between(CORE, "async function _executeSubagentToolCall",
                                "\n// Absorb one model turn", "tool exec")
        self.assertIn("sa.readChars += output.length", exec_fn,
                      "readChars must be counted from the raw tool output")
        self.assertNotIn("_budgetLine", exec_fn,
                         "the nudge is appended by the loop, after accounting")

    def test_pressure_buckets_are_coarse(self):
        bucket = slice_between(CORE, "function _contextBucket", "\n// Deliberately excludes", "context bucket")
        for label in ("critical", "high", "moderate", "low"):
            self.assertIn(f"'{label}'", bucket)
        self.assertNotIn("total_tokens", bucket)


class TestSettingsPlumbing(unittest.TestCase):
    """Three-way plumbing: default present, markup present, wiring present."""

    # key -> (element id, default value as written in CONFIG_DEFAULTS)
    KEYS = {
        'subagent-budget-nudge': ('settings-subagent-budget-nudge', 'turns'),
        'subagent-context-guard': ('settings-subagent-context-guard', 'on'),
        'subagent-report-preview-chars': ('settings-subagent-report-preview-chars', '6000'),
        # Run-log persistence (Subagent Trace Persistence plan v2). Traces default OFF:
        # they hold raw tool output and persist forever.
        'subagent-persist-logs': ('settings-subagent-persist-logs', 'true'),
        'subagent-persist-traces': ('settings-subagent-persist-traces', 'false'),
        'subagent-log-slug': ('settings-subagent-log-slug', 'true'),
    }

    def test_defaults_exist_in_config_defaults(self):
        defaults = slice_between(CONSTANTS, "const CONFIG_DEFAULTS", "const CONFIG_FILE", "defaults")
        for key, (_, expected) in self.KEYS.items():
            self.assertIn(f"'{key}': '{expected}'", defaults, f"{key} must ship a default")

    def test_markup_exists_for_every_new_setting(self):
        for key, (element_id, _) in self.KEYS.items():
            self.assertIn(f'id="{element_id}"', TEMPLATE, f"{element_id} missing from Settings")

    def test_dialogs_wire_every_new_setting(self):
        for key, (element_id, default) in self.KEYS.items():
            with self.subTest(key=key):
                self.assertIn(f"getElementById('{element_id}')", DIALOGS)
                self.assertIn(f"AppConfig.get('{key}', '{default}')", DIALOGS)
                self.assertIn(f"AppConfig.set('{key}'", DIALOGS)
                self.assertIn("_hasConfigListener", DIALOGS,
                              "listeners must stay idempotent across modal rebuilds")

    def test_tri_state_settings_are_selects_not_duo_switches(self):
        # setDuoSwitch is binary (data-val on/off), so 'turns' vs 'full' needs a <select>.
        for element_id in ("settings-subagent-budget-nudge", "settings-subagent-context-guard"):
            # The settings kit emits <select class="s-select" id="...">; accept either order.
            start = min(
                (idx for idx in (TEMPLATE.find(f'<select id="{element_id}">'),
                                 TEMPLATE.find(f'id="{element_id}"')) if idx != -1),
                default=-1)
            self.assertNotEqual(start, -1, f"{element_id} select not found")
            block = TEMPLATE[start:TEMPLATE.index("</select>", start)]
            self.assertIn("<option", block)
        self.assertIn('<option value="full">', TEMPLATE,
                      "context-pressure nudges must be reachable, not just off/turns")

    def test_readers_validate_their_config_values(self):
        reader = slice_between(CORE, "function getBudgetNudgeMode()", "\nfunction getSubagentContextGuard", "nudge reader")
        self.assertIn("return (v === 'off' || v === 'full') ? v : 'turns'", reader,
                      "an unknown stored value must fall back to the default mode")
        prev = slice_between(CORE, "function getReportPreviewChars()", "\n// 'off' | 'turns' | 'full'", "preview reader")
        self.assertIn("Math.min(Math.max(raw, 600), 20000)", prev,
                      "the stored cap must be clamped to a sane range")


class TestConstraintsHeld(unittest.TestCase):
    """The plan's non-goals, pinned so a later 'improvement' cannot quietly cross them."""

    def test_no_new_status_enum_values(self):
        statuses = set(re.findall(r"sa\.status = '([a-z]+)'", CORE))
        self.assertTrue(statuses, "expected the loop to assign statuses at all")
        for status in sorted(statuses):
            self.assertIn(status, {'queued', 'running', 'done', 'error', 'timeout', 'cancelled'},
                          f"'{status}' is a new sa.status value — ~10 sites branch on this enum")

    def test_denylist_is_untouched(self):
        deny = slice_between(CORE, "const SUBAGENT_TOOL_DENYLIST", "]);", "denylist")
        for name in ("edit", "write", "delete", "bash_run", "py_run", "subagent"):
            self.assertIn(f"'{name}'", deny, f"{name} must stay denied to subagents")
        self.assertNotIn("write_file", deny)

    def test_tool_choice_is_only_sent_alongside_tools(self):
        # The final turn ships an empty tools array, so NEITHER tools nor tool_choice is sent
        # and the turn stays schema-unconstrained. That is intentional; forcing a response
        # shape here would be the wide change the plan explicitly declined.
        client = read(JS("modules/llm_client.js"))
        guard = slice_between(client, "if (Array.isArray(tools) && tools.length > 0)",
                              "}", "tools guard")
        self.assertIn("requestBody.tools = tools", guard)
        self.assertIn("requestBody.tool_choice", guard,
                      "tool_choice must live inside the non-empty-tools guard")
        self.assertEqual(client.count("tool_choice"), 1,
                         "no other site may start constraining a subagent's response shape")

    def test_prompt_compression_is_not_wired_into_the_subagent_loop(self):
        # Elision is deliberately local to the subagent transcript; compaction is the parent's
        # concern and would need its own model call.
        self.assertNotIn("compress", TURN_FN)


if __name__ == "__main__":
    unittest.main(verbosity=2)
