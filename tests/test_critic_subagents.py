"""Source-structure regression coverage for critic subagent panels.

Behavior with stubbed model streams and DOM lives in the companion HTML harness. These
checks protect the safety and configuration contracts without requiring a live endpoint.
"""

import os
import re
import sys
import unittest

_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
sys.path.insert(0, _ROOT)

JS = lambda *p: os.path.join(_ROOT, "unpacked/js", *p)
TOOLS = lambda *p: os.path.join(_ROOT, "unpacked/tools", *p)


def read(path):
    # Literal paths keep lazy-loading Pyodide sandboxes able to prefetch the file.
    with open(path, "r", encoding="utf-8") as f:
        return f.read()


def slice_between(src, start_marker, end_marker, name):
    try:
        start = src.index(start_marker)
        end = src.index(end_marker, start) + len(end_marker)
    except ValueError as e:
        raise AssertionError(f"cannot slice {name}: {e}") from e
    return src[start:end]


CONSTANTS = read(JS("constants.js"))
CORE = read(JS("modules/subagents_core.js"))
PERSIST = read(JS("modules/subagents_persist.js"))
UI = read(JS("modules/subagents_ui.js"))
SETTINGS = read(JS("modules/subagent_critic_settings.js"))
GRANTS_UI = read(JS("modules/subagent_grants_ui.js"))
TEMPLATE = read(os.path.join(_ROOT, "unpacked/index.template.html"))
SUBAGENT_TOOL = read(TOOLS("subagent.js"))
PROMPT_MODES = read(JS("modules/prompt_modes.js"))
DIALOGS = read(JS("modules/ui_dialogs.js"))
SETTINGS_MODAL = read(JS("modules/settings_modal.js"))


class TestCriticConfiguration(unittest.TestCase):
    def test_profile_and_research_like_default_grants(self):
        self.assertIn("new Set(['explore', 'research', 'critic'])", CORE)
        self.assertIn("const SUBAGENT_PROFILE_LIST = ['explore', 'research', 'critic'];", CONSTANTS)
        defaults = slice_between(CONSTANTS, "const SUBAGENT_DEFAULT_GRANTS", "const SUBAGENT_PROFILE_LIST", "defaults")
        self.assertIn("critic: ['view_office', 'diff', 'hexdump', 'audio_meta', 'duckduckgo_search', 'fetch_url']", defaults)
        fresh = slice_between(CONSTANTS, "function toolsDefaults()", "function viewersDefaults()", "fresh defaults")
        self.assertIn("critic: { grantTools:", fresh)

    def test_critic_settings_are_app_config_not_model_roles(self):
        defaults = slice_between(CONSTANTS, "const CONFIG_DEFAULTS", "const CONFIG_FILE", "config defaults")
        self.assertIn("'subagent-critic-models': []", defaults)
        self.assertIn("'subagent-critic-allow-parallel': 'false'", defaults)
        self.assertIn("'subagent-critic-max-concurrent': '2'", defaults)
        models = read(JS("models.js"))
        self.assertNotIn("subagent-critic-models", models)
        self.assertNotIn("critic", slice_between(CONSTANTS, "const MODEL_ROLES", "const MODEL_UUID_RE", "roles"))

    def test_public_tool_schema_documents_panel_and_child_limits(self):
        self.assertIn('"enum": ["explore", "research", "critic"]', SUBAGENT_TOOL)
        self.assertIn("one aggregated result in configuration order", SUBAGENT_TOOL)
        self.assertIn("Critic children must be synchronous 'explore' or 'research' calls only", SUBAGENT_TOOL)
        self.assertIn("required\": [\"profile\", \"task\"]", SUBAGENT_TOOL)

    def test_runtime_prompt_explains_critic_panels(self):
        self.assertIn('profile="critic"', PROMPT_MODES)
        self.assertIn("one aggregated payload in configuration order", PROMPT_MODES)
        self.assertIn("getCriticConcurrency", PROMPT_MODES)


