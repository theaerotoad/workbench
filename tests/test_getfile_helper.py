"""Source-structure (text-pin) checks for the shared getFileByPath() helper.

These tests pin *wording and structure* in the JS source; they do not execute
JavaScript and cannot prove promise sharing or Chrome abort behaviour. The
runtime evidence is the fake-handle browser harness
(test_getfile_helper.html), run manually in a real browser.

Pins: the helper exists, is exported to window via the hardcoded
Object.entries block in fs_core.js, registers its in-flight entry
synchronously (handle resolution lives inside the promise), retries only
AbortError 3x with 60/120/180ms backoff, cleans up identity-guarded, and
every migrated site routes through it instead of calling .getFile()
directly. The only remaining direct .getFile() calls are fs.js:93
(readFileContent), fs_core.js sniffWorkspaceFile, and the helper itself.
"""

import os
import re
import unittest

TEST_DIR = os.path.dirname(os.path.abspath(__file__))
WORKBENCH_DIR = os.path.dirname(TEST_DIR)
JS_DIR = os.path.join(WORKBENCH_DIR, "unpacked", "js")
MODULES_DIR = os.path.join(JS_DIR, "modules")

FS = os.path.join(JS_DIR, "fs.js")
FS_CORE = os.path.join(JS_DIR, "fs_core.js")
CONSTANTS = os.path.join(JS_DIR, "constants.js")

# Files that must contain no direct .getFile() call at all after migration.
NO_DIRECT_GETFILE = [
    os.path.join(MODULES_DIR, "workspace_changes.js"),
    os.path.join(MODULES_DIR, "checkpoints_core.js"),
    os.path.join(MODULES_DIR, "viewer_host.js"),
    os.path.join(MODULES_DIR, "media_viewer.js"),
    os.path.join(MODULES_DIR, "ui_layout.js"),
    os.path.join(MODULES_DIR, "pdf_host.js"),
    os.path.join(MODULES_DIR, "viewers_registry.js"),
    os.path.join(MODULES_DIR, "workspace_core.js"),
    os.path.join(MODULES_DIR, "fs_utils.js"),
    os.path.join(MODULES_DIR, "workspace_transfer.js"),
]

# Function slices in fs_core.js / constants.js that must call the helper
# and must not call .getFile() directly.
HELPER_CALLS = [
    (FS_CORE, "export async function vfsReadBlob(", "export function vfsRoot"),
    (FS_CORE, "export async function rawRename(", "export async function writeAgentFileToDisk"),
    (FS_CORE, "export async function readImageBlobUrl(", "export async function readImageDataUrl"),
    (FS_CORE, "export async function readImageDataUrl(", "export function sniffBytes"),
    (FS_CORE, "export async function captureBinaryBackupForFile(", "export async function checkDirectoryOnDisk"),
    (CONSTANTS, "async function _walkGitDirHandle(", "const TOOL_API_METHODS"),
    (CONSTANTS, "readFileBytes: async (toolName, [fp]) => {", "renameFile: async (toolName"),
    (CONSTANTS, "statFile: async (toolName, [fp]) => {", "getSessionChanges: async (toolName"),
    (CONSTANTS, "if (op === 'readBytes') {", "if (op === 'writeBatch') {"),
]


def _read(path):
    with open(path, "r", encoding="utf-8") as f:
        return f.read()


def _slice_between(source, start_marker, end_marker):
    start = source.index(start_marker)
    end = source.index(end_marker, start + len(start_marker))
    return source[start:end]


def _executable_getfile_count(source):
    # Exclude comment lines; the remaining .getFile( occurrences are calls.
    return sum(1 for line in source.splitlines()
               if ".getFile(" in line and not line.lstrip().startswith("//"))


