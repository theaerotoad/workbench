"""Phase 1 source-structure tests for subagent run persistence (plan v2).

The writer's behaviour is exercised by test_subagent_persist_harness.html in a real browser
(stubbed rawWrite). What is pinned here is the wiring the behaviour depends on: the single
_finalizeSubagent chokepoint and its ordering, the positive-flag pointer gate, the canonical
report-body builder, and the best-effort / never-throws writer contract.
"""

import os
import re
import sys
import unittest

_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
sys.path.insert(0, _ROOT)

JS = lambda *p: os.path.join(_ROOT, "unpacked/js", *p)


def read(path):
    with open(path, "r", encoding="utf-8") as f:
        return f.read()


def slice_between(src, start_marker, end_marker, name):
    try:
        start = src.index(start_marker)
        end = src.index(end_marker, start) + len(end_marker)
    except ValueError as e:
        raise AssertionError(f"cannot slice {name}: {e}") from e
    return src[start:end]


CORE = read(JS("modules/subagents_core.js"))
PERSIST = read(JS("modules/subagents_persist.js"))
SUBAGENTS_UI = read(JS("modules/subagents_ui.js"))
UI_LAYOUT = read(JS("modules/ui_layout.js"))
UI_CHAT = read(JS("ui_chat.js"))
CONSTANTS = read(JS("constants.js"))
TEMPLATE = read(os.path.join(_ROOT, "unpacked/index.template.html"))
DIALOGS = read(JS("modules/ui_dialogs.js"))

FORMAT_REPORT = slice_between(CORE, "function formatSubagentReport", "\nfunction _removePendingCompletion", "report formatter")
FINALIZE = slice_between(CORE, "async function _finalizeSubagent(sa)", "\nfunction cancelSubagent", "finalizer")
LOOP = slice_between(CORE, "async function _runSubagentLoop", "\nasync function _finalizeSubagent", "loop driver")


class TestFinalizer(unittest.TestCase):
    def test_loop_routes_through_finalizer_in_finally(self):
        self.assertIn("return await _finalizeSubagent(sa);", LOOP)
        self.assertNotIn("sa.resolveCompletion(sa);", LOOP, "completion must resolve only from the finalizer")

    def test_finalizer_order(self):
        idx = [FINALIZE.index(x) for x in (
            "sa.endedAt = Date.now();",
            "_releaseSlot(sa);",
            "persistSubagentRun(sa)",
            "sa.resolveCompletion(sa);",
            "_notifySubagentState(sa);",
        )]
        self.assertEqual(idx, sorted(idx), "slot release before persist, resolve only after persist settles")

    def test_persist_is_optional_chained_and_bounded(self):
        self.assertIn("window.subagentsPersist?.persistSubagentRun", FINALIZE)
        self.assertIn("Promise.race", FINALIZE)
        self.assertIn("setTimeout(resolve, 1500)", FINALIZE)
        self.assertIn("(sa.turn || 0) > 0", FINALIZE, "turn === 0 runs (cancelled before starting) get no file")

    def test_finalizer_never_throws(self):
        # Both the worker-pool cancel and the persist race are guarded; the body must not
        # let a persistence failure escape into the loop's caller.
        self.assertIn("try {\n            let timer;", FINALIZE)
        self.assertIn("catch (_) { /* persistence must never fail the run */ }", FINALIZE)

    def test_record_fields(self):
        self.assertIn("_logReportPath: null", CORE)
        self.assertIn("_logTracePath: null", CORE)
        self.assertIn("_logReportPersisted: false", CORE)
        self.assertIn("_logPersistError: null", CORE)


