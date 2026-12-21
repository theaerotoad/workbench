"""Phase 0 policy-matrix tests for subagent run logs (Subagent Trace Persistence plan v2).

The design invariant: `.agent/subagent/**` is readable by EXACT path only. `isSubagentLogPath`
is exempted at direct-read guards and nowhere else — in particular it must NOT be folded into
`isVirtualAgentFile` / `isToolOrAgentPath`, because those predicates also drive listFiles /
statFile / fileExists and the workspace_changes snapshot filter, and folding it in would
un-hide the logs in discovery. Writes stay blocked by the plain `isAgentPath` prefix test
(plus explicit refusals in fs_core's write/rename/del/mkdir).
"""

import os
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


CONSTANTS = read(JS("constants.js"))
FS_UTILS = read(JS("modules/fs_utils.js"))
FS = read(JS("fs.js"))
FS_CORE = read(JS("fs_core.js"))
PDF_HOST = read(JS("modules/pdf_host.js"))
VIEWER_HOST = read(JS("modules/viewer_host.js"))
EXPLORER = read(JS("modules/workspace_explorer.js"))
CHANGES = read(JS("modules/workspace_changes.js"))
WORKSPACE_CORE = read(JS("modules/workspace_core.js"))
PERSIST = read(JS("modules/subagents_persist.js"))
SUBAGENT_TOOL = read(os.path.join(_ROOT, "unpacked/tools/subagent.js"))


class TestPredicate(unittest.TestCase):
    def test_predicate_exists_and_is_exported(self):
        self.assertIn("function isSubagentLogPath(path)", FS_UTILS)
        self.assertIn("window.isSubagentLogPath = isSubagentLogPath;", FS_UTILS)
        block = slice_between(FS_UTILS, "// --- isSubagentLogPath.js ---", "window.isSubagentLogPath = isSubagentLogPath;",
                              "isSubagentLogPath")
        self.assertIn("startsWith(dir + '/')", block, "prefix test on the log dir only")

    def test_constants_defined_and_exported(self):
        self.assertIn("const SUBAGENT_LOG_DIR = '.agent/subagent';", CONSTANTS)
        self.assertIn("const SUBAGENT_LOG_RUNS_DIR = '.agent/subagent/runs';", CONSTANTS)
        self.assertIn("window.SUBAGENT_LOG_DIR = SUBAGENT_LOG_DIR;", CONSTANTS)
        self.assertIn("window.SUBAGENT_LOG_RUNS_DIR = SUBAGENT_LOG_RUNS_DIR;", CONSTANTS)
        self.assertIn("SUBAGENT_LOG_DIR, SUBAGENT_LOG_RUNS_DIR", CONSTANTS)

    def test_not_folded_into_virtual_or_tool_or_agent_predicates(self):
        for marker, end in (("function isVirtualAgentFile(path)", "window.isVirtualAgentFile"),
                            ("function isToolOrAgentPath(path)", "window.isToolOrAgentPath")):
            block = slice_between(FS_UTILS, marker, end, marker)
            self.assertNotIn("isSubagentLogPath", block,
                             f"{marker} must not consult isSubagentLogPath — it would un-hide logs in listings/snapshots")

    def test_should_hide_from_tools_exempts_logs(self):
        block = slice_between(FS_UTILS, "function shouldHideFromTools(path)", "window.shouldHideFromTools", "shouldHideFromTools")
        self.assertIn("isSubagentLogPath(path)) return false", block)


class TestDirectReadExemptions(unittest.TestCase):
    def test_read_file_content_for_tool_exempts(self):
        block = slice_between(FS, "async function readFileContentForTool(filepath)",
                              "if (!isVirtualAgentFile(filepath)) {", "readFileContentForTool")
        self.assertIn("!isSubagentLogPath(filepath)", block)
        # The hide guard fires FIRST, so exempting only the isAgentPath check is insufficient.
        hide_fn = slice_between(FS_UTILS, "function shouldHideFromTools", "window.shouldHideFromTools", "hide")
        self.assertIn("isSubagentLogPath(path)) return false", hide_fn)

    def test_constants_image_and_bytes_guards_exempt(self):
        for marker, name in (("readImage: async", "readImage"), ("contactSheet: async", "contactSheet"),
                             ("readFileBytes: async", "readFileBytes")):
            block = slice_between(CONSTANTS, marker, "\n    },", name)
            self.assertIn("!window.isSubagentLogPath?.(fp)", block, f"{name} must exempt log paths")
            self.assertIn("isAgentPath", block, f"{name} must still guard .agent generally")

    def test_pdf_and_viewer_hosts_exempt(self):
        pdf = slice_between(PDF_HOST, "function checkPdfPathAccess(fp)", "const meta = window.registry?.meta?.[fp];", "pdf access")
        self.assertIn("!window.isSubagentLogPath?.(fp)", pdf)
        viewer = slice_between(VIEWER_HOST, "function checkPathGuard(fp)", "return null;\n    }", "viewer guard")
        self.assertIn("!window.isSubagentLogPath?.(fp)", viewer)


