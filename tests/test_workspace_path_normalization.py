"""Contract + behavioural tests for workspace-root path tolerance.

The bug class: bash_run and py_run expose the workspace root as /workspace/..., while every file
tool (and the registry behind it) is keyed workspace-RELATIVE with no leading slash. Handing a
copied bash path to read/edit/write/grep/find/map silently produced the wrong thing — reads 404'd,
searches returned zero matches with no error, and write created a phantom nested `workspace/...`
file. In plan mode, write('/workspace/.agent_plan.md') hard-errored because write.js compared the
raw argument against api.planFile.

Two kinds of assertions live here on purpose:

  * TEXTUAL CONTRACTS — the wiring must exist in the right function (sliced, so an assertion
    cannot pass by matching an adjacent block).
  * BEHAVIOURAL MIRRORS — the JS normalizers are re-implemented below and exercised on a table.
    Presence-only assertions are what let a real defect through once already: the root strip was
    once inserted AFTER `.replace(/^\\/+/,'')`, which deletes the leading slash the new regex
    needs, so the branch could never match while every "does this text exist" test stayed green.
    If you change a normalizer, change its mirror here and the table with it.

Run: python -m pytest tests/test_workspace_path_normalization.py -v
"""

import os
import re
import unittest

_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
JS = lambda *p: os.path.join(_ROOT, "unpacked", "js", *p)
TOOLS = lambda *p: os.path.join(_ROOT, "unpacked", "tools", *p)
JSUTILS = lambda *p: os.path.join(_ROOT, "jsutils", *p)

# The file tools that take a workspace path argument.
PATH_TOOLS = [
    "read", "edit", "write", "delete", "rename", "view_pdf",
    "preview_image", "contact_sheet", "grep", "find", "changes", "map",
]


def read(path):
    # Literal-ish joins keep lazy-load sandboxes able to prefetch the file.
    with open(path, "r", encoding="utf-8") as f:
        return f.read()


FS_UTILS = read(JS("modules/fs_utils.js"))
CONSTANTS = read(JS("constants.js"))
WORKER = read(JS("worker.js"))
UI_CHAT = read(JS("ui_chat.js"))
TOOL_BOXES = read(JS("modules/chat_tool_boxes.js"))
SUBAGENTS = read(JS("modules/subagents_core.js"))
PROMPT_MODES = read(JS("modules/prompt_modes.js"))
TOOLS_REGISTRY = read(JS("modules/tools_registry.js"))
BASH_RUN = read(JSUTILS("bash_run.js"))
PY_RUN = read(JSUTILS("py_run.js"))
TOOL_SRC = {t: read(TOOLS(t + ".js")) for t in PATH_TOOLS}


def slice_between(src, start_marker, end_marker, name, include_end=False):
    start = src.index(start_marker)
    end = src.index(end_marker, start)
    if include_end:
        end += len(end_marker)
    body = src[start:end]
    assert body, f"empty slice for {name}"
    return body


# ---------------------------------------------------------------------------
# Behavioural mirrors of the JS normalizers.
# ---------------------------------------------------------------------------

_ROOT_RE = re.compile(r"^/workspace(?:/([\s\S]*))?$")


def js_normalize_tool_path(raw):
    """Mirror of normalizeToolPath() in js/modules/fs_utils.js. Returns (path, stripped, bareRoot)."""
    if not isinstance(raw, str):
        return raw, False, False
    s = raw.strip().replace("\\", "/")
    s = re.sub(r"/{2,}", "/", s)
    s = re.sub(r"^(?:\./)+", "", s)
    s = re.sub(r"^(?:/\.)+(?=/)", "", s)
    if not s.startswith("/"):
        return s, False, False
    m = _ROOT_RE.match(s)
    if m:
        rest = re.sub(r"/\.$", "", m.group(1) or "")
        if rest in ("", "."):
            return "", False, True
        return rest, (rest != raw), False
    if s == "/":
        return "", False, True
    return s, False, False


def js_strip_root_prefix(p):
    """Mirror of the tools' private stripRootPrefix() (same rule, plus its correction ledger)."""
    if not isinstance(p, str):
        return p
    s = p.strip().replace("\\", "/")
    s = re.sub(r"/{2,}", "/", s)
    s = re.sub(r"^(?:\./)+", "", s)
    s = re.sub(r"^(?:/\.)+(?=/)", "", s)
    if not s.startswith("/"):
        return s
    m = _ROOT_RE.match(s)
    if m:
        rest = re.sub(r"/\.$", "", m.group(1) or "")
        if rest in ("", "."):
            return ""
        return rest
    return "" if s == "/" else s


def js_normalize_path_prefix(raw):
    """Mirror of grep.js/find.js normalizePathPrefix (and changes.normalizePathFilter)."""
    if not raw or not isinstance(raw, str):
        return ""
    rooted = js_strip_root_prefix(raw)
    if rooted == "":
        return ""
    return re.sub(r"^/+|/+$", "", rooted)


# Regex-literal aware JS lexer, used for whole files and for the extracted worker program.
# A naive stripper misreads /[&<>"']/g as opening a string and then swallows the rest of the
# file; a stripper without template-literal support misreads a stray backtick as balanced.
_KW_BEFORE_REGEX = {'return', 'typeof', 'case', 'in', 'of', 'new', 'delete', 'void', 'do',
                    'else', 'yield', 'await'}


