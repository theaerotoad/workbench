"""Source-structure (text-pin) checks for the storage-status header widget.

These tests pin wording and structure in the template, CSS, and module; they
do not execute JavaScript and cannot prove popover behaviour or measurement
accuracy. The runtime evidence is the fake-state browser harness
(test_storage_status.html), run manually in a real browser.

Pins: the pill and popover exist in the template with the right ids, the
module is registered in the direct script-tag block after server_info.js,
the module exports via AST_EXPORTS, it reads runStorageBudget / getServerInfo
/ RemoteStore.caps rather than hand-rolling storage measurement, never writes
to localStorage, uses no sub-20s interval, and derives dot classes from
isStorageQuotaHot / WB_EVICT_USAGE_FRACTION with formatStorageBudget for the
storage line.
"""

import os
import re
import unittest

TEST_DIR = os.path.dirname(os.path.abspath(__file__))
WORKBENCH_DIR = os.path.dirname(TEST_DIR)
TEMPLATE = os.path.join(WORKBENCH_DIR, "unpacked", "index.template.html")
BASE_CSS = os.path.join(WORKBENCH_DIR, "unpacked", "styles", "base.css")
MODULE = os.path.join(WORKBENCH_DIR, "unpacked", "js", "modules", "storage_status.js")
WORKSPACE_CORE = os.path.join(WORKBENCH_DIR, "unpacked", "js", "modules", "workspace_core.js")


def _read(path):
    with open(path, "r", encoding="utf-8") as f:
        return f.read()


def _slice_between(source, start_marker, end_marker):
    start = source.index(start_marker)
    end = source.index(end_marker, start + len(start_marker))
    return source[start:end]


class TestStorageStatusTemplate(unittest.TestCase):
    def test_pill_and_popover_ids_exist(self):
        src = _read(TEMPLATE)
        for element_id in [
            "btn-storage-status",
            "storage-status-icon",
            "storage-status-text",
            "storage-status-popover-overlay",
            "storage-status-popover",
            "storage-status-lines",
            "storage-status-origin",
            "storage-status-scopes",
            "btn-storage-refresh",
            "btn-storage-clear",
        ]:
            self.assertIn(f'id="{element_id}"', src, element_id)

    def test_pill_inside_header_right_before_exit_button(self):
        src = _read(TEMPLATE)
        header_right = src.index('<div class="header-right">')
        pill = src.index('id="btn-storage-status"')
        exit_btn = src.index('id="btn-exit-workspace"')
        self.assertLess(header_right, pill)
        self.assertLess(pill, exit_btn)

    def test_script_tag_registered_after_server_info(self):
        src = _read(TEMPLATE)
        server_info = src.index('<script type="module" src="./js/modules/server_info.js"></script>')
        status = src.index('<script type="module" src="./js/modules/storage_status.js"></script>')
        self.assertLess(server_info, status)
        # Direct script-tag block: both tags are consecutive, with no
        # intermediate module tag between them.
        self.assertEqual(src[server_info:status].count("<script"), 1)


class TestStorageStatusCss(unittest.TestCase):
    def test_pill_dot_and_popover_rules(self):
        src = _read(BASE_CSS)
        for selector in [
            ".header-right",
            ".storage-status-pill",
            ".storage-status-ok",
            ".storage-status-warn",
            ".storage-status-hot",
            "#storage-status-popover-overlay",
            "#storage-status-popover",
            ".storage-status-action-btn",
        ]:
            self.assertIn(selector, src, selector)
        self.assertNotIn("storage-status-dot", src)

    def test_mobile_hides_text_span_only(self):
        src = _read(BASE_CSS)
        media = _slice_between(src, "@media (max-width: 600px)", "/* Status glow")
        self.assertIn(".storage-status-text { display: none; }", media)

    def test_pressure_colors_use_theme_tokens(self):
        src = _read(BASE_CSS)
        # Pressure tints icon + text via the pill-level class, not a dot.
        self.assertRegex(src, r"\.storage-status-pill\.storage-status-warn[^}]*\{[^}]*var\(--warning\)")
        self.assertRegex(src, r"\.storage-status-pill\.storage-status-hot[^}]*\{[^}]*var\(--danger\)")
        self.assertRegex(src, r"\.storage-status-pill\.storage-status-ok[^}]*\{[^}]*var\(--dim\)")