class TestDiscoveryStaysBlind(unittest.TestCase):
    def test_list_files_stat_file_exists_do_not_exempt(self):
        # listFiles/statFile filter via shouldHideFromTools (which now exempts logs), so the
        # isAgentPath clause must still be present and must NOT mention the log predicate.
        list_fn = slice_between(CONSTANTS, "listFiles: async", "fileExists: async", "listFiles")
        self.assertIn("window.isAgentPath(f) && !window.isToolFilePath(f) && !window.isVirtualAgentFile(f)", list_fn)
        self.assertNotIn("isSubagentLogPath", list_fn)
        stat_fn = slice_between(CONSTANTS, "statFile: async", "getSessionChanges: async", "statFile")
        self.assertIn("window.isAgentPath(fp) && !window.isToolFilePath(fp) && !window.isVirtualAgentFile(fp)", stat_fn)
        self.assertNotIn("isSubagentLogPath", stat_fn)

    def test_sidebar_search_excludes_logs_explicitly(self):
        self.assertIn("!shouldHideFromTools(p) && !(typeof isSubagentLogPath === 'function' && isSubagentLogPath(p))", EXPLORER)

    def test_snapshot_filter_unchanged(self):
        # Logs stay out of Changes snapshots via isAgentPath alone — no exemption, no mention.
        block = slice_between(CHANGES, "function _listSnapshotPaths()", "async function takeWorkspaceSnapshot", "snapshot paths")
        self.assertNotIn("isSubagentLogPath", block)
        self.assertIn("if (isAgent && isAgent(f) &&", block)

    def test_fast_tree_does_not_inline_logs(self):
        self.assertIn("entry.path.startsWith('.agent/subagent/')", WORKSPACE_CORE,
                      "the WebDAV fast-tree scan must exclude .agent/subagent/ from registry inlining")


class TestExplorerFainting(unittest.TestCase):
    def test_subagent_log_subtree_renders_faint(self):
        # Plan §2.1: log files render faint like other .agent files. The predicate is
        # display-only — it must NOT feed discovery or write guards.
        block = slice_between(EXPLORER, "function renderTreeNodeChildren", "// --- AST_EXPORTS_START ---\nwindow.renderTreeNodeChildren", "renderTreeNodeChildren")
        self.assertIn("isSubagentLogPath", block)
        self.assertIn("SUBAGENT_LOG_DIR", block)
        self.assertIn("|| isSubagentLog", block)
        # The bare .agent/subagent directory itself must faint too (not just its files).
        self.assertIn("node.path === subagentLogDir", block)


class TestWritesStayBlocked(unittest.TestCase):
    def test_write_disk_block_unchanged(self):
        block = slice_between(FS_CORE, "export async function writeDisk", "    if (window.isToolFilePath(filePath)) {", "writeDisk")
        self.assertIn("window.isAgentPath(filePath) && !window.isVirtualAgentFile(filePath) && !filePath.startsWith('.agent/background.')", block)
        self.assertNotIn("isSubagentLogPath", block, "writeDisk needs no exemption — rawWrite is the bypass")

    def test_fs_write_edit_rename_del_mkdir_refuse_logs(self):
        for marker, name in (("async function write(path, content", "fs.write"),
                             ("async function rename(from, to", "fs.rename"),
                             ("async function del(path", "fs.del"),
                             ("async function mkdir(path", "fs.mkdir")):
            block = slice_between(FS_CORE, marker, "\n    async function", name) if name != "fs.mkdir" else FS_CORE[FS_CORE.index(marker):]
            self.assertIn("isSubagentLogPath", block, f"{name} must explicitly refuse log paths")
        # edit delegates to write.
        edit = slice_between(FS_CORE, "async function edit(path", "async function rename", "fs.edit")
        self.assertIn("await write(path, content", edit)

    def test_writer_uses_raw_write_and_track_false_only(self):
        self.assertIn("window.rawWrite(path, content)", PERSIST)
        self.assertIn("ensureParentDirs(path, { track: false })", PERSIST)
        # Only executable calls count — the module header/comments discuss the
        # rejected alternatives by name.
        writer = PERSIST[PERSIST.index("async function _writeLogFile"):]
        self.assertNotIn("await writeDisk(", writer)
        self.assertNotIn("window.writeDisk(", writer)
        self.assertNotIn("fs.write(", writer)
        self.assertNotIn("window.fs.write", writer)
        self.assertIn("delete window.registry.files[path]", PERSIST, "registry cache must be dropped after write")

    def test_tool_description_mentions_persistence(self):
        self.assertIn(".agent/subagent/runs/", SUBAGENT_TOOL)
        self.assertIn("file path", SUBAGENT_TOOL)


if __name__ == "__main__":
    unittest.main(verbosity=2)
