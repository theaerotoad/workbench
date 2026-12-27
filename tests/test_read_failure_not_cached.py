"""Source/wiring checks: a failed file read must not be cached as empty content.

Pins the fix for "lost files" in no-backend mode: readFileContent's fail-silent ""
contract must not poison registry.files, Monaco models, or state.fileBase, and
tool reads must surface failures instead of { content: "" }.
"""

import os
import re
import unittest

TEST_DIR = os.path.dirname(os.path.abspath(__file__))
WORKBENCH_DIR = os.path.dirname(TEST_DIR)
JS_DIR = os.path.join(WORKBENCH_DIR, "unpacked", "js")
MODULES_DIR = os.path.join(JS_DIR, "modules")

FS = os.path.join(JS_DIR, "fs.js")
UI_LAYOUT = os.path.join(MODULES_DIR, "ui_layout.js")
WORKSPACE_CORE = os.path.join(MODULES_DIR, "workspace_core.js")
FS_CORE = os.path.join(JS_DIR, "fs_core.js")
MONACO = os.path.join(JS_DIR, "monaco.js")


def _read(path):
    with open(path, "r", encoding="utf-8") as f:
        return f.read()


def _slice_between(source, start_marker, end_marker):
    start = source.index(start_marker)
    end = source.index(end_marker, start + len(start_marker))
    return source[start:end]


class TestReadFileContentContract(unittest.TestCase):
    def test_failed_reads_are_not_cached_and_epoch_guards_cache_write(self):
        src = _read(FS)
        fn = _slice_between(src, "async function readFileContent(", "\nasync function readFileContentForTool(")
        # Missing handle must throw internally so throwOnError callers reject,
        # rather than silently returning "".
        self.assertIn("throw new Error(`File not found: ${filepath}`);", fn)
        # Cache write guarded by mutation epoch captured at read start.
        self.assertIn("const epochAtStart", fn)
        self.assertIn("epochNow === epochAtStart", fn)
        # Shared in-flight promise must stay non-rejecting while raw rejects.
        self.assertIn("const sharedP = p.catch(() => \"\");", fn)
        self.assertIn("return throwOnError ? existing.raw : existing.p;", fn)
        # Force reads must join an in-flight read (concurrent getFile() on the
        # same FSA handle is aborted by Chrome). Dedupe keys on the per-file
        # epoch, not the global wsMutationEpoch, and ALL reads (fromDisk too)
        # register in _inFlightReads.
        self.assertIn("if (existing && existing.root === root && existing.fileEpoch === _fileEpoch(filepath))", fn)
        # AbortError retry lives in getFileByPath (fs_core.js), not here:
        # readFileContent fetches its File through the shared helper.
        self.assertIn("const file = await getFileByPath(filepath, { root });", fn)
        self.assertNotIn("e.name === 'AbortError' && attempt < 3", fn)
        self.assertIn("fileEpoch: _fileEpoch(filepath)", fn)
        self.assertNotIn("if (!fromDisk) {\n        // Shared promise", fn)
        self.assertIn("const _fileEpochs = new Map();", src)
        self.assertIn("function _bumpFileEpoch(path)", src)

    def test_tool_read_surfaces_failures(self):
        src = _read(FS)
        fn = _slice_between(src, "async function readFileContentForTool(", "\n// Disk-only write")
        self.assertIn("readFileContent(filepath, { throwOnError: true })", fn)
        self.assertIn("{ error:", fn)
        self.assertNotIn("return { content: await readFileContent(filepath) };", fn)


class TestSyncRefreshDoesNotWipeEditor(unittest.TestCase):
    def test_active_tab_refresh_requires_successful_read(self):
        src = _read(WORKSPACE_CORE)
        block = _slice_between(
            src,
            "// Avoid redundant re-reading on WebDAV",
            "\n    } catch(e) {\n    }\n}",
        )
        self.assertIn("readFileContent(fp, { force: true, throwOnError: true })", block)
        self.assertIn("try {", block)
        # A failed refresh must back off instead of re-attempting on every poll.
        self.assertIn("window._readRefreshFailures", block)
        self.assertIn("refreshBackedOff", block)
        # The model/cache writes must only happen after a successful read.
        self.assertLess(block.index("} catch (e) {"), block.index("setModelFromDisk(fp, model, freshContent)"))
        self.assertLess(block.index("} catch (e) {"), block.index("registry.files[fp] = freshContent"))