class TestGetFileByPathHelper(unittest.TestCase):
    def test_helper_defined_and_exported_to_window(self):
        src = _read(FS_CORE)
        self.assertIn("export async function getFileByPath(", src)
        self.assertIn("const _getFileInflight = new Map();", src)
        self.assertIn("function _normalizeGetFileKey(", src)
        # The window block is a hardcoded Object.entries enumeration; a bare
        # export is not enough for classic-script module callers.
        tail = src[src.index("// Attach all to window for legacy scripts"):]
        self.assertIn("getFileByPath", tail)

    def test_registration_is_synchronous(self):
        src = _read(FS_CORE)
        fn = _slice_between(src, "export async function getFileByPath(", "export async function fileExistsOnDisk")
        # The shared promise is created first, then registered with no await
        # between the join check and the set (handle resolution lives inside
        # the promise, as in readFileContent at fs.js:81-93,157).
        self.assertLess(fn.index("const p = (async () => {"), fn.index("_getFileInflight.set(key"))
        self.assertLess(fn.index("const existing = _getFileInflight.get(key);"), fn.index("const p = (async () => {"))
        self.assertIn("await getHandleByPath(filepath, false, root);", fn)
        self.assertLess(fn.index("const p = (async () => {"), fn.index("await getHandleByPath(filepath, false, root);"))
        # Identity-guarded cleanup: only delete if this promise is current.
        self.assertIn("if (cur && cur.p === p) _getFileInflight.delete(key);", fn)
        # Root and epoch are captured before any await.
        self.assertIn("const root = opts.root !== undefined ? opts.root : window.rootHandle;", fn)
        self.assertIn("typeof window._fileEpoch !== 'function'", fn)

    def test_retry_only_abort_error_three_times(self):
        src = _read(FS_CORE)
        fn = _slice_between(src, "export async function getFileByPath(", "export async function fileExistsOnDisk")
        self.assertIn("e.name === 'AbortError' && attempt < 3", fn)
        self.assertIn("setTimeout(r, 60 * (attempt + 1))", fn)
        # Non-Abort errors propagate; only allowNullHandle swallows to null.
        self.assertIn("if (opts.allowNullHandle) return null;", fn)

    def test_retry_re_resolves_handle(self):
        src = _read(FS_CORE)
        fn = _slice_between(src, "export async function getFileByPath(", "export async function fileExistsOnDisk")
        # The handle is resolved on every retry attempt, not captured once
        # at entry (a swapped/invalidated meta.handle must not be re-hit).
        self.assertIn("(attempt === 0) ? preferredHandle", fn)
        self.assertIn("await getHandleByPath(filepath, false, root);", fn)
        self.assertIn("registry.meta[filepath]?.handle || null", fn)

    def test_no_resolved_file_retained(self):
        src = _read(FS_CORE)
        fn = _slice_between(src, "export async function getFileByPath(", "export async function fileExistsOnDisk")
        # The only stored state is { root, p, fileEpoch }; no File caching.
        self.assertIn("_getFileInflight.set(key, { root, p, fileEpoch })", fn)
        self.assertNotIn("_getFileCache", fn)

    def test_probe_kept_meta_handle_only(self):
        # The change-snapshot probe's stat IS the staleness signal; it must
        # not be dropped or routed through a getHandleByPath fallback.
        src = _read(CONSTANTS)
        fn = _slice_between(src, "getSessionChanges: async (toolName", "    isBinary: async (toolName")
        self.assertIn("window.getFileByPath(fp, { metaHandleOnly: true })", fn)
        self.assertIn("meta._syncedMtime", fn)
        self.assertIn("meta._syncedSize", fn)


class TestMigrationCensus(unittest.TestCase):
    def test_no_direct_getfile_in_migrated_files(self):
        for path in NO_DIRECT_GETFILE:
            self.assertEqual(0, _executable_getfile_count(_read(path)),
                             f"{path} still calls .getFile() directly")

    def test_fs_core_and_constants_slices_use_helper(self):
        for path, start, end in HELPER_CALLS:
            fn = _slice_between(_read(path), start, end)
            self.assertIn("getFileByPath(", fn, f"{path}: {start} does not use the helper")
            self.assertEqual(0, _executable_getfile_count(fn),
                             f"{path}: {start} still calls .getFile() directly")

    def test_allowlisted_direct_calls_only(self):
        # The helper itself is the only direct .getFile() call left in
        # fs_core.js; readFileContent and sniffWorkspaceFile now fetch their
        # File through it.
        src = _read(FS_CORE)
        self.assertEqual(1, _executable_getfile_count(src))
        helper = _slice_between(src, "export async function getFileByPath(", "export async function fileExistsOnDisk")
        self.assertEqual(1, _executable_getfile_count(helper))
        sniff = _slice_between(src, "export async function sniffWorkspaceFile(", "export function isBinaryByExtension")
        self.assertEqual(0, _executable_getfile_count(sniff))
        self.assertIn("getFileByPath(fp, { root })", sniff)
        # fs.js: no direct calls remain (readFileContent uses the helper).
        fs_src = _read(FS)
        self.assertEqual(0, _executable_getfile_count(fs_src))
        rfc = _slice_between(fs_src, "async function readFileContent(", "\nasync function readFileContentForTool(")
        self.assertIn("const file = await getFileByPath(filepath, { root });", rfc)
        self.assertNotIn("e.name === 'AbortError' && attempt < 3", rfc)
        # constants.js: no direct calls remain (all five migrated).
        self.assertEqual(0, _executable_getfile_count(_read(CONSTANTS)))

    def test_rawrename_nojoin_and_normalized_epoch_bumps(self):
        src = _read(FS_CORE)
        fn = _slice_between(src, "export async function rawRename(", "export async function writeAgentFileToDisk")
        self.assertIn("getFileByPath(normOldPath, { noJoin: true })", fn)
        # Epoch bumps must cover the normalized paths, not only the raw args.
        self.assertIn("window._bumpFileEpoch(resolved.oldPath)", fn)
        self.assertIn("window._bumpFileEpoch(resolved.newPath)", fn)

    def test_workspace_changes_passes_captured_root(self):
        src = _read(os.path.join(MODULES_DIR, "workspace_changes.js"))
        self.assertIn("window.getFileByPath(fp, { root })", src)
        self.assertIn("if (_getRootHandle() !== root) break;", src)


class TestHarnessCoverage(unittest.TestCase):
    def test_fs_js_uses_helper_for_file_fetch(self):
        src = _read(FS)
        fn = _slice_between(src, "async function readFileContent(", "\nasync function readFileContentForTool(")
        self.assertIn("getFileByPath(filepath, { root })", fn)
        # No nested retry loop: AbortError retry is owned by the helper.
        self.assertNotIn("e.name === 'AbortError' && attempt < 3", fn)

    def test_html_harness_covers_required_cases(self):
        html = _read(os.path.join(TEST_DIR, "test_getfile_helper.html"))
        for needle in ("../unpacked/js/fs_core.js", "window.getFileByPath",
                       "AbortError", "NotFoundError", "noJoin", "allowNullHandle"):
            self.assertIn(needle, html)


if __name__ == "__main__":
    unittest.main()