class TestReportPointer(unittest.TestCase):
    def test_single_body_builder(self):
        body = slice_between(CORE, "function buildSubagentReportBody(sa)", "\nfunction _removePendingCompletion", "body builder")
        self.assertIn("return sa.summary || (sa.error ? `Error: ${sa.error}` : '(No summary produced)');", body)
        # FORMAT_REPORT runs on to _removePendingCompletion, which now includes the
        # builder itself — assert against the formatter alone.
        formatter_only = FORMAT_REPORT[:FORMAT_REPORT.index("\n// Single source of the report body")]
        self.assertIn("buildSubagentReportBody(sa)", formatter_only)
        self.assertNotIn("(No summary produced)", formatter_only,
                         "the fallback must live in the builder, not inline in the formatter")
        self.assertIn("buildSubagentReportBody", slice_between(CORE, "const subagentsCore = {", "};", "exports"))

    def test_pointer_gated_on_positive_flag(self):
        self.assertIn("(sa._logReportPersisted && sa._logReportPath)", FORMAT_REPORT)
        self.assertIn("Full report saved to ${sa._logReportPath}", FORMAT_REPORT)

    def test_pointer_wording_avoids_banned_words(self):
        pointer = FORMAT_REPORT[FORMAT_REPORT.index("Full report saved to"):]
        pointer = pointer[:pointer.index("`")]
        for bad in ("INCOMPLETE", "TRUNCATED", "elided", "truncations"):
            self.assertNotIn(bad, pointer, f"pointer must not use {bad} — report-integrity harness greps for these")
        self.assertIn("not listed by list_files", pointer)
        self.assertIn("read it directly by path", pointer)

    def test_async_launch_acknowledgment_promises_no_path(self):
        exec_fn = slice_between(CORE, "async function executeSubagentTool(", "\nconst subagentsCore", "executeSubagentTool")
        ack = exec_fn[exec_fn.index("const out = `Launched background subagent"):exec_fn.index("return {\n            output: out")]
        self.assertIn(".agent/subagent/runs/", ack)
        self.assertNotIn("Full report saved to", ack, "no concrete path may be promised before finalization")


class TestPersistModule(unittest.TestCase):
    def test_imported_by_core_and_exported(self):
        self.assertIn("import './subagents_persist.js';", CORE)
        self.assertIn("window.subagentsPersist = subagentsPersist;", PERSIST)
        self.assertIn("export { subagentsPersist };", PERSIST)
        self.assertNotIn("from './subagents_core", PERSIST, "persist must not import core (cycle)")

    def test_functions_present(self):
        for name in ("function subagentLogPaths(sa)", "function serializeSubagentTrace(sa)",
                     "function renderSubagentReportFile(sa)", "async function persistSubagentRun(sa)",
                     "function slugifySubagentTask(text)"):
            self.assertIn(name, PERSIST)

    def test_writer_is_best_effort_and_never_throws(self):
        fn = slice_between(PERSIST, "async function persistSubagentRun(sa)", "const subagentsPersist", "persistSubagentRun")
        self.assertIn("try {", fn)
        self.assertIn("catch (e) {", fn)
        self.assertIn("sa._logPersistError", fn)
        # No executable throw: strip line comments first (the "never throw" comment
        # itself contains the word).
        code = "\n".join(ln for ln in fn.split("\n") if not ln.lstrip().startswith("//"))
        self.assertNotIn("throw", code)
        # Flag set only after the report write succeeds.
        self.assertLess(fn.index("await _writeLogFile(paths.reportPath"), fn.index("sa._logReportPersisted = true"))

    def test_settings_defaults_and_gates(self):
        self.assertIn("'subagent-persist-logs': 'true'", CONSTANTS)
        self.assertIn("'subagent-persist-traces': 'false'", CONSTANTS, "traces default OFF (raw tool output)")
        self.assertIn("'subagent-log-slug': 'true'", CONSTANTS)
        self.assertIn("!_cfgBool('subagent-persist-logs', 'true')", PERSIST)
        self.assertIn("_cfgBool('subagent-persist-traces', 'false')", PERSIST)
        self.assertIn("isWebDAV && !syncAgent", PERSIST, "WebDAV trace gate")

    def test_trace_allow_list_strips_runtime_fields(self):
        fn = slice_between(PERSIST, "function serializeSubagentTrace(sa)", "// ---------------------------------------------------------------- writer", "serialize")
        for runtime in ("abortCtrl", "completionPromise", "resolveCompletion", "uiRoot", "wallClockTimerId",
                        "_liveTurnUsage", "_turnUsageSnapshot", "_reportParts"):
            self.assertNotIn(runtime, fn, f"runtime field {runtime} must never be serialized")
        self.assertIn("function _mapModel(modelEntry)", PERSIST)
        self.assertIn("schemaVersion: 1", PERSIST)
        self.assertIn("SUBAGENT_LOG_MAX_TRACE_BYTES = 512 * 1024", PERSIST)
        self.assertIn("traceTruncated: false", PERSIST)
        self.assertIn("[image omitted:", PERSIST, "base64 data URLs must be replaced, never stored")

    def test_report_file_records_cancel_reason_for_parity(self):
        # The saved .md is the durable record of the same event formatSubagentReport
        # describes to the parent, so it must say who stopped a cancelled run too.
        fn = slice_between(PERSIST, "function renderSubagentReportFile(sa)", "// ---------------------------------------------------------------- trace", "render")
        self.assertIn("if (sa.status === 'cancelled' && sa.cancelReason) lines.push(`- Cancelled: ${sa.cancelReason}`);",
                      fn, "saved reports must record the cancel reason")

    def test_report_file_uses_canonical_body(self):
        fn = slice_between(PERSIST, "function renderSubagentReportFile(sa)", "// ---------------------------------------------------------------- trace", "render")
        self.assertIn("_reportBody(sa)", fn)
        body = slice_between(PERSIST, "function _reportBody(sa)", "// ---------------------------------------------------------------- paths", "_reportBody")
        self.assertIn("return sa.summary || (sa.error ? `Error: ${sa.error}` : '(No summary produced)');", body)

    def test_paths_are_timestamp_dash_form_with_random_suffix(self):
        self.assertIn("function _formatTimestampDash(ms)", PERSIST)
        self.assertIn("getUTCHours", PERSIST)
        self.assertIn("_randomHex8()", PERSIST)
        self.assertIn("getRandomValues", PERSIST)
        self.assertIn("crypto", PERSIST.lower())
        self.assertNotIn("index.json", PERSIST)
        self.assertNotIn("_subagentSeq", PERSIST)

    def test_compress_prompt_preserves_pointer_paths(self):
        self.assertIn("Full report saved to .agent/subagent/runs/", CONSTANTS)
        self.assertIn("Copy the path verbatim", CONSTANTS)


