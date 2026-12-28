"""Structural tests for the unified settings design kit and Tool Detail.

Browser behaviour (DOM interaction, focus trap, theme rendering) needs a
real browser; this file asserts the invariants that keep the kit honest:

- settings_kit.js exports every builder with AST_EXPORTS markers;
- the template panes no longer use tri-switch/duo-switch markup or inline
  styles (except the allow-listed background thumbnail / slider value
  containers and the hidden file inputs that use `hidden` instead);
- tool_detail_ui.js persists through the existing save paths only;
- all four install call sites route to openToolDetail;
- settings-kit.css uses no hardcoded hex colors;
- customTools[].enabled is honoured by getToolsForMode (step 17).
"""

import os
import re
import sys
import unittest

_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
sys.path.insert(0, _ROOT)

JS = lambda *p: os.path.join(_ROOT, "unpacked/js", *p)
CSS = lambda *p: os.path.join(_ROOT, "unpacked/styles", *p)


def read(path):
    with open(path, "r", encoding="utf-8") as f:
        return f.read()


TEMPLATE = read(os.path.join(_ROOT, "unpacked/index.template.html"))
KIT_JS = read(JS("modules/settings_kit.js"))
KIT_CSS = read(CSS("settings-kit.css"))
DETAIL_JS = read(JS("modules/tool_detail_ui.js"))
SETTINGS_MODAL_JS = read(JS("modules/settings_modal.js"))
TOOLS_UI = read(JS("modules/tools_ui.js"))
REGISTRY = read(JS("modules/tools_registry.js"))
GITHUB_JS = read(JS("github.js"))
UI_CHAT = read(JS("ui_chat.js"))


def slice_between(src, start_marker, end_marker, name):
    start = src.index(start_marker)
    end = src.index(end_marker, start) + len(end_marker)
    return src[start:end]


def settings_panes(template):
    """Slice from the first settings pane to the end of the modal body."""
    start = template.index('<section class="settings-pane')
    end = template.index('<!-- Compatibility anchors')
    return template[start:end]


class TestKitExports(unittest.TestCase):
    def test_builders_exported_with_markers(self):
        self.assertIn("// --- AST_EXPORTS_START ---", KIT_JS)
        self.assertIn("// --- AST_EXPORTS_END ---", KIT_JS)
        exports = slice_between(KIT_JS, "// --- AST_EXPORTS_START ---", "// --- AST_EXPORTS_END ---", "exports")
        for name in ("sSection", "sField", "sSwitch", "sSegmented", "sNumberField",
                     "sTextField", "sSelect", "sSlider", "sButton", "sBadge",
                     "sListRow", "sEmptyState", "sBanner", "sSubtabs", "sSettingRow",
                     "wireSettingsSwitch", "wireSettingsSegmented", "wireSettingsSlider",
                     "escapeHtml"):
            self.assertIn(f"window.{name}", exports, f"window.{name} must be exported")

    def test_kit_does_not_touch_storage(self):
        # Only the code body matters: the header comment names AppConfig.set
        # as an *example* caller callback.
        body = KIT_JS.split("*/", 1)[1].split("// --- AST_EXPORTS_START ---")[0]
        self.assertNotIn("localStorage", body)
        self.assertNotIn("AppConfig", body)
        self.assertNotIn("saveWorkspaceToolsState", body)