def _js_balance(src):
    """Return structural problems found in JS source ([] when it lexes and brackets balance).

    Handles line/block comments, both quote styles, regex literals (previous-token rule) and
    template literals nested inside one another's ${...}. Not a parser: it cannot see a missing
    ';' or a malformed expression. It catches what edits around here actually break — truncated
    strings/templates and unbalanced brackets — which is enough to catch the defect pinned in
    TestWorkerSourceLiteral. Validated by TestLexersAreSane.

    Frame model: the file is one 'code' frame. A backtick pushes a 'tpl' frame; ${ inside a
    template pushes a nested 'code' frame whose brace depth is tracked separately, so the '}' that
    ends the interpolation is never confused with the '}' of an object literal inside it.
    """
    problems = []
    pairs = {')': '(', ']': '[', '}': '{'}
    frames = [{'kind': 'code', 'expr': False, 'line': 1, 'br': []}]
    i, n, line, prev = 0, len(src), 1, ''
    while i < n:
        c = src[i]
        if c == '\n':
            line += 1; i += 1; continue
        if c in ' \t\r':
            i += 1; continue
        f = frames[-1]

        if f['kind'] == 'tpl':
            if c == '\\':
                if src[i + 1:i + 2] == '\n': line += 1
                i += 2; continue
            if c == '`':
                frames.pop(); prev = 'T'; i += 1; continue
            if c == '$' and src[i + 1:i + 2] == '{':
                frames.append({'kind': 'code', 'expr': True, 'line': line, 'br': []})
                i += 2; continue
            i += 1; continue

        # --- code frame (file body or a ${...} expression) ---
        if c == '/' and src[i + 1:i + 2] == '/':
            j = src.find('\n', i); i = n if j < 0 else j; continue
        if c == '/' and src[i + 1:i + 2] == '*':
            j = src.find('*/', i + 2)
            if j < 0:
                problems.append(f"unterminated block comment at line {line}"); i = n; continue
            line += src.count('\n', i, j); i = j + 2; continue
        if c in '"\'':
            q, start = c, line; i += 1; closed = False
            while i < n:
                if src[i] == '\\':
                    if src[i + 1:i + 2] == '\n': line += 1
                    i += 2; continue
                if src[i] == q:
                    i += 1; closed = True; break
                if src[i] == '\n':
                    problems.append(f"raw newline inside string opened at line {start}"); break
                i += 1
            if not closed:
                problems.append(f"unterminated string at line {start}")
            prev = 'S'; continue
        if c == '`':
            frames.append({'kind': 'tpl', 'expr': False, 'line': line, 'br': []})
            prev = 'T'; i += 1; continue
        if c == '/':
            # A '/' starts a regex only where a value cannot have just ended.
            if prev == '' or prev in '(,=:[!&|?{};+-*%<>~^' or prev in ('S', 'R', 'KW'):
                start = line; i += 1; incls = False; closed = False
                while i < n:
                    ch = src[i]
                    if ch == '\\':
                        if i + 1 < n and src[i + 1] == '\n': line += 1
                        i += 2; continue
                    if ch == '[': incls = True
                    elif ch == ']': incls = False
                    elif ch == '/' and not incls:
                        i += 1
                        while i < n and src[i].isalpha(): i += 1
                        closed = True; break
                    elif ch == '\n': break
                    i += 1
                if not closed:
                    problems.append(f"unterminated regex literal at line {start}")
                prev = 'R'; continue
            prev = '/'; i += 1; continue
        if c.isalpha() or c in '_$':
            j = i
            while j < n and (src[j].isalnum() or src[j] in '_$'): j += 1
            word = src[i:j]
            prev = 'KW' if word in _KW_BEFORE_REGEX else 'ID'
            i = j; continue

        if c in '([{':
            f['br'].append((c, line))
        elif c in ')]}':
            if f['br'] and f['br'][-1][0] == pairs[c]:
                f['br'].pop()
            elif c == '}' and f['expr'] and not f['br']:
                frames.pop()          # this '}' closes a ${...}; back to template text
            elif f['br']:
                o, ol = f['br'].pop()
                problems.append(f"'{c}' at line {line} closes '{o}' from line {ol}")
            else:
                problems.append(f"extra '{c}' at line {line}")
        prev = c; i += 1

    for fr in frames[1:]:
        kind = 'template literal' if fr['kind'] == 'tpl' else 'expression'
        problems.append(f"unclosed {kind} from line {fr['line']}")
    for fr in frames:
        for ch, ln in fr['br']:
            problems.append(f"unclosed '{ch}' from line {ln}")
    return problems


def js_path_note(entries):
    """Mirror of the tools' _pathNote()."""
    if not entries:
        return ""
    ex = ", ".join(f'"{e[0]}" -> "{e[1]}"' for e in entries[:3])
    more = f" (+{len(entries) - 3} more)" if len(entries) > 3 else ""
    plural = "" if len(entries) == 1 else "s"
    return (f"[note: corrected {len(entries)} bash-style path{plural} \u2014 "
            f"these tools take workspace-relative paths like \"src/app.js\", "
            f"not the \"/workspace/...\" paths bash and py_run print. "
            f"Corrected: {ex}{more}. Use relative paths in later calls and subagent briefs.]")


# (input, expected_path, expected_stripped, expected_bareRoot) for normalizeToolPath.
NORMALIZE_TABLE = [
    ("/workspace/project/code.cpp", "project/code.cpp", True, False),
    ("/workbench/README.md", "/workbench/README.md", False, False),   # NOT a root token
    ("/workspace/.agent_plan.md", ".agent_plan.md", True, False),
    ("\\workspace\\src\\app.js", "src/app.js", True, False),
    ("//workspace//src//x.js", "src/x.js", True, False),
    ("/./workspace/src/x.js", "src/x.js", True, False),
    ("/workspace", "", False, True),           # bare root names a directory
    ("/workspace/", "", False, True),
    ("/workspace/.", "", False, True),
    ("/", "", False, True),
    ("/tmp/x", "/tmp/x", False, False),        # scratch is not the workspace
    ("/etc/passwd", "/etc/passwd", False, False),
    ("workspace/x", "workspace/x", False, False),   # a real folder named 'workspace'
    ("workbench/x", "workbench/x", False, False),
    ("src/workspace/x", "src/workspace/x", False, False),
    ("src/app.js", "src/app.js", False, False),
    ("./src/app.js", "src/app.js", False, False),
    ("a/../b", "a/../b", False, False),        # '..' stays unresolved, as before
    ("", "", False, False),
]