class TestCriticSafetyBoundaries(unittest.TestCase):
    def test_hard_denylist_and_catalog_remain_unchanged(self):
        deny = slice_between(CONSTANTS, "const SUBAGENT_TOOL_DENYLIST", "const SUBAGENT_NETWORK_TOOLS", "denylist")
        for name in ("subagent", "edit", "write", "delete", "bash_run", "py_run"):
            self.assertIn(f"'{name}'", deny)
        catalog = slice_between(CONSTANTS, "const SUBAGENT_TOOL_CATALOG", "const SUBAGENT_DEFAULT_GRANTS", "catalog")
        self.assertNotIn("'subagent'", catalog)
        self.assertNotIn("'subagent'", slice_between(CONSTANTS, "const SUBAGENT_BASELINE_TOOLS", "const SUBAGENT_TOOL_CATALOG", "baseline"))

    def test_only_critic_gets_narrowed_synchronous_schema(self):
        fn = slice_between(CORE, "function getToolsForSubagent", "function collectSubagentToolBundles", "toolsets")
        self.assertIn("if (profile === 'critic'", fn)
        self.assertIn("['profile', 'task', 'rationale', 'scope', 'tools']", fn)
        self.assertIn("enum: ['explore', 'research']", fn)
        self.assertIn("required: ['profile', 'task']", fn)
        self.assertNotIn("'status'", fn[fn.index("const props = {}"):fn.index("filtered.push({")])

    def test_nested_tool_calls_are_rejected_before_worker_execution(self):
        fn = slice_between(CORE, "async function _executeSubagentToolCall", "function _absorbTurnUsage", "nested execution")
        intercept = fn.index("if (toolName === 'subagent' && sa.isCriticMember)")
        worker = fn.index("await window.runToolInWorker")
        self.assertLess(intercept, worker)
        self.assertIn("childProfile === 'critic'", fn)
        self.assertIn("!['explore', 'research'].includes(childProfile)", fn)
        self.assertIn("args.async === true", fn)
        self.assertIn("args.subagent_id", fn)
        self.assertIn("parentAbortSignal: sa.abortCtrl.signal", fn)
        self.assertIn("child.subagentStatus", fn)

    def test_extra_tools_cannot_bypass_nested_subagent_denial(self):
        fn = slice_between(CORE, "function resolveRequestedExtraTools", "function resolveSubagentToolset", "extra tools")
        self.assertIn("if (name === 'subagent') { rejected.push(name); continue; }", fn)


class TestCriticSchedulingAndLifecycle(unittest.TestCase):
    def test_critic_scheduler_is_separate_and_bounded(self):
        self.assertIn("let _activeCriticSlots = 0;", CORE)
        self.assertIn("const _criticSlotWaiters = [];", CORE)
        acquire = slice_between(CORE, "function _acquireSlot", "function _releaseSlot", "acquire")
        self.assertIn("sa.isCriticMember === true", acquire)
        self.assertIn("getCriticConcurrency()", acquire)
        self.assertIn("getEffectiveConcurrency()", acquire)
        concurrency = slice_between(CORE, "function getCriticConcurrency", "function getConfiguredMaxTurns", "critic concurrency")
        self.assertIn("Math.min(Math.max(raw, 2), 8)", concurrency)
        self.assertIn("!== 'true') return 1", concurrency)

    def test_coordinator_does_not_acquire_a_slot(self):
        fn = slice_between(CORE, "async function _runCriticPanel", "async function _executeCriticPanel", "panel coordinator")
        self.assertNotIn("_acquireSlot(panel)", fn)
        self.assertIn("_runSubagentLoop(member", fn)
        self.assertIn("for (const member of panel.criticMembers) await runMember(member)", fn)
        self.assertIn("Promise.all(panel.criticMembers.map(runMember))", fn)

    def test_member_and_nested_records_are_not_top_level(self):
        self.assertIn("return !!sa && !sa.isCriticMember && !sa.isNestedInvestigator;", CORE)
        self.assertIn("!s.isCriticPanel", CORE, "ordinary async gate must not count critic panels")
        usage = slice_between(CORE, "function _recordSubagentUsageOnParentGen", "function formatSubagentReport", "usage")
        self.assertIn("sa.isCriticMember || sa.isNestedInvestigator", usage)

    def test_panel_cancellation_aborts_members_and_queued_runs(self):
        fn = slice_between(CORE, "function _cancelCriticPanel", "function cancelSubagent", "panel cancel")
        self.assertIn("panel.abortCtrl.abort()", fn)
        self.assertIn("for (const member of (panel.criticMembers || []))", fn)
        self.assertIn("fromCriticPanel: true", fn)
        self.assertIn("checkWake: false", fn)

    def test_async_panel_enqueues_only_panel_completion(self):
        fn = slice_between(CORE, "async function _executeCriticPanel", "async function executeSubagentTool", "async panel")
        self.assertIn("_enqueuePendingCompletion(panel)", fn)
        self.assertNotIn("_enqueuePendingCompletion(member)", fn)
        self.assertIn("removeEventListener('abort', onParentAbort)", fn)
        self.assertIn("!s.isCriticPanel", read(JS("modules/subagents_core.js")))


class TestCriticResolutionAndAggregation(unittest.TestCase):
    def test_empty_config_uses_default_and_invalid_config_fails(self):
        fn = slice_between(CORE, "function resolveCriticModels", "function getToolsForSubagent", "model resolution")
        self.assertIn("if (!configuredIds.length)", fn)
        self.assertIn("resolveSubagentModel(sessionId)", fn)
        self.assertIn("unknown model ID", fn)
        self.assertIn("not \"llm\"", fn)
        self.assertIn("no assessments were silently omitted", fn)
        self.assertIn("if (seen.has(key)) continue;", fn)

    def test_member_models_are_resolved_per_record(self):
        loop = slice_between(CORE, "async function _runSubagentLoop", "async function _finalizeSubagent", "run loop")
        self.assertIn("getToolsForSubagent(sa.profile, !!sa.modelEntry.hasVision, sa.extraTools)", loop)
        turn = slice_between(CORE, "async function _runSubagentTurn", "async function _runSubagentLoop", "turn")
        self.assertIn("entry: sa.modelEntry", turn)

    def test_aggregate_is_ordered_and_includes_failures(self):
        body = slice_between(CORE, "function buildSubagentReportBody", "function _removePendingCompletion", "aggregate body")
        self.assertIn("sa.criticMembers.map((member, index)", body)
        self.assertIn("## Critic ${index + 1}: ${label}", body)
        self.assertIn("member.status", body)
        self.assertIn("member.incomplete", body)
        self.assertIn("member.error", body)
        self.assertIn("member.cancelReason", body)
        self.assertIn("Saved member report: ${member._logReportPath}", body)
        panel = slice_between(CORE, "async function _runCriticPanel", "async function _executeCriticPanel", "panel aggregate")
        self.assertIn("panel.usage[key]", panel)
        self.assertIn("panel.toolCallCount = sum('toolCallCount')", panel)
        self.assertIn("panel.readChars = sum('readChars')", panel)