class TestSwitchTabGuards(unittest.TestCase):
    def test_switchtab_checks_active_tab_after_read_and_uses_throw_on_error(self):
        src = _read(UI_LAYOUT)
        tail = src[src.index("        let content;\n        try {"):]
        self.assertIn("readFileContent(tabId, { throwOnError: true })", tail)
        self.assertIn("if (state.activeTab !== tabId || !state.openTabs.includes(tabId)) return;", tail)

    def test_open_file_tab_rolls_back_on_failure(self):
        src = _read(UI_LAYOUT)
        fn = _slice_between(src, "async function openFileTab(", "// --- AST_EXPORTS_START ---\nwindow.openFileTab")
        self.assertIn("try {", fn)
        self.assertIn("catch (e)", fn)
        self.assertIn("state.openTabs = state.openTabs.filter", fn)

    def test_models_detached_before_dispose(self):
        src = _read(UI_LAYOUT)
        # closeTabNoConfirm must detach then dispose, never dispose an attached model.
        fn = _slice_between(src, "function closeTabNoConfirm(", "// --- AST_EXPORTS_START ---\nwindow.closeTabNoConfirm")
        self.assertIn("monacoEditor.setModel(null)", fn)
        self.assertLess(fn.index("monacoEditor.setModel(null)"), fn.index("model.dispose()"))
        # getOrCreateModel guards uninitialized Monaco and stale disposed models.
        fn = _slice_between(src, "function getOrCreateModel(", "window.getOrCreateModel = getOrCreateModel;")
        self.assertIn("Monaco editor is not initialized", fn)
        self.assertIn("model.isDisposed()", fn)
        self.assertIn("const existingByUri = MONACO.editor.getModel(uri);", fn)

    def test_set_model_from_disk_requires_confirmation(self):
        src = _read(UI_LAYOUT)
        fn = _slice_between(src, "function setModelFromDisk(", "\nasync function confirmNoExternalChange")
        self.assertIn("opts.unconfirmed", fn)


class TestBinaryHintNotTrusted(unittest.TestCase):
    def test_switchtab_sniffs_instead_of_trusting_scan_hint(self):
        src = _read(UI_LAYOUT)
        self.assertIn("meta.isBinary === false && meta._isBinaryConfirmed", src)
        # Post-read content re-check: binary decoded as text must not reach the editor.
        self.assertIn("window.isBinaryContent(content)", src)
        self.assertIn("getPrimaryFileTypeViewer(tabId, { mode: 'binary' })", src)

    def test_resolve_is_binary_marks_confirmation(self):
        src = _read(FS_CORE)
        fn = _slice_between(src, "export async function resolveIsBinary(", "export function encodeForDisk")
        self.assertIn("meta._isBinaryConfirmed = true", fn)
        self.assertIn("meta._isBinaryConfirmed = false", fn)


class TestSniffAndMonacoInit(unittest.TestCase):
    def test_sniff_fetches_via_shared_helper(self):
        src = _read(FS_CORE)
        fn = _slice_between(src, "export async function sniffWorkspaceFile(", "export function isBinaryByExtension")
        # Sniff fetches through getFileByPath (shared dedupe + AbortError
        # retry owned by the helper), not its own getFile() retry loop.
        self.assertIn("file = await getFileByPath(fp, { root });", fn)
        self.assertNotIn("e.name === 'AbortError' && attempt < 3", fn)
        # rawRename must bump the per-file epoch for both paths.
        fn = _slice_between(src, "export async function rawRename(", "export async function writeAgentFileToDisk")
        self.assertIn("_bumpFileEpoch(oldPath)", fn)
        self.assertIn("_bumpFileEpoch(newPath)", fn)

    def test_monaco_init_keeps_window_in_sync_and_has_error_callback(self):
        src = _read(MONACO)
        fn = _slice_between(src, "function initMonaco(", "\nfunction _ensureGutterDiffEditor")
        self.assertIn("window.MONACO = MONACO;", fn)
        self.assertIn("editor API is incomplete", fn)
        self.assertIn("}, (err) => {", fn)


if __name__ == "__main__":
    unittest.main()