# Inputs whose prefix must resolve exactly like the relative control (the Bug-1 probe).
PREFIX_TABLE = [
    ("/workspace/workbench/unpacked/js", "workbench/unpacked/js"),
    ("/workspace", ""),
    ("/workspace/", ""),
    ("workbench/unpacked/js", "workbench/unpacked/js"),
    ("workspace/x", "workspace/x"),
    ("/tmp/thing", "tmp/thing"),
    ("", ""),
    (None, ""),
]


class TestHostHelper(unittest.TestCase):
    """normalizeToolPath lives in fs_utils.js and is resolved through window at call time."""

    def test_helper_defined_and_exported(self):
        self.assertIn("function normalizeToolPath(raw) {", FS_UTILS)
        self.assertIn("window.normalizeToolPath = normalizeToolPath;", FS_UTILS)

    def test_mirror_matches_documented_table(self):
        for raw, path, stripped, bare in NORMALIZE_TABLE:
            with self.subTest(raw=raw):
                self.assertEqual(js_normalize_tool_path(raw), (path, stripped, bare))

    def test_scratch_and_relative_paths_are_never_retargeted(self):
        # Stripping a valid path is worse than leaving an invalid one alone.
        for raw in ("workspace/x", "workbench/x", "src/workspace/x", "/tmp/x", "/etc/passwd"):
            with self.subTest(raw=raw):
                out, stripped, bare = js_normalize_tool_path(raw)
                self.assertTrue(stripped is False and bare is False)

    def test_helper_resolved_at_call_time_not_module_eval(self):
        # constants.js has no imports, so it must reach the helper through window.
        self.assertNotIn("\nimport ", "\n" + CONSTANTS)
        self.assertIn("typeof window.normalizeToolPath === 'function'", CONSTANTS)


class TestToolApiWrapper(unittest.TestCase):
    """TOOL_API_METHODS is the one table every tool's api.* call crosses."""

    def test_slots_table_exists(self):
        self.assertIn("const TOOL_PATH_ARG_SLOTS = {", CONSTANTS)

    def test_every_path_taking_api_method_has_a_slot(self):
        block = slice_between(CONSTANTS, "const TOOL_API_METHODS = {",
                              "\n// --- Workspace-root tolerance for api.* path arguments",
                              "TOOL_API_METHODS", include_end=False)
        methods = set(re.findall(r"^    ([A-Za-z_$][A-Za-z0-9_$]*): async", block, re.M))
        # Methods listed here take NO workspace path (HTTP path, no path, or a path they
        # normalise themselves). Adding a path-taking method without a slot fails this test.
        non_path = {
            "listModels", "callModel", "httpPost", "officeStatus", "listFiles",
            "getSetting", "getToolSetting", "validateDisplayHtml", "showUI",
            "setHeaderMsg", "gitStore",
            # Role name / model UUID, not workspace paths.
            "getDefaultModel", "getModelParams",
        }
        slots_src = slice_between(CONSTANTS, "const TOOL_PATH_ARG_SLOTS = {", "};", "slots", include_end=True)
        listed = set(re.findall(r"([A-Za-z_$][A-Za-z0-9_$]*):\s*\[", slots_src))
        missing = (methods - non_path) - listed
        self.assertFalse(missing, f"api methods taking a path but missing from TOOL_PATH_ARG_SLOTS: {sorted(missing)}")
        unknown = listed - methods
        self.assertFalse(unknown, f"TOOL_PATH_ARG_SLOTS names unknown api methods: {sorted(unknown)}")

    def test_rename_corrects_both_arguments(self):
        slots_src = slice_between(CONSTANTS, "const TOOL_PATH_ARG_SLOTS = {", "};", "slots", include_end=True)
        self.assertRegex(slots_src, r"renameFile:\s*\[\s*0\s*,\s*1\s*\]")

    def test_ledger_recorder_is_never_fatal(self):
        self.assertIn("function _recordToolPathStrip(runEntry, from, to) {", CONSTANTS)
        body = slice_between(CONSTANTS, "function _recordToolPathStrip", "\n}\n", "recorder", include_end=True)
        self.assertIn("try {", body)
        self.assertIn("catch (_)", body)
        self.assertIn("_strippedPaths", body)

    def test_wrapper_uses_the_run_entry_as_the_ledger_target(self):
        body = slice_between(CONSTANTS, "(function stripWorkspaceRootInToolApi()", "})();",
                             "strip wrapper", include_end=True)
        self.assertIn("const runEntry = rest[1];", body)
        self.assertIn("_recordToolPathStrip(runEntry,", body)

    def test_ui_chat_outer_wrapper_strips_before_refreshing_meta(self):
        body = slice_between(UI_CHAT, "(function makeToolApiFresh()", "})();", "makeToolApiFresh", include_end=True)
        strip_at = body.index("window.normalizeToolPath(a[i])")
        refresh_at = body.index("await refreshPathMeta(a[0]")
        self.assertLess(strip_at, refresh_at, "meta must be refreshed for the corrected path")
        # without forwarding the run entry the ledger stays empty and no note ever fires
        self.assertIn("window.recordToolPathStrip(rest[1]", body,
                      "ui_chat must forward rest[1] so its own corrections are recorded")

    def test_preflight_overwrite_check_uses_the_same_rule(self):
        # chat_tool_boxes.js checks "already exists" BEFORE the tool runs; if it normalizes
        # differently it refuses a different file than write() would touch.
        self.assertIn("window.normalizeToolPath", TOOL_BOXES)


