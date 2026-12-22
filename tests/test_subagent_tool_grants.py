"""Regression tests for subagent tool grants (curated list + per-run widening).

These are source-structure tests in the style of test_mcp_bundle_js.py: the behaviour
lives in browser modules that need DOM + a model endpoint, so what is asserted here is
that the safety invariants and the config plumbing are still wired the way the design
requires. Each assertion names the invariant it protects.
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
    # Literal-ish paths keep lazy-load sandboxes able to prefetch the file.
    with open(path, "r", encoding="utf-8") as f:
        return f.read()


CONSTANTS = read(JS("constants.js"))
CORE = read(JS("modules/subagents_core.js"))
REGISTRY = read(JS("modules/tools_registry.js"))
PERMS = read(JS("modules/tools_permissions.js"))
TEMPLATE = read(os.path.join(_ROOT, "unpacked/index.template.html"))
SUBAGENT_TOOL = read(TOOLS("subagent.js"))
GRANTS_UI = read(JS("modules/subagent_grants_ui.js"))


def slice_between(src, start_marker, end_marker, name):
    start = src.index(start_marker)
    end = src.index(end_marker, start) + len(end_marker)
    return src[start:end]


# Constant declaration order: DENYLIST, NETWORK_TOOLS, BASELINE_TOOLS, TOOL_CATALOG,
# DEFAULT_GRANTS, PROFILE_LIST. Slices below are bounded to the block each test needs,
# so an assertion cannot pass by matching an adjacent list.
CONST_BLOCK = slice_between(CONSTANTS, "const SUBAGENT_TOOL_DENYLIST", "const SUBAGENT_NETWORK_TOOLS", "denylist")


class TestSubagentSafetyConstants(unittest.TestCase):
    """The sets that define what a subagent can never reach."""

    def test_denylist_covers_every_mutating_or_exec_tool(self):
        for name in ("subagent", "edit", "write", "rename", "delete", "bash_run",
                     "bash_fs", "bash_git", "py_run", "generate_image", "speech_to_text"):
            self.assertIn(f"'{name}'", CONST_BLOCK, f"{name} must be denied to subagents")

    def test_no_dangerous_tool_leaks_into_baseline(self):
        baseline = slice_between(CONSTANTS, "const SUBAGENT_BASELINE_TOOLS", "const SUBAGENT_TOOL_CATALOG", "baseline")
        for name in ("edit", "write", "delete", "rename", "bash_run", "py_run", "bash_git", "bash_fs", "subagent"):
            self.assertNotIn(f"'{name}'", baseline, f"{name} must never be a baseline subagent tool")

    def test_network_tools_are_named_and_separate(self):
        net = slice_between(CONSTANTS, "const SUBAGENT_NETWORK_TOOLS", "const SUBAGENT_BASELINE_TOOLS", "network")
        self.assertIn("duckduckgo_search", net)
        self.assertIn("fetch_url", net)

    def test_catalog_is_curated_and_excludes_dangerous(self):
        catalog = slice_between(CONSTANTS, "const SUBAGENT_TOOL_CATALOG", "const SUBAGENT_DEFAULT_GRANTS", "catalog")
        names = re.findall(r"'([a-z_]+)'", catalog)
        self.assertTrue(names, "curated catalog must list tools")
        for name in ("edit", "write", "delete", "bash_run", "py_run", "subagent", "generate_image"):
            self.assertNotIn(name, names)

    def test_defaults_are_subset_of_catalog(self):
        defs = slice_between(CONSTANTS, "const SUBAGENT_DEFAULT_GRANTS", "const SUBAGENT_PROFILE_LIST", "defaults")
        catalog = set(re.findall(r"'([a-z_]+)'",
                                 slice_between(CONSTANTS, "const SUBAGENT_TOOL_CATALOG",
                                               "const SUBAGENT_DEFAULT_GRANTS", "catalog")))
        for name in re.findall(r"'([a-z_]+)'", defs):
            self.assertIn(name, catalog, f"default grant '{name}' must also appear in the catalog")

    def test_constants_are_exported_to_window_and_es(self):
        for name in ("SUBAGENT_TOOL_DENYLIST", "SUBAGENT_NETWORK_TOOLS", "SUBAGENT_BASELINE_TOOLS",
                     "SUBAGENT_TOOL_CATALOG", "SUBAGENT_DEFAULT_GRANTS", "SUBAGENT_PROFILE_LIST"):
            self.assertIn(f"window.{name} = {name};", CONSTANTS)
            export_line = CONSTANTS[CONSTANTS.index("export {"):]
            self.assertIn(name, export_line)


class TestGrantPersistence(unittest.TestCase):
    """Grants live in .agent/tools.json and must survive a workspace open."""

    def test_tools_defaults_contain_subagents_block(self):
        defaults = slice_between(CONSTANTS, "function toolsDefaults()", "function viewersDefaults()", "toolsDefaults")
        self.assertIn("subagents:", defaults)
        self.assertIn("grantTools:", defaults)
        for profile in ("explore", "research"):
            self.assertIn(profile, defaults)

    def test_reconcile_preserves_subagents_key(self):
        # reconcileWorkspaceTools rebuilds the manifest from an explicit key list and then
        # rewrites the file, so a key missing from that literal is silently dropped.
        norm = slice_between(REGISTRY, "manifest = {", "const knownFiles", "manifest normalisation")
        self.assertIn("subagents:", norm)
        self.assertIn("normalizeSubagentsCfg", norm)

    def test_normalisation_rejects_non_string_entries(self):
        fn = slice_between(REGISTRY, "function normalizeSubagentProfileCfg", "function normalizeSubagentsCfg", "normalise")
        self.assertIn("Array.isArray(p.grantTools)", fn)
        self.assertIn("typeof n === 'string'", fn)

    def test_engine_writes_through_the_existing_persistence(self):
        persist = slice_between(CORE, "function persistProfileGrants", "function setProfileGrant", "persist")
        self.assertIn("getWorkspaceToolsConfig", persist)
        self.assertIn("setWorkspaceToolsConfig", persist)
        self.assertIn("saveWorkspaceToolsState", persist)


class TestEngineGating(unittest.TestCase):
    """A grant widens within the read-only pool and never past it."""

    def test_old_hardcoded_allowlist_is_gone(self):
        self.assertNotIn("SUBAGENT_EXPLORE_ALLOWLIST", CORE)
        self.assertNotIn("SUBAGENT_EXPLORE_ALLOWLIST", REGISTRY)

    def test_eligibility_rejects_writes_exec_and_ui_roundtrips(self):
        fn = slice_between(CORE, "function isEligibleForSubagent", "function getSubagentGrantableTools", "eligibility")
        self.assertIn("SUBAGENT_TOOL_DENYLIST", fn)
        self.assertIn("interactive", fn)
        self.assertIn("getToolIOKind", fn)
        # Stronger than getToolIOKind: git store, model spend, plan-file writes.
        scan = slice_between(CORE, "const SUBAGENT_FORBIDDEN_API_RE", "function isEligibleForSubagent", "api scan")
        for api in ("writeFile", "renameFile", "deleteFile", "mkdir", "gitStore", "callModel", "planFile"):
            self.assertIn(api, scan)

    def test_grant_check_is_applied_after_eligibility_not_before(self):
        sel = slice_between(CORE, "function getToolsForSubagent", "function buildSubagentSystemPrompt", "selection")
        elig = sel.index("isEligibleForSubagent(name)")
        grant = sel.index("SUBAGENT_BASELINE_TOOLS.has(name)")
        self.assertLess(elig, grant, "a grant must not be able to bypass the eligibility check")

    def test_selection_still_intersects_with_ask_mode(self):
        sel = slice_between(CORE, "function getToolsForSubagent", "function buildSubagentSystemPrompt", "selection")
        self.assertIn("getToolsForMode('ask'", sel)

    def test_per_run_tools_argument_is_validated_not_trusted(self):
        fn = slice_between(CORE, "function resolveRequestedExtraTools", "function resolveSubagentToolset", "validate")
        self.assertIn("getSubagentGrantableTools", fn)
        self.assertIn("rejected", fn)
        call = slice_between(CORE, "const requested = resolveRequestedExtraTools", "if (args.async === true)", "call site")
        self.assertIn("requested.rejected.length", call)
        self.assertIn("extraTools: requested.accepted", CORE)

    def test_already_available_names_are_not_reported_as_refused(self):
        # Baseline tools are absent from the grantable pool by design, so the 'already'
        # bucket must be compared against the effective toolset or `tools: ["read"]`
        # would hard-fail a perfectly valid request.
        fn = slice_between(CORE, "function resolveRequestedExtraTools", "function resolveSubagentToolset", "validate")
        self.assertIn("already", fn)
        self.assertIn("getToolsForSubagent(", fn)

    def test_report_discloses_run_grants(self):
        report = slice_between(CORE, "function formatSubagentReport", "function _removePendingCompletion", "report")
        self.assertIn("Run-granted", report)
        self.assertIn("Requested but not grantable", report)

    def test_tool_schema_exposes_tools_argument(self):
        self.assertIn('"tools"', SUBAGENT_TOOL)
        self.assertIn("THIS run only", SUBAGENT_TOOL)

    def test_tool_schema_requires_run_profile_and_task(self):
        parameters = slice_between(SUBAGENT_TOOL, '"parameters": {', '"modes": [', "subagent parameters")
        required = re.search(r'"required":\s*\[([^\]]*)\]', parameters)
        self.assertIsNotNone(required)
        required_names = set(re.findall(r'"([^"]+)"', required.group(1)))
        self.assertEqual({"profile", "task"}, required_names)
        self.assertIn("not required for 'status', 'wait', or 'cancel'", SUBAGENT_TOOL)

    def test_sync_schema_tailoring_preserves_run_requirements(self):
        fn = slice_between(REGISTRY, "function getToolsForMode", "function isToolDisabled", "getToolsForMode")
        self.assertIn("required: [...new Set([...(params.required || []), 'profile', 'task'])]", fn)
        self.assertNotIn("required: ['profile', 'task']", fn)

    def test_lifecycle_actions_skip_run_only_validation(self):
        fn = slice_between(REGISTRY, "function validateToolArgs", "window.validateToolArgs", "validateToolArgs")
        self.assertIn("['status', 'wait', 'cancel'].includes(action)", fn)
        self.assertIn("? []", fn)


class TestPermissionMode(unittest.TestCase):
    """'auto' skips prompts for read-only subagent calls; 'never' still wins."""

    def test_auto_short_circuit_is_after_the_never_check(self):
        fn = slice_between(PERMS, "async function checkPermission", "const sid = sessionId || state.activeSessionId", "checkPermission")
        self.assertLess(fn.index("level === 'never'"), fn.index("getPermissionMode"))
        self.assertLess(fn.index("level === 'always'"), fn.index("getPermissionMode"))

    def test_auto_requires_a_subagent_and_full_eligibility(self):
        # Delegating to isEligibleForSubagent (not getToolIOKind) means the shortcut cannot
        # approve an interactive tool or one that reaches git/model/write APIs.
        fn = slice_between(PERMS, "async function checkPermission", "const sid = sessionId || state.activeSessionId", "checkPermission")
        block = fn[fn.index("getPermissionMode"):]
        self.assertIn("opts.subagentId", fn)
        self.assertIn("isEligibleForSubagent(toolName)", block)
        self.assertNotIn("getToolIOKind", block)

    def test_default_is_ask(self):
        self.assertIn("'subagent-perm-mode': 'ask'", slice_between(CONSTANTS, "const CONFIG_DEFAULTS", "const CONFIG_FILE", "defaults"))


class TestSettingsWiring(unittest.TestCase):
    """Every control in the pane is actually bound, and the matrix is derived."""

    def test_perm_mode_switch_exists_and_is_bound(self):
        self.assertIn('id="settings-subagent-perm-mode"', TEMPLATE)
        self.assertIn("initDuoSwitch('settings-subagent-perm-mode'", read(JS("modules/ui_dialogs.js")))
        self.assertIn("AppConfig.set('subagent-perm-mode'", read(JS("modules/ui_dialogs.js")))

    def test_matrix_host_exists_and_is_rendered_on_tab_activation(self):
        self.assertIn('id="subagent-grant-panels"', TEMPLATE)
        modal = read(JS("modules/settings_modal.js"))
        branch = modal[modal.index("tabId === 'subagents'"):]
        self.assertIn("renderSubagentToolMatrix", branch[:400])

    def test_matrix_module_is_imported_by_the_entry_points(self):
        for entry in ("ui_chat.js", "ui_editor.js", "ui_explorer.js"):
            self.assertIn("./modules/subagent_grants_ui.js", read(JS(entry)))

    def test_matrix_reads_state_from_the_engine_not_its_own_copy(self):
        self.assertIn("resolveSubagentToolset", GRANTS_UI)
        # Core (baseline) tools are always-on and not revocable, so they are
        # summarised in one descriptive line instead of a list of disabled rows;
        # revocable rows must still write through the core.
        self.assertIn("setProfileGrant", GRANTS_UI)
        self.assertIn("resetProfileGrants", GRANTS_UI)
        self.assertIn("_saCoreSummary", GRANTS_UI)
        self.assertIn("Always included, not revocable", GRANTS_UI)
        self.assertNotIn("_saCoreRow", GRANTS_UI)

    def test_matrix_delegates_listeners_once(self):
        self.assertIn("_saMatrixBound", GRANTS_UI)


if __name__ == "__main__":
    unittest.main(verbosity=2)