class TestSettingsPlumbing(unittest.TestCase):
    KEYS = {
        'subagent-persist-logs': ('settings-subagent-persist-logs', 'true'),
        'subagent-persist-traces': ('settings-subagent-persist-traces', 'false'),
        'subagent-log-slug': ('settings-subagent-log-slug', 'true'),
    }

    def test_markup_and_wiring(self):
        for key, (element_id, default) in self.KEYS.items():
            with self.subTest(key=key):
                self.assertIn(f'id="{element_id}"', TEMPLATE)
                self.assertIn(f"AppConfig.get('{key}', '{default}')", DIALOGS)
                self.assertIn(f"AppConfig.set('{key}'", DIALOGS)


class TestPhase2PersistedViews(unittest.TestCase):
    """Saved-report / post-reload thread views ride the ephemeral subagent: tab."""

    def test_lookup_matches_trace_by_id_then_report_header(self):
        fn = slice_between(PERSIST, "// ---------------------------------------------------------------- lookup", "// ---------------------------------------------------------------- writer", "lookup")
        self.assertIn("trace.id === id", fn, "trace lookup must be an exact id match")
        self.assertIn("# Subagent report", fn, "report fallback must key off the rendered header")
        self.assertIn("window.readFileContent", fn, "UI lookup reads via readFileContent, not the tool guard")
        self.assertIn("findPersistedSubagentRun", slice_between(PERSIST, "const subagentsPersist = {", "};", "persist exports"))
        # Duplicate ids (one per reload epoch, pre-seed) must resolve to the newest
        # run: file names lead with the end timestamp, so scans run reverse-sorted.
        self.assertEqual(fn.count(".sort().reverse()"), 2,
                         "both trace and report scans must prefer the newest file")
        self.assertIn("maxPersistedSubagentSeq", slice_between(PERSIST, "const subagentsPersist = {", "};", "persist exports"),
                      "the seed scan must be exported for subagents_core")

    def test_seed_scan_reads_headers_so_traces_off_still_works(self):
        # Traces default off: the seed must learn the max sa_N from .md headers too,
        # not only from trace JSONs.
        fn = slice_between(PERSIST, "async function maxPersistedSubagentSeq", "async function findPersistedSubagentRun", "seed scan")
        self.assertIn("JSON.parse(text)?.id", fn, "seed must read trace ids")
        self.assertIn("# Subagent report — ", fn, "seed must fall back to report headers")
        helper = slice_between(PERSIST, "function _seqFromPersistedId", "async function maxPersistedSubagentSeq", "seq parser")
        self.assertIn("/^sa_(\\d+)$/", helper, "seed must parse only well-formed sa_N ids")
        self.assertIn("try {", fn, "seed scan must never throw into module startup")

    def test_core_seeds_counter_from_disk_and_bumps_on_collision(self):
        seed = slice_between(CORE, "async function _seedSubagentSeq", "function createSubagentRecord", "seed")
        self.assertIn("window.subagentsPersist?.maxPersistedSubagentSeq?.()", seed,
                      "the counter must be seeded from persisted runs")
        self.assertIn("max > _subagentSeq", seed, "seeding must only ever raise the counter")
        self.assertIn("let _seqSeeded = false", CORE, "seeding must run at most once per page load")
        fn = slice_between(CORE, "function createSubagentRecord", "\nasync function _executeSubagentToolCall", "createSubagentRecord")
        self.assertIn("_seedSubagentSeq();", fn, "allocation must kick off the seed scan")
        self.assertIn("while (_subagents.has(`sa_${seq}`))", fn,
                      "allocation must bump past ids already held by a live record")
        self.assertIn("_seedSubagentSeq", slice_between(CORE, "const subagentsCore = {", "};", "core exports"))
        self.assertIn("createSubagentRecord", slice_between(CORE, "const subagentsCore = {", "};", "core exports"))

    def test_mount_dispatcher_prefers_live_then_persisted(self):
        mount = slice_between(SUBAGENTS_UI, "// Read-only rendering of a persisted run", "function hideSubagentView", "mount")
        self.assertIn("ensureSubagentRoot(sa)", mount)
        self.assertIn("_mountPersistedSubagentView(id, 'thread')", mount)
        self.assertIn("_mountPersistedSubagentView(id, 'report')", mount)
        self.assertIn("_renderPersistedTrace", mount)
        self.assertIn("_renderPersistedReport", mount)

    def test_open_tab_is_async_and_falls_back_to_persisted(self):
        fn = slice_between(SUBAGENTS_UI, "async function openSubagentTab", "function buildParentCardHtml", "openSubagentTab")
        self.assertIn("await window.subagentsPersist?.findPersistedSubagentRun?.(id)", fn)
        self.assertIn("subagentViewMode: mode", fn)

    def test_switch_tab_carries_view_mode(self):
        self.assertIn("opts.subagentViewMode || 'live'", UI_LAYOUT)

    def test_saved_report_button_gated_on_persisted_flag_in_both_cards(self):
        for src, name in ((SUBAGENTS_UI, "subagents_ui"), (CORE, "subagents_core")):
            with self.subTest(card=name):
                self.assertIn("data-open-subagent-report-id", src)
                self.assertIn("sa._logReportPersisted && sa._logReportPath", src)
                self.assertIn("Saved report", src)

    def test_chat_delegates_report_and_thread_clicks(self):
        self.assertIn("[data-open-subagent-report-id]", UI_CHAT)
        self.assertIn("openSubagentTab?.(saId, 'report')", UI_CHAT)
        self.assertIn("openSubagentTab?.(saId, 'thread')", UI_CHAT)

    def test_async_launch_gate_reserves_then_rechecks(self):
        # Reserve-then-recheck: task_runner batches read-only calls via Promise.all and
        # executeTool awaits checkPermission, so two async launches can interleave. The
        # record must be inserted BEFORE the gate runs, and a loser must delete its
        # reservation (never launch, never linger in the registry).
        gate = slice_between(CORE, "if (args.async === true) {", "// Fire-and-forget execution", "async launch gate")
        self.assertLess(gate.index("const sa = createSubagentRecord("), gate.index("const activeInSession"),
                        "reservation must precede the gate check")
        self.assertIn("s !== sa && isSubagentActiveStatus(s.status)", gate,
                      "the gate must exclude the just-reserved record itself")
        self.assertEqual(gate.count("_subagents.delete(sa.id);"), 2,
                         "both rejection branches must remove the reservation")
        self.assertIn("Multiple concurrent subagents are disabled", gate)
        self.assertIn("Maximum concurrent subagents", gate)

    def test_async_launch_refreshes_card_like_sync(self):
        # Regression: the async launch path used to call _runSubagentLoop without
        # onProgress, so the launch card froze at "Queued" / Turn 0 forever. The async
        # box is finalized immediately (no .tool-live-frame), so _updateParentRunningBox
        # must refresh the static .subagent-parent-card in place, plus once at completion.
        fn = slice_between(CORE, "function _updateParentRunningBox(sa, runningBox, headerText)", "function _notifySubagentState", "updateParentRunningBox")
        self.assertIn("querySelector('.subagent-parent-card')", fn)
        self.assertIn("cardEl.replaceWith(fresh)", fn)
        # The static refresh must strip indented template whitespace like the live-frame
        # branch above it — assigning the raw template let inherited pre-wrap render it
        # as blank bands in the card.
        self.assertIn("tmp.innerHTML = typeof window.normalizeBlockHTML === 'function'", fn)
        self.assertIn("window.normalizeBlockHTML(html)", fn)
        self.assertNotIn("tmp.innerHTML = buildParentCardHtml(sa);", fn)
        gate = slice_between(CORE, "if (args.async === true) {", "// Link synchronous subagent cancellation", "async launch")
        self.assertIn("_runSubagentLoop(sa, onAsyncProgress)", gate)
        self.assertIn("if (runningBox && runningBox.isConnected) _updateParentRunningBox(sa, runningBox);", gate)
        self.assertIn("!runningBox || !runningBox.isConnected", gate)

    def test_batch_group_expands_for_subagent_calls(self):
        # Live parent-card progress is written into the running box; a collapsed
        # tool-group hides it for the whole run (a lone subagent call has no group).
        runner = read(JS("modules/task_runner.js"))
        early = slice_between(runner, "// Tools marked expanded", "const resObj = await executeTool", "early auto-expand")
        self.assertIn("call.function.name === 'subagent'", early)
        self.assertIn("toolGroupContainer.classList.remove('collapsed')", early)
        self.assertIn("An explicit autoExpand=false setting still wins", early,
                      "the setting override must stay authoritative over the subagent default")

    def test_subagent_tabs_stay_ephemeral(self):
        # The persisted-view tab kind decision: subagent: tabs must stay out of
        # persistTabState, or a saved report resurrects as a stale tab after reload.
        self.assertIn("state.openTabs.filter(t => !isSubagentTab(t))", UI_LAYOUT)


class TestNoNewStatusValues(unittest.TestCase):
    def test_finalizer_and_persist_add_no_status_literals(self):
        statuses = set(re.findall(r"sa\.status = '([a-z]+)'", CORE))
        self.assertTrue(statuses)
        for status in sorted(statuses):
            self.assertIn(status, {'queued', 'running', 'done', 'error', 'timeout', 'cancelled'})
        # Assignment only: a read-only `sa.status === 'cancelled'` comparison
        # (e.g. gating the Cancelled: line) is fine; writing a status is not.
        self.assertIsNone(re.search(r"sa\.status\s*=(?!=)", PERSIST),
                          "persist must never assign a status")


if __name__ == "__main__":
    unittest.main(verbosity=2)