class TestHostNoteFallback(unittest.TestCase):
    """The host note is the custom/MCP safety net, not the built-in path."""

    def test_note_emitted_at_single_resolve_point(self):
        self.assertIn("maybeNoteStrippedPaths(entry, msg.output, failed)", WORKER)
        self.assertIn("function maybeNoteStrippedPaths(entry, output, failed) {", WORKER)

    def test_note_wording_is_the_custom_tool_net(self):
        body = slice_between(WORKER, "// Custom/MCP-tool safety net for bash-style paths.",
                             "function _hasPendingRunsInPool", "host note")
        self.assertIn("built-in", body.lower())
        self.assertIn("_strippedPaths", body)

    def test_note_suppressed_on_error_and_when_tool_already_noted(self):
        body = slice_between(WORKER, "function maybeNoteStrippedPaths", "\n}\n", "host note body", include_end=True)
        self.assertIn("if (!stripped.length || failed) return output;", body)
        self.assertIn("'[note: corrected'", body)


class TestToolSideStrip(unittest.TestCase):
    """Each tool carries its own copy; tools cannot import."""

    def _block(self, src):
        start = src.index("// --- Workspace-root tolerance")
        end = src.index("\n}\n", src.index("function _pathNote()", start)) + 3
        return src[start:end]

    def test_every_path_tool_has_the_block(self):
        for t in PATH_TOOLS:
            with self.subTest(tool=t):
                self.assertIn("// --- Workspace-root tolerance", TOOL_SRC[t])
                self.assertIn("function stripRootPrefix(p) {", TOOL_SRC[t])
                self.assertIn("function _pathNote() {", TOOL_SRC[t])

    def test_stripped_helpers_are_identical_copies(self):
        blocks = {t: self._block(TOOL_SRC[t]) for t in PATH_TOOLS}
        ref = blocks["read"]
        for t, b in blocks.items():
            self.assertEqual(b, ref, f"{t}.js copy of the root-tolerance block has diverged")

    def test_every_strip_owner_also_owns_and_calls_the_note(self):
        # Count real call sites only: strip comments, then the definition itself. A comment that
        # merely mentions _pathNote() must not be able to satisfy this on its own.
        def call_sites(src):
            no_comments = re.sub(r"/\*[\s\S]*?\*/", "", re.sub(r"(?<!:)//[^\n]*", "", src))
            no_def = no_comments.replace("function _pathNote() {", "")
            return len(re.findall(r"_pathNote\(\)", no_def))
        for t in PATH_TOOLS:
            with self.subTest(tool=t):
                self.assertGreaterEqual(call_sites(TOOL_SRC[t]), 1,
                                        f"{t}.js corrects paths but never emits the note")

    def test_prefix_normalizers_strip_before_trimming_slashes(self):
        # THE regression that presence-only assertions missed: stripping the leading slash first
        # makes the root branch unreachable.
        for t, fn in (("grep", "normalizePathPrefix"), ("find", "normalizePathPrefix"),
                      ("changes", "normalizePathFilter")):
            with self.subTest(tool=t):
                body = slice_between(TOOL_SRC[t], f"function {fn}(raw) {{", "\n}\n", fn, include_end=True)
                self.assertLess(body.index("stripRootPrefix(raw)"), body.index("replace(/^\\/+"),
                                f"{t}.{fn}() trims leading slashes before stripping the root")
                self.assertIn("const rooted = stripRootPrefix(raw);", body)

    def test_prefix_mirror_matches_table(self):
        for raw, want in PREFIX_TABLE:
            with self.subTest(raw=raw):
                self.assertEqual(js_normalize_path_prefix(raw), want)

    def test_prefix_mirror_matches_relative_control(self):
        # A bash path and its relative twin must produce the same filter.
        self.assertEqual(js_normalize_path_prefix("/workspace/unpacked/js"),
                         js_normalize_path_prefix("unpacked/js"))
        self.assertNotEqual(js_normalize_path_prefix("workspace/x"),
                            js_normalize_path_prefix("x"))

    def test_map_and_contact_sheet_strip_their_prefix(self):
        self.assertRegex(TOOL_SRC["map"], r"let targetPath = String\(stripRootPrefix\(")
        self.assertRegex(TOOL_SRC["contact_sheet"], r"const prefix = String\(stripRootPrefix\(")

    def test_note_mirror_shape(self):
        self.assertEqual(js_path_note([]), "")
        one = js_path_note([("/workspace/a.js", "a.js")])
        self.assertIn("corrected 1 bash-style path \u2014", one)
        self.assertNotIn("paths \u2014", one)
        four = js_path_note([(f"/workspace/f{i}", f"f{i}") for i in range(4)])
        self.assertIn("corrected 4 bash-style paths", four)
        self.assertIn("(+1 more)", four)
        self.assertEqual(four.count("->"), 3, "examples must be capped at 3")