class TestStorageStatusModule(unittest.TestCase):
    def setUp(self):
        self.src = _read(MODULE)

    def test_exports_via_ast_exports(self):
        self.assertIn("// --- AST_EXPORTS_START ---", self.src)
        self.assertIn("// --- AST_EXPORTS_END ---", self.src)
        block = _slice_between(self.src, "// --- AST_EXPORTS_START ---", "// --- AST_EXPORTS_END ---")
        for export in [
            "window.refreshStorageStatus = refreshStorageStatus;",
            "window.toggleStorageStatusPopover = toggleStorageStatusPopover;",
            "window.hideStorageStatusPopover = hideStorageStatusPopover;",
            "window.computeStorageStatus = computeStorageStatus;",
        ]:
            self.assertIn(export, block, export)

    def test_reads_existing_signals_not_handrolled(self):
        self.assertIn("window.runStorageBudget", self.src)
        self.assertIn("window.getServerInfo", self.src)
        self.assertIn("window.RemoteStore", self.src)
        self.assertIn("RemoteStore.caps", self.src)
        self.assertIn("window.isStorageQuotaHot", self.src)
        self.assertIn("window.WB_EVICT_USAGE_FRACTION", self.src)
        self.assertIn("window.formatStorageBudget", self.src)
        self.assertIn("window.openSettingsModal('data'", self.src)
        self.assertNotIn("window.openClearDataModal", self.src)
        self.assertIn("window.rootHandle", self.src)
        # Icon reports server attachment, not backend: cloud vs computer.
        self.assertIn("storageAttachmentIcon", self.src)
        self.assertIn("'cloud' : 'computer'", self.src)
        self.assertNotIn("storage-status-dot", self.src)
        self.assertNotIn("storageDotClass", self.src)
        # No hand-rolled localStorage enumeration.
        self.assertNotIn("localStorage.key(", self.src)
        self.assertNotIn("Object.keys(localStorage)", self.src)

    def test_never_writes_localstorage(self):
        self.assertNotIn("localStorage.setItem", self.src)
        self.assertNotIn("localStorage.removeItem", self.src)

    def test_poll_interval_not_below_20000(self):
        self.assertIn("setInterval(() => refreshStorageStatus(), STORAGE_STATUS_POLL_MS)", self.src)
        match = re.search(r"const STORAGE_STATUS_POLL_MS = (\d+);", self.src)
        self.assertIsNotNone(match, "expected STORAGE_STATUS_POLL_MS constant")
        self.assertGreaterEqual(int(match.group(1)), 20000)
        # No literal sub-20s setInterval anywhere either.
        periods = [int(n) for n in re.findall(r"setInterval\([^)]*?(\d{4,})\s*\)", self.src)]
        for period in periods:
            self.assertGreaterEqual(period, 20000, period)

    def test_caps_null_is_unknown_not_off(self):
        self.assertIn("checking…", self.src)
        self.assertIn("'unknown'", self.src)

    def test_refresh_forces_and_open_guards(self):
        self.assertIn("{ force: true }", self.src)
        self.assertIn("_open && !(opts && opts.force)", self.src)


class TestStorageStatusWiring(unittest.TestCase):
    def test_update_workspace_title_refreshes(self):
        src = _read(WORKSPACE_CORE)
        fn = _slice_between(src, "function updateWorkspaceTitle() {", "const brandBtn")
        self.assertIn("window.refreshStorageStatus()", fn)
        # Hook sits immediately after the early-return guard, before body work.
        guard = fn.index("if (!row || !nm) return;")
        hook = fn.index("window.refreshStorageStatus()")
        self.assertLess(guard, hook)
        self.assertLess(hook, fn.index("const name ="))


if __name__ == "__main__":
    unittest.main()