class TestBulkResetDefaults(unittest.TestCase):
    """Workspace-tab Danger Zone: bulk resets of shipped prompts / built-in tools."""

    def _slice(self, src, start_marker, end_marker):
        start = src.index(start_marker)
        return src[start:src.index(end_marker, start)]

    def test_danger_zone_lives_in_workspace_pane(self):
        start = TEMPLATE.index('id="settings-pane-workspace"')
        end = TEMPLATE.index('</section>', start)
        block = TEMPLATE[start:end]
        self.assertIn('id="settings-reset-prompts"', block)
        self.assertIn('id="settings-reset-tools"', block)
        self.assertIn('id="settings-reset-prompts-count"', block)
        self.assertIn('id="settings-reset-tools-count"', block)
        self.assertIn('s-button--danger', block)

    def test_registry_bulk_wrappers_exported_and_scoped(self):
        for name in ("countModifiedPrompts", "resetAllPromptsToDefault",
                     "countModifiedBuiltinTools", "resetAllBuiltinToolsToDefault"):
            with self.subTest(fn=name):
                self.assertIn(f"window.{name} = {name};", REGISTRY)
        prompts = self._slice(REGISTRY, "function resetAllPromptsToDefault", "// --- AST_EXPORTS_START ---")
        self.assertIn("PROMPT_MODE_ORDER", prompts)
        self.assertIn("saveModePrompts", prompts)
        tools = self._slice(REGISTRY, "function resetAllBuiltinToolsToDefault", "// --- AST_EXPORTS_START ---")
        self.assertIn("BUILTIN_TOOL_NAMES", tools)
        self.assertIn("resetToolToDefault(name)", tools)
        # Snapshot the modified set before mutating: re-counting inside the
        # loop would stop after the first reset.
        self.assertIn("const modified = new Set(", tools)
        # Custom tools are outside BUILTIN_TOOL_NAMES and must never be touched.
        self.assertNotIn("loadToolFilesState()", tools.split("modified.forEach")[1])

    def test_modal_wires_both_buttons_with_count_aware_confirms(self):
        self.assertIn("document.getElementById('settings-reset-prompts')", SETTINGS_MODAL_JS)
        self.assertIn("document.getElementById('settings-reset-tools')", SETTINGS_MODAL_JS)
        self.assertIn("window.resetAllPromptsToDefault()", SETTINGS_MODAL_JS)
        self.assertIn("window.resetAllBuiltinToolsToDefault()", SETTINGS_MODAL_JS)
        self.assertIn("danger: true", SETTINGS_MODAL_JS)
        # Counts refresh when the workspace tab is shown, not just after a reset.
        workspace = self._slice(SETTINGS_MODAL_JS, "} else if (tabId === 'workspace') {", "} else if (tabId === 'subagents') {")
        self.assertIn("window.refreshResetCounts()", workspace)


class TestTemplateKitMigration(unittest.TestCase):
    def test_no_tri_or_duo_switch_in_settings_panes(self):
        panes = settings_panes(TEMPLATE)
        self.assertNotIn("tri-switch", panes)
        self.assertNotIn("duo-switch", panes)
        self.assertNotIn("tri-btn", panes)

    def test_no_inline_styles_in_migrated_panes(self):
        # Phase 2 migrated Workspace / Appearance / Subagents / Security /
        # Data / About; the MCP / Viewers / Skills browse panes keep their
        # legacy inline styles until Phase 5's purge.
        migrated_ids = ("settings-pane-workspace", "settings-pane-appearance",
                        "settings-pane-subagents", "settings-pane-security",
                        "settings-pane-data", "settings-pane-about")
        for pane_id in migrated_ids:
            start = TEMPLATE.index(f'id="{pane_id}"')
            end = TEMPLATE.index('</section>', start)
            block = TEMPLATE[start:end]
            # Tolerated: the models-modal-close compat button's display:none
            # lives outside these panes; the Data button row's flex container.
            allowed = re.compile(r'style="(?:display:flex; gap:8px; flex-wrap:wrap;)"')
            for match in re.finditer(r'style="[^"]*"', block):
                self.assertTrue(allowed.search(match.group(0)),
                                f"unexpected inline style in {pane_id}: {match.group(0)}")

    def test_kit_stylesheet_linked_after_settings_modal(self):
        kit_pos = TEMPLATE.index('href="./styles/settings-kit.css"')
        modal_pos = TEMPLATE.index('href="./styles/settings-modal.css"')
        subagents_pos = TEMPLATE.index('href="./styles/subagents.css"')
        self.assertLess(modal_pos, kit_pos)
        self.assertLess(kit_pos, subagents_pos)

    def test_kit_and_detail_modules_registered(self):
        self.assertIn('src="./js/modules/settings_kit.js"', TEMPLATE)
        # tool_detail_ui.js is pulled in by the three host entry points.
        for host in ("ui_chat.js", "ui_editor.js", "ui_explorer.js"):
            self.assertIn("./modules/tool_detail_ui.js", read(JS(host)), host)

    def test_configure_pane_present(self):
        self.assertIn('id="newtool-pane-configure"', TEMPLATE)
        self.assertIn('id="newtool-pane-configure-body"', TEMPLATE)
        self.assertIn('data-pane="configure"', TEMPLATE)

    def test_footer_hint_names_the_action(self):
        # Create vs Install must be self-explanatory in the footer.
        self.assertIn('id="newtool-footer-hint"', TEMPLATE)
        self.assertIn("newtool-footer-hint", TOOLS_UI)
        self.assertIn("Create writes this source", TOOLS_UI)
        self.assertIn("Install adds the imported file", TOOLS_UI)