class TestToolWiring(unittest.TestCase):
    """Per-tool seams: normalize at first touch, note on success only."""

    def test_read_normalizes_and_uses_existing_notice_channel(self):
        src = TOOL_SRC["read"]
        self.assertIn("const fp = stripRootPrefix(args.filepath);", src)
        self.assertIn("const pathNote = _pathNote();", src)
        self.assertIn("concat(notes.map(n => `[note: ${n}]`))", src)

    def test_write_no_longer_compares_the_raw_plan_path(self):
        src = TOOL_SRC["write"]
        self.assertNotIn("fp !== api.planFile", src)
        self.assertIn("normalizePath(fp) !== normalizePath(api.planFile)", src)
        self.assertIn("const fp = stripRootPrefix(args.filepath);", src)
        # the corrected path, not the raw argument, reaches the host
        self.assertIn("await api.writeFile(fp, content)", src)

    def test_write_rejects_empty_root_instead_of_writing_it(self):
        src = TOOL_SRC["write"]
        self.assertRegex(src, r"if \(!fp\) \{\n\s*return \{ output: `ERROR: Invalid filepath")

    def test_edit_normalizes_once_in_place(self):
        src = TOOL_SRC["edit"]
        self.assertIn("args.filepath = stripRootPrefix(args.filepath);", src)
        # normalization must come before the existence guard that reports "not found"
        self.assertLess(src.index("args.filepath = stripRootPrefix(args.filepath);"),
                        src.index("if (!(await api.fileExists(args.filepath)))"))

    def test_edit_is_offered_in_plan_mode(self):
        # getToolsForMode filters on TOOL_META.modes; without "plan" the handler
        # guard below is unreachable, so both layers must change together.
        meta = slice_between(TOOL_SRC["edit"], 'const TOOL_META = {', "// --- Pure Search", "edit TOOL_META")
        self.assertIn('"plan"', meta)
        self.assertIn('"code"', meta)

    def test_edit_plan_guard_is_scoped_to_plan_file_after_normalization(self):
        src = TOOL_SRC["edit"]
        # The blanket plan rejection is gone; the scoped guard compares the
        # normalized path (so "/workspace/.agent_plan.md" is accepted) against
        # api.planFile, and a missing api.planFile rejects instead of assuming.
        self.assertNotIn("Do not edit source code files", src)
        self.assertIn("normalizePath(args.filepath) !== normalizePath(api.planFile)", src)
        self.assertIn("!api.planFile ||", src)
        guard = src.index("if (api.mode === 'plan'")
        # guard must come after normalization and before the existence check,
        # so the bare root gets the invalid-path error and a missing plan file
        # still reports "not found" rather than being created by edit.
        self.assertLess(src.index("args.filepath = stripRootPrefix(args.filepath);"), guard)
        self.assertLess(guard, src.index("if (!(await api.fileExists(args.filepath)))"))
        # ask mode stays strictly read-only, checked before any mutation
        self.assertIn("if (api.mode === 'ask')", src)
        self.assertLess(src.index("if (api.mode === 'ask')"), guard)

    def test_plan_file_comparison_mirror(self):
        # Behavioural mirror of normalizePath(stripRootPrefix(x)) == '.agent_plan.md':
        # bash-style and ./-prefixed forms are the plan file; a real folder named
        # 'workspace' or a nested copy of the same filename is not.
        def js_normalize(p):
            # Mirrors stripRootPrefix (NORMALIZE_TABLE semantics) + normalizePath.
            s = p.strip().replace("\\", "/")
            import re as _re
            s = _re.sub(r"/{2,}", "/", s)
            s = _re.sub(r"^(?:\./)+", "", s)
            s = _re.sub(r"^(?:/\.)+(?=/)", "", s)
            if s.startswith("/"):
                m = _re.match(r"^/workspace(?:/([\s\S]*))?$", s)
                if m:
                    rest = (m.group(1) or "").removesuffix("/.")
                    if rest in ("", "."):
                        return ""
                    s = rest
                elif s == "/":
                    return ""
            return s.strip().lstrip("/")

        for path in (".agent_plan.md", "/workspace/.agent_plan.md", "./.agent_plan.md"):
            with self.subTest(path=path):
                self.assertEqual(js_normalize(path), ".agent_plan.md")
        for path in ("src/app.js", "workspace/.agent_plan.md",
                     "old_plans_ignore/.agent_plan.md", "/tmp/.agent_plan.md"):
            with self.subTest(path=path):
                self.assertNotEqual(js_normalize(path), ".agent_plan.md")

    def test_edit_normalizePath_matches_write(self):
        expected = ("function normalizePath(p) {\n"
                    "    const rooted = stripRootPrefix(p);\n"
                    "    return String(rooted == null ? '' : rooted).trim().replace(/^\\/+/, '');\n"
                    "}")
        for name in ("edit", "write"):
            with self.subTest(tool=name):
                self.assertIn(expected, TOOL_SRC[name])

    def test_search_tools_note_on_the_empty_result_too(self):
        # A wrong prefix used to look like "nothing matched"; the note is what distinguishes it.
        self.assertIn("const pathNote = _pathNote();\n    if (pathNote) output =", TOOL_SRC["find"])
        self.assertIn("emptyNote", TOOL_SRC["changes"])
        self.assertIn("const pathNote = _pathNote();", TOOL_SRC["grep"])

    def test_map_keeps_json_output_parseable(self):
        src = TOOL_SRC["map"]
        body = slice_between(src, "const withPathNote = (s) => {", "};", "withPathNote", include_end=True)
        self.assertIn("outFormat !== 'json'", body)

    def test_view_pdf_notes_through_the_shared_notice_list(self):
        src = TOOL_SRC["view_pdf"]
        self.assertIn("const fp = String(stripRootPrefix(args.filepath) || '').trim();", src)
        self.assertIn("if (pathNote) topNotices.push(pathNote);", src)

    def test_notes_never_enter_the_error_helpers(self):
        for t in ("read", "write", "view_pdf", "contact_sheet", "preview_image"):
            with self.subTest(tool=t):
                src = TOOL_SRC[t]
                m = re.search(r"async function fail\([^)]*\) \{[\s\S]*?\n\}", src)
                self.assertTrue(m, f"{t}.js: no fail() found")
                self.assertNotIn("_pathNote()", m.group(0))