class TestCriticPersistenceAndDisplay(unittest.TestCase):
    def test_trace_metadata_keeps_schema_version(self):
        fn = slice_between(PERSIST, "function serializeSubagentTrace", "// ---------------------------------------------------------------- writer", "trace")
        self.assertIn("schemaVersion: 1", fn)
        for field in ("panelId", "criticIndex", "parentSubagentId", "isCriticPanel", "isCriticMember", "isNestedInvestigator"):
            self.assertIn(field, fn)
        self.assertNotIn("from './subagents_core", PERSIST)

    def test_report_mirror_and_panel_model_label(self):
        core_body = slice_between(CORE, "function buildSubagentReportBody", "function _removePendingCompletion", "core body")
        persist_body = slice_between(PERSIST, "function _reportBody", "// ---------------------------------------------------------------- paths", "persist body")
        normalize = lambda s: (s
            .replace("function buildSubagentReportBody(sa)", "function _reportBody(sa)")
            .replace("buildSubagentReportBody(member)", "_reportBody(member)"))
        core_body = core_body[:core_body.rindex("\nfunction _removePendingCompletion")].rstrip()
        persist_body = persist_body[:persist_body.rindex("// ---------------------------------------------------------------- paths")].rstrip()
        self.assertEqual(normalize(core_body), normalize(persist_body))
        report = slice_between(PERSIST, "function renderSubagentReportFile", "// ---------------------------------------------------------------- trace", "report")
        self.assertIn("`${sa.criticMembers?.length || 0} critic models`", report)
        self.assertIn("- Critic panel ID: ${sa.criticPanelId}", report)
        self.assertIn("- Critic index: ${sa.criticIndex + 1}", report)

    def test_cards_expose_member_links_and_aggregate_label(self):
        self.assertIn("function _criticMemberLinks", UI)
        self.assertIn("data-open-subagent-report-id", UI)
        self.assertIn("data-open-subagent-id", UI)
        self.assertIn("function _buildCriticMemberLinksHtml", CORE)
        self.assertIn("_buildCriticMemberLinksHtml(sa)", CORE)

    def test_grants_do_not_claim_one_vision_flag_for_all_members(self):
        self.assertIn("visionVariesByMember: profile === 'critic'", CORE)
        self.assertIn("hasVision: profile === 'critic' ? null : !!hasVision", CORE)
        self.assertIn("Vision-dependent tools vary by critic member model", GRANTS_UI)
        self.assertIn("['explore', 'research', 'critic']", GRANTS_UI)
        self.assertIn("['explore', 'research', 'critic']", read(JS("modules/tool_detail_ui.js")))


class TestCriticSettingsWiring(unittest.TestCase):
    def test_controls_and_persistence_module_exist(self):
        for element_id in (
            "settings-subagent-critic-models",
            "settings-subagent-critic-add",
            "settings-subagent-critic-allow-parallel",
            "settings-subagent-critic-max-concurrent",
        ):
            self.assertIn(f'id="{element_id}"', TEMPLATE)
        self.assertIn("openToolModelPicker", SETTINGS)
        self.assertIn("{ types: ['llm'] }", SETTINGS)
        self.assertIn("AppConfig?.set('subagent-critic-models'", SETTINGS)
        self.assertIn("data-critic-action=\"up\"", SETTINGS)
        self.assertIn("data-critic-action=\"down\"", SETTINGS)
        self.assertIn("data-critic-action=\"remove\"", SETTINGS)
        self.assertIn("Math.min(Math.max(parsed, 2), 8)", SETTINGS)
        self.assertIn("_criticBound", SETTINGS)

    def test_entry_points_and_initial_application_are_wired(self):
        for entry in ("ui_chat.js", "ui_editor.js", "ui_explorer.js"):
            self.assertIn("./modules/subagent_critic_settings.js", read(JS(entry)))
        self.assertIn("initSubagentCriticSettings", DIALOGS)
        self.assertIn("initSubagentCriticSettings", SETTINGS_MODAL)
        self.assertIn("window.initSubagentCriticSettings = initSubagentCriticSettings", SETTINGS)


if __name__ == "__main__":
    unittest.main(verbosity=2)