class TestToolDetailWiring(unittest.TestCase):
    def test_detail_uses_existing_persistence_paths(self):
        self.assertIn("setToolSettingValue", DETAIL_JS)
        self.assertIn("setToolPermission", DETAIL_JS)
        self.assertIn("setProfileGrant", DETAIL_JS)
        self.assertIn("getProfileGrants", DETAIL_JS)
        self.assertIn("isEligibleForSubagent", DETAIL_JS)
        self.assertIn("saveWorkspaceToolsState", DETAIL_JS)
        self.assertIn("setToolLocked", DETAIL_JS)

    def test_detail_never_explains_never_as_grantable(self):
        # Permission 'never' must render an explanation banner, not dead checkboxes.
        self.assertIn("Permission is set to", DETAIL_JS)

    def test_install_paths_route_to_detail(self):
        # Each handler guards with typeof window.openToolDetail and calls it,
        # so two mentions per handler (import + blank).
        self.assertEqual(UI_CHAT.count("window.openToolDetail(result.name || name)"), 2,
                         "import + blank install handlers")
        self.assertIn("window.openToolDetail(result.name || name)", GITHUB_JS, "browse install")
        self.assertIn("window.openToolDetail(res.name || bundleName)", TOOLS_UI, "MCP create bundle")

    def test_controller_hydrates_configure(self):
        self.assertIn("subTab === 'configure'", SETTINGS_MODAL_JS)
        self.assertIn("renderToolDetail", SETTINGS_MODAL_JS)
        self.assertIn("typeof window.renderToolDetail === 'function'", SETTINGS_MODAL_JS)

    def test_security_rows_deep_link(self):
        self.assertIn("openToolDetail", TOOLS_UI)


class TestEnableSemantics(unittest.TestCase):
    def test_get_tools_for_mode_honors_enabled(self):
        fn = slice_between(REGISTRY, "function getToolsForMode", "function isToolDisabled", "getToolsForMode")
        self.assertIn("isToolDisabled", fn)

    def test_create_tool_file_returns_name(self):
        fn = slice_between(REGISTRY, "function createToolFile", "window.createToolFile", "createToolFile")
        self.assertIn("return { ok: true, name", fn)