class TestWorkerSourceLiteral(unittest.TestCase):
    """worker.js line 1 opens TOOL_WORKER_SOURCE = `…`, a template literal holding the whole
    worker program. Anything written *inside* it is template text, not JS: a comment there
    containing a backtick ends the literal early and a comment containing a dollar-brace opens an
    interpolation. A pair of backticks re-balances lexically, so brace-counting cannot see it —
    only extracting the literal with parser semantics does. esbuild reported this as
    'Expected ";" but found "const"' at the comment, not at the string.
    """

    ANCHOR = "const TOOL_WORKER_SOURCE = `"
    # The last statement of the worker program; if the literal is truncated this goes missing.
    TAIL_MARKER = "runId, error: e.message || String(e) });"

    def _extract(self, src):
        m = re.search(re.escape(self.ANCHOR), src)
        self.assertTrue(m, "TOOL_WORKER_SOURCE anchor missing from worker.js")
        i = m.end()
        body = []
        while i < len(src):
            c = src[i]
            if c == "\\":                 # an escape consumes the next char (\` \\ \${ …)
                body.append(src[i:i + 2]); i += 2; continue
            if c == "`":
                return "".join(body), src[i + 1:i + 40]
            body.append(c); i += 1
        self.fail("TOOL_WORKER_SOURCE template literal is never closed")

    def test_literal_closes_at_a_statement_end_and_holds_the_whole_worker(self):
        body, after = self._extract(WORKER)
        self.assertTrue(after.startswith(";"),
                        f"the literal must be closed by a statement end, found {after!r}")
        self.assertIn(self.TAIL_MARKER, body,
                      "worker program is truncated — the literal closed earlier than it should")
        self.assertIn("function runTool(runId, toolMeta, args)", body)

    def test_the_worker_program_inside_the_literal_is_still_compileable(self):
        # This is the check that actually catches a backtick in a comment, and it must be done on
        # the EXTRACTED program, not by grepping comments: JS stops the literal at the first
        # unescaped backtick, so an even number of them truncates the worker program while leaving
        # the outer file lexically balanced (which is why brace-counting checks passed and esbuild
        # did not). The extracted body is real JS once escapes are resolved; backticks and quotes
        # must pair up and 'runTool' must still be defined and closed.
        body, _ = self._extract(WORKER)
        prog = body.replace("\\`", "`").replace("\\$", "$").replace("\\'", "'").replace('\\"', '"')
        problems = _js_balance(prog)
        self.assertFalse(problems, f"TOOL_WORKER_SOURCE no longer holds valid JS: {problems[:2]}")
        self.assertIn("function runTool(", prog)

    def test_this_check_would_have_caught_the_backtick_comment(self):
        # Meta-test: the guard above must not be vacuous. Re-create the defect that broke the build
        # (a comment inside the literal quoting `const` with backticks).
        broken = WORKER.replace(
            "// file-level const declared by a tool",
            "// file-level `const` in a tool", 1)
        self.assertNotEqual(broken, WORKER, "anchor for the meta-test changed")
        body, _ = self._extract(broken)
        prog = body.replace("\\`", "`").replace("\\$", "$").replace("\\'", "'").replace('\\"', '"')
        self.assertTrue(_js_balance(prog) or "function runTool(" not in prog,
                        "a stray backtick in a comment no longer breaks the extracted worker "
                        "program — replace this meta-test with an equivalent defect")


class TestLexersAreSane(unittest.TestCase):
    """The lexer above is itself test-fodder: an unchecked checker is worth nothing, and two of
    its failure modes bit this change for real (a stripper without regex-literal support eats
    files containing /[&<>"']/g; one without template-literal support reports a truncated file as
    balanced). So: clean on files this change never touched, and loud on planted defects.
    """

    UNTOUCHED = [
        JS("fs.js"), JS("fs_core.js"), JS("modules/landing_ui.js"),
        JS("modules/sessions_core.js"), TOOLS("load_skill.js"),
        JSUTILS("bash_fs.js"), JSUTILS("preview_html.js"),   # HTML in a template literal
        JSUTILS("diff.js"),
    ]

    def test_lexer_is_sane_on_untouched_files(self):
        for path in self.UNTOUCHED:
            with self.subTest(path=os.path.basename(path)):
                self.assertEqual(_js_balance(read(path)), [])

    def test_lexer_reports_planted_defects(self):
        # These must lex clean. The regex holds both quote characters (what defeats a
        # quote-aware-but-not-regex-aware stripper) and the templates nest inside each other's
        # ${...}, where a '}' from an object literal or HTML text is not the interpolation's end.
        ok_cases = [
            "var a = /[&<>\"']/g; function f(){ return {x:1}; }",
            "var h = `<div>${name}</div>`; var o = {a:1};",
            "var s = `a ${ `b ${ {c:1}.c }` } d`;",
            "var re = 'x'.replace(/a\\/b/g, '$&'); if (a > b) { c(); }",
        ]
        for ok in ok_cases:
            with self.subTest(src=ok[:34]):
                self.assertEqual(_js_balance(ok), [])
        planted = [
            ("unclosed brace", "function f(){ { return 1; }"),
            ("truncated by a stray quote", "var s = 'abc;\nvar t = 1;"),
            ("unterminated template", "var s = `abc; function f(){ return 1; }"),
            ("unterminated regex", "var re = /[a-z;\nvar t = 1;"),
        ]
        for label, src in planted:
            with self.subTest(defect=label):
                self.assertTrue(_js_balance(src), f"lexer missed the planted {label}")


class TestNudges(unittest.TestCase):
    """Prompt/schema text: cheap, always in context for the models that emit the bad paths."""

    def test_bash_and_python_descriptions_teach_relative_paths(self):
        for name, src in (("bash_run.js", BASH_RUN), ("py_run.js", PY_RUN)):
            with self.subTest(tool=name):
                self.assertIn("Path Vocabulary", src)
                self.assertIn("WORKSPACE-RELATIVE", src)

    def test_descriptions_remain_single_line_js_strings(self):
        for name, src in (("bash_run.js", BASH_RUN), ("py_run.js", PY_RUN)):
            with self.subTest(tool=name):
                line = next(l for l in src.split("\n") if l.strip().startswith("description: "))
                self.assertIn("\\n- Path Vocabulary:", line)
                self.assertTrue(line.rstrip().endswith('",'), "description string must stay closed on one line")

    def test_subagent_prompt_states_the_path_convention(self):
        body = slice_between(SUBAGENTS, "function buildSubagentSystemPrompt",
                             "\nfunction _drainSlotQueue", "subagent prompt")
        self.assertIn("'PATHS:'", body)
        self.assertIn("WORKSPACE-RELATIVE with no leading slash", body)
        self.assertIn('"/workspace/foo/bar.py"', body)

    def test_plan_mode_prompt_names_the_plan_file_exactly(self):
        plan = slice_between(PROMPT_MODES, "plan: `PLAN MODE", "ask: `ASK MODE", "plan prompt")
        self.assertIn("Write to '{{planFile}}' exactly", plan)
        self.assertIn("never '/workspace/{{planFile}}'", plan)

    def test_stored_pre_edit_plan_prompt_is_migratable(self):
        # Browsers that ran the pre-edit build saved the old plan prompt verbatim
        # into mode_prompts_json, where it overrides seedDefaultModePrompts().
        # legacyDefaultModePrompts() must register that exact text under a
        # superseded-variant key, and upgradeLegacyModePrompts() must map it back
        # to the "plan" default — otherwise the new prompt never reaches them.
        legacy = slice_between(PROMPT_MODES, "function legacyDefaultModePrompts",
                               "// --- AST_EXPORTS_START ---", "legacy prompts")
        self.assertIn("planEditRestricted:", legacy)
        self.assertIn("edit, rename, delete and py_run are unavailable here", legacy)
        self.assertIn("Write the whole plan in one write call; if you revise it, rewrite it completely.", legacy)
        upgrade = slice_between(PROMPT_MODES, "function upgradeLegacyModePrompts",
                                "// --- AST_EXPORTS_START ---", "upgradeLegacyModePrompts")
        self.assertIn("planEditRestricted: 'plan'", upgrade)
        # The variant's body must be the pre-edit seed, not the current one.
        self.assertNotIn("edit works ONLY for", legacy)

    def test_plan_mode_prompt_teaches_edit_for_plan_file_only(self):
        plan = slice_between(PROMPT_MODES, "plan: `PLAN MODE", "ask: `ASK MODE", "plan prompt")
        self.assertNotIn("edit, rename, delete and py_run are unavailable here", plan)
        self.assertIn("edit works ONLY for '{{planFile}}'", plan)
        self.assertIn("revise it afterwards with edit on '{{planFile}}'", plan)
        self.assertIn("Never edit any other file", plan)

    def test_plan_write_tool_description_is_qualified(self):
        self.assertIn('not "/workspace/${PLAN_FILE}"', TOOLS_REGISTRY)

    def test_subagent_schema_teaches_relative_paths(self):
        schema = read(TOOLS("subagent.js"))
        self.assertIn("Cite files WORKSPACE-RELATIVE", schema)
        self.assertIn("workspace-relative with no leading slash", schema)

    def test_task_brief_is_never_rewritten(self):
        # Decision: teach self-correction instead of silently editing the parent's prose.
        self.assertNotIn("stripRootPrefix", SUBAGENTS)
        self.assertNotIn("/workspace", slice_between(SUBAGENTS,
                             "const task = ", "\n", "task assignment"))