class TestKitCss(unittest.TestCase):
    def test_no_hardcoded_hex(self):
        # The kit must be token-only; hex literals are the stale-palette smell.
        self.assertIsNone(re.search(r"#[0-9a-fA-F]{3,8}\b", KIT_CSS), "kit CSS must not hardcode hex colors")

    def test_slider_is_styled(self):
        self.assertIn('input[type="range"]', KIT_CSS)
        self.assertIn(".s-slider-value", KIT_CSS)

    def test_aliases_present(self):
        for cls in (".settings-panel-group", ".settings-panel-header", ".tri-switch", ".newtool-source-tab"):
            self.assertIn(cls, KIT_CSS, f"alias for {cls} must exist")

    def test_danger_zone_clear_checklist_lives_in_data_pane(self):
        # The Clear Data checklist lives inline in the Data pane's Danger
        # Zone (no standalone modal). The Workspace pane carries its own,
        # separate Danger Zone (bulk defaults reset, see
        # TestBulkResetDefaults) — only clear-data stays Data-only.
        data_start = TEMPLATE.index('id="settings-pane-data"')
        about_start = TEMPLATE.index('id="settings-pane-about"')
        data_block = TEMPLATE[data_start:about_start]
        self.assertIn("Danger Zone", data_block)
        for opt in ("checkpoints", "sessions", "models", "custom-tools", "settings", "ws-caches"):
            self.assertIn(f'id="cleardata-opt-{opt}"', data_block)
            self.assertEqual(TEMPLATE.count(f'id="cleardata-opt-{opt}"'), 1)
        self.assertIn('id="cleardata-ws-caches-desc"', data_block)
        self.assertIn('id="cleardata-confirm"', data_block)
        self.assertIn('id="cleardata-select-all"', data_block)
        self.assertIn('id="cleardata-select-none"', data_block)
        self.assertNotIn('id="btn-clear-data"', TEMPLATE)
        self.assertNotIn("cleardata-modal-overlay", TEMPLATE)
        workspace_start = TEMPLATE.index('id="settings-pane-workspace"')
        appearance_start = TEMPLATE.index('id="settings-pane-appearance"')
        self.assertNotIn("cleardata-opt-", TEMPLATE[workspace_start:appearance_start])
        # Defaults preserved from the old modal: checkpoints, sessions,
        # settings checked; the rest unchecked.
        for opt in ("checkpoints", "sessions", "settings"):
            self.assertRegex(data_block, rf'id="cleardata-opt-{opt}" checked')
        for opt in ("models", "custom-tools", "ws-caches"):
            self.assertNotRegex(data_block, rf'id="cleardata-opt-{opt}"[^>]*checked')

    def test_clear_checklist_kit_styled_and_confirmed(self):
        self.assertIn(".s-checklist-option", KIT_CSS)
        self.assertIn(".s-checkbox", KIT_CSS)
        self.assertIn(".s-checklist-actions", KIT_CSS)
        # The confirm handler lives in settings_modal.js and must gate the
        # destructive call behind confirmDialog naming the selection.
        self.assertIn("id=\"cleardata-confirm\"", TEMPLATE)
        self.assertIn("window.confirmDialog", SETTINGS_MODAL_JS)
        self.assertIn("window.clearSelectedData(opts)", SETTINGS_MODAL_JS)
        self.assertIn("annotateWorkspaceCacheOption", SETTINGS_MODAL_JS)
        self.assertIn("window.annotateWorkspaceCacheOption", read(JS("modules/ui_dialogs.js")))
        # Landing-page access: only workspace-free tabs ('data') stay enabled
        # without a workspace (has-workspace body class, toggled by
        # workspace_core.js); switchSettingsTab coerces other requests to 'data'.
        self.assertIn("_WORKSPACE_FREE_TABS = ['data']", SETTINGS_MODAL_JS)
        self.assertIn("has-workspace", SETTINGS_MODAL_JS)
        self.assertIn("_syncNavAvailability", SETTINGS_MODAL_JS)
        # Sidebar entry point: the gear stays visible on the landing view
        # (sidebar.css must not hide #btn-sidebar-settings there) and opens
        # the Data tab when no workspace is active.
        self.assertIn('id="btn-sidebar-settings"', TEMPLATE)
        self.assertNotIn("landingSettingsBtn", TEMPLATE)
        sidebar_css = read(CSS("sidebar.css"))
        self.assertNotIn("body.no-workspace #btn-sidebar-settings", sidebar_css)
        self.assertNotIn("#no-folder-overlay:not(.hidden)) #btn-sidebar-settings", sidebar_css)
        self.assertIn("has-workspace') ? 'workspace' : 'data'", UI_CHAT)
        self.assertIn(".settings-nav-tab--locked", read(CSS("settings-modal.css")))
        self.assertNotIn("openClearDataModal", SETTINGS_MODAL_JS)
        self.assertNotIn("closeClearDataModal", UI_CHAT)
        self.assertNotIn("cleardata-modal-overlay", UI_CHAT)

    def test_about_pane_has_build_stamp_placeholder(self):
        # The About pane shows git rev/date (filled by renderAboutBuildInfo);
        # the old hardcoded version must not survive anywhere in the template.
        about_start = TEMPLATE.index('id="settings-pane-about"')
        end = TEMPLATE.index('</main>', about_start)
        about_block = TEMPLATE[about_start:end]
        self.assertIn('id="about-build"', about_block)
        self.assertIn('id="about-version"', about_block)
        self.assertNotIn('v0.2.8', TEMPLATE)

    def test_models_detail_rows_use_kit_layout(self):
        # Legacy .mm-row rules (60px label, centered flex) must not squeeze
        # the API Key input once rows carry the kit s-field classes.
        self.assertIn("#mm-detail .mm-row.s-field--stacked", KIT_CSS)
        self.assertIn("#mm-detail .mm-row.s-field .s-field-label", KIT_CSS)


if __name__ == "__main__":
    unittest.main()