class TestGlobArgumentTolerance(unittest.TestCase):
    """`find.pattern` and `grep.include` are globs, not paths, so they never cross api.* and the
    host wrapper cannot reach them — a bash-style "/workspace/src/*.py" silently matched NOTHING
    (the exact failure the change exists to remove, in a slot its path= fix missed).

    Both are mirrored below and run over a fixture tree: the bash form must return exactly what
    its relative twin returns, and a real folder named "workspace" must stay addressable.
    """

    TREE = ["probe/alpha.txt", "probe/nested/beta.txt", "workspace/gamma.txt",
            "workbench/delta.md", "epsilon.txt", "src/app.js", "src/deep/x.py"]

    @staticmethod
    def _glob(glob, path_scoped):
        """Mirror of globToRegex() (find.js/grep.js)."""
        out = "^"
        i = 0
        while i < len(glob):
            ch = glob[i]
            if ch == "*":
                if glob[i + 1:i + 2] == "*":
                    if glob[i + 2:i + 3] == "/":
                        out += "(?:.*/)?"
                        i += 2
                    else:
                        out += ".*"
                        i += 1
                else:
                    out += "[^/]*" if path_scoped else ".*"
            elif ch == "?":
                out += "[^/]" if path_scoped else "."
            else:
                out += re.sub(r"[.+^${}()|[\]\\]", r"\\\g<0>", ch)
            i += 1
        return re.compile(out + "$", re.I)

    def _find_matcher(self, raw_pattern):
        """Mirror of find.js compileFindPattern() including the root-token strip."""
        stated = re.sub(r"^(?:\./)+", "", re.sub(r"\\", "/", str(raw_pattern or "").strip()))
        rooted = js_strip_root_prefix(stated)
        normalized = rooted or stated
        anchored = stated.startswith("/")
        clean = re.sub(r"^/+", "", normalized)
        if not clean or clean in ("*", "**", "**/*"):
            return lambda fp, rel: True
        has_wildcard = bool(re.search(r"[*?]", clean))
        has_slash = "/" in clean
        if has_wildcard:
            source = ("**/" + clean) if (has_slash and not anchored
                                        and not clean.startswith("**/")) else clean
            rx = self._glob(source, has_slash or anchored)
            def match(fp, rel):
                if has_slash or anchored:
                    return bool(rx.match(rel)) if anchored else (bool(rx.match(rel)) or bool(rx.match(fp)))
                return bool(rx.match(fp.split("/")[-1] or fp))
            return match
        needle = clean.lower()
        return lambda fp, rel: needle in rel.lower() or needle in fp.lower()

    def _include_matcher(self, include_str):
        """Mirror of grep.js compileIncludeFilter()."""
        if not include_str or not isinstance(include_str, str):
            return None
        parts = []
        for raw in include_str.split(","):
            s = re.sub(r"^(?:\./)+", "", re.sub(r"\\", "/", raw.strip()))
            s = re.sub(r"^/+", "", js_strip_root_prefix(s) or "")
            if s:
                parts.append(s)
        if not parts:
            return None
        matchers = []
        for part in parts:
            has_slash = "/" in part
            rx = self._glob(part, has_slash)
            matchers.append((rx, has_slash))
        return lambda fp: any(rx.match(fp) if hs else rx.match(fp.split("/")[-1] or fp)
                              for rx, hs in matchers)

    def _hits(self, matcher):
        out = []
        for fp in self.TREE:
            rel = fp  # no path= scoping in these cases
            if matcher(fp, rel):
                out.append(fp)
        return sorted(out)

    def _include_hits(self, include):
        m = self._include_matcher(include)
        if m is None:
            return sorted(self.TREE)
        return sorted(fp for fp in self.TREE if m(fp))

    # --- find.pattern ---------------------------------------------------------

    def test_find_bash_pattern_matches_relative_control(self):
        cases = [
            ("/workspace/probe/*.txt", "probe/*.txt"),
            ("/workspace/probe/nested/*.txt", "probe/nested/*.txt"),
            ("/workspace/**/*.txt", "**/*.txt"),
            ("/workspace/src/**/*.py", "src/**/*.py"),
            ("/workspace/probe/alpha.txt", "probe/alpha.txt"),
            ("\\workspace\\probe\\*.txt", "probe/*.txt"),
        ]
        for bash, rel in cases:
            with self.subTest(pattern=bash):
                self.assertEqual(self._hits(self._find_matcher(bash)),
                                 self._hits(self._find_matcher(rel)))
                self.assertTrue(self._hits(self._find_matcher(bash)),
                                f"{bash} matched nothing — the silent-zero regression")

    def test_find_root_token_pattern_is_not_loosened_to_any_depth(self):
        # "/workspace/*.txt" means root-level txt files; broadening it to a basename match would
        # read more files than the caller asked for, which is the opposite failure.
        self.assertEqual(self._hits(self._find_matcher("/workspace/*.txt")), ["epsilon.txt"])
        self.assertEqual(self._hits(self._find_matcher("*.txt")),
                         ["epsilon.txt", "probe/alpha.txt", "probe/nested/beta.txt",
                          "workspace/gamma.txt"])

    def test_find_relative_workspace_folder_still_addressable(self):
        self.assertEqual(self._hits(self._find_matcher("workspace/*.txt")), ["workspace/gamma.txt"])
        self.assertNotEqual(self._hits(self._find_matcher("workspace/*.txt")),
                            self._hits(self._find_matcher("*.txt")))

    def test_find_bare_root_pattern_is_untouched(self):
        # "/workspace" strips to the empty root, which is not a search term: it must stay literal.
        self.assertEqual(self._hits(self._find_matcher("/workspace")), ["workspace/gamma.txt"])

    def test_find_source_strips_before_trimming_slashes(self):
        src = TOOL_SRC["find"]
        body = slice_between(src, "function compileFindPattern(rawPattern) {", "\n}\n",
                             "compileFindPattern", include_end=True)
        self.assertIn("stripRootPrefix(stated)", body)
        self.assertLess(body.index("stripRootPrefix(stated)"), body.index("replace(/^\\/+/"),
                        "compileFindPattern trims leading slashes before stripping the root")

    # --- grep.include ---------------------------------------------------------

    def test_grep_include_bash_matches_relative_control(self):
        cases = [
            ("/workspace/probe/*.txt", "probe/*.txt"),
            ("/workspace/**/*.js", "**/*.js"),
            ("/workspace/*.txt", "*.txt"),
            ("/workspace/src/**/*.py", "src/**/*.py"),
            ("/workspace/probe/nested/*.txt", "probe/nested/*.txt"),
        ]
        for bash, rel in cases:
            with self.subTest(include=bash):
                self.assertEqual(self._include_hits(bash), self._include_hits(rel))
                self.assertTrue(self._include_hits(bash),
                                f"include={bash} filtered out every file")

    def test_grep_include_comma_list_strips_each_part(self):
        self.assertEqual(self._include_hits("/workspace/probe/*.txt,workbench/*.md"),
                         ["probe/alpha.txt", "workbench/delta.md"])
        self.assertEqual(self._include_hits("/workspace/src/**/*.py"), ["src/deep/x.py"])

    def test_grep_include_absolute_outside_root_is_untouched(self):
        # /tmp is scratch, not the workspace: nothing strips it, so it matches nothing here.
        self.assertEqual(self._include_hits("/tmp/*.js"), [])
        # A non-root absolute path is not the workspace root; grep's existing slash trim makes it
        # behave as its relative twin (no root strip, and therefore no correction note).
        self.assertEqual(self._include_hits("/workbench/*.md"), self._include_hits("workbench/*.md"))
        self.assertEqual(self._include_hits("/workbench/*.md"), ["workbench/delta.md"])

    def test_grep_include_relative_workspace_folder_still_works(self):
        self.assertEqual(self._include_hits("workspace/*.txt"), ["workspace/gamma.txt"])

    def test_grep_include_source_strips_before_trimming_slashes(self):
        body = slice_between(TOOL_SRC["grep"], "function compileIncludeFilter(includeStr) {",
                             "\n}\n", "compileIncludeFilter", include_end=True)
        self.assertIn("stripRootPrefix(", body)
        self.assertLess(body.index("stripRootPrefix("), body.index("replace(/^\\/+/"),
                        "compileIncludeFilter trims leading slashes before stripping the root")


if __name__ == "__main__":
    unittest.main(verbosity=2)
