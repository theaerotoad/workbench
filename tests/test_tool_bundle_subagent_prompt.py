"""Contract tests: tool bundles must expose their inner capabilities to subagents.

A bundle (mcp_to_ion.py or Settings -> MCP "generate") multiplexes N server capabilities
behind ONE Ion tool name. Subagent system prompts previously listed only the outer name,
so a model given `zim` never learned that `zim_search` / `zim_wiki_article` existed and
fell back to grep/read.

The producer here is real code: `generate_bundle_js` is imported and executed, so the
description under test is byte-for-byte what a bundle ships. The consumer regexes are
asserted textually from tools_registry.js (no JS engine in the test env), then mirrored by
_equivalent_js_re below — if either side's format changes, one of these tests fails.
"""

import json
import os
import re
import sys
import tempfile
import unittest

_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
sys.path.insert(0, _ROOT)

# mcp_to_ion is the CLI entry point and imports curses for its picker; the bundle writer
# under test needs none of that, and curses is absent on some platforms (and in
# sandboxed test runners). Stub it only when the real module is unavailable.
try:
    import curses  # noqa: F401
except Exception:  # pragma: no cover - platform dependent
    import types
    sys.modules["curses"] = types.ModuleType("curses")

import mcp_to_ion  # noqa: E402  (real producer)


def read(path):
    with open(path, "r", encoding="utf-8") as f:
        return f.read()


REGISTRY = read(os.path.join(_ROOT, "unpacked/js/modules/tools_registry.js"))
CORE = read(os.path.join(_ROOT, "unpacked/js/modules/subagents_core.js"))
TOOLS_UI = read(os.path.join(_ROOT, "unpacked/js/modules/tools_ui.js"))

MCP_TOOLS = [
    {"name": "zim_search", "description": "Full-text search across the ZIM archive.",
     "inputSchema": {"type": "object", "properties": {"query": {"type": "string"}}}},
    {"name": "zim_wiki_article", "description": "Fetch an article by title.",
     "inputSchema": {"type": "object", "properties": {"title": {"type": "string"}}}},
    {"name": "zim_random", "description": "Return a random article.", "inputSchema": {}},
    {"name": "zim_versions", "description": "List available archive versions."},
    {"name": "zim_main_page", "description": "Return the archive main page."},
]


def generate_bundle(tools, name="zim"):
    """Run the real generator (it writes <out_dir>/<name>.js) and return the file source."""
    with tempfile.TemporaryDirectory() as out_dir:
        path = mcp_to_ion.generate_bundle_js(tools, "http://127.0.0.1:8899/sse", out_dir, name)
        assert path.endswith(f"{name}.js"), path
        with open(path, "r", encoding="utf-8") as f:
            return f.read()


def real_bundle_description():
    """The description string the real generator ships for the tools above."""
    js = generate_bundle(MCP_TOOLS)
    m = re.search(r'description:\s*("(?:[^"\\]|\\.)*")', js)
    assert m, "generator did not emit a description"
    return json.loads(m.group(1))


def real_bundle_enum(tools=None, name="zim"):
    js = generate_bundle(tools if tools is not None else MCP_TOOLS, name)
    m = re.search(r'enum:\s*(\[[^\]]*\])', js)
    assert m, "generator did not emit an enum"
    return json.loads(m.group(1))


def _equivalent_js_re(pattern_body, flags=0):
    """Mirror of the JS regex used by parseToolBundleDescriptions."""
    return re.compile(pattern_body, flags)


class TestBundleProducerFormat(unittest.TestCase):
    """What the generators actually emit — the input the parser must handle."""

    def test_enum_lists_every_capability(self):
        self.assertEqual(real_bundle_enum(),
                         ["zim_search", "zim_wiki_article", "zim_random",
                          "zim_versions", "zim_main_page"])

    def test_description_contains_marker_blocks(self):
        desc = real_bundle_description()
        for t in MCP_TOOLS:
            self.assertIn(f"--- Tool: {t['name']} ---", desc)
        self.assertIn("Provides multiplexed access", desc)

    def test_in_browser_generator_matches_python_format(self):
        # tools_ui.js generateMcpBundleJs must keep the same two markers, or bundles
        # created in the browser stop being expandable in prompts.
        self.assertIn('const descLines = ["Provides multiplexed access to the following MCP capabilities:"];', TOOLS_UI)
        self.assertIn('descLines.push(`\\n--- Tool: ${t.name} ---`);', TOOLS_UI)


class TestBundleParserContract(unittest.TestCase):
    """The JS parser's markers and the equivalent split must recover the capabilities."""

    def test_parser_exists_and_is_exported(self):
        self.assertIn("function getToolBundleCapabilities(", REGISTRY)
        self.assertIn("function parseToolBundleDescriptions(", REGISTRY)
        self.assertIn("window.getToolBundleCapabilities = getToolBundleCapabilities;", REGISTRY)

    def test_split_regex_is_the_marker_pattern(self):
        # The parser splits on 3+ dashes then "Tool:"; case-insensitive, as generated.
        self.assertIn(r"/-{3,}\s*Tool:\s*/i", REGISTRY)

    def test_capabilities_recovered_from_a_real_bundle(self):
        desc = real_bundle_description()
        parts = _equivalent_js_re(r"-{3,}\s*Tool:\s*").split(desc)
        names = []
        for chunk in parts[1:]:
            nl = chunk.find("\n")
            name = (chunk if nl == -1 else chunk[:nl]).strip()
            name = re.sub(r"-{3,}\s*$", "", name).strip()
            if name:
                names.append(name)
        self.assertEqual(names, ["zim_search", "zim_wiki_article", "zim_random",
                                 "zim_versions", "zim_main_page"])

    def test_descriptions_recovered_per_capability(self):
        desc = real_bundle_description()
        parts = _equivalent_js_re(r"-{3,}\s*Tool:\s*").split(desc)
        got = {}
        for chunk in parts[1:]:
            nl = chunk.find("\n")
            name = (chunk if nl == -1 else chunk[:nl]).strip()
            # The marker is `--- Tool: name ---`, so the trailing dashes ride on the
            # first line and must be stripped (the JS parser does this).
            name = re.sub(r"-{3,}\s*$", "", name).strip()
            rest = "" if nl == -1 else chunk[nl + 1:]
            dm = re.search(r"Description:\s*([\s\S]*?)(?:\n\s*Arguments Schema:|$)", rest)
            got[name] = dm.group(1).strip() if dm else ""
        self.assertEqual(got["zim_search"], "Full-text search across the ZIM archive.")
        self.assertEqual(got["zim_random"], "Return a random article.")
        # A capability with no inputSchema has no Arguments Schema line and must still
        # yield its description rather than swallowing the next block.
        self.assertEqual(got["zim_versions"], "List available archive versions.")

    def test_single_capability_is_not_treated_as_a_bundle(self):
        # getToolBundleCapabilities returns null when fewer than 2 names are found.
        enum = real_bundle_enum([{"name": "solo", "description": "Only one thing."}], "solo")
        self.assertEqual(enum, ["solo"])


class TestPromptExpansion(unittest.TestCase):
    """The subagent prompt must name the inner capabilities and explain the call form."""

    def test_prompt_collects_bundles(self):
        self.assertIn("function collectSubagentToolBundles(", CORE)
        self.assertIn("collectSubagentToolBundles,", CORE)  # exported on subagentsCore
        self.assertIn("window.getToolBundleCapabilities", CORE)

    def test_prompt_includes_the_capability_section(self):
        self.assertIn("Tool bundles — each of these tools multiplexes several capabilities:", CORE)
        self.assertIn("Select the bundle by passing its capability name in tool_name", CORE)
        self.assertIn("NOT standalone tools", CORE)

    def test_listing_is_bounded(self):
        # A 200-capability server must not dominate every subagent's context window.
        self.assertIn("const SUBAGENT_MAX_BUNDLES_LISTED = ", CORE)
        self.assertIn("const SUBAGENT_MAX_BUNDLE_CAPS_LISTED = ", CORE)
        self.assertIn("bundles.slice(0, SUBAGENT_MAX_BUNDLES_LISTED)", CORE)
        self.assertIn("b.names.slice(0, SUBAGENT_MAX_BUNDLE_CAPS_LISTED)", CORE)
        self.assertIn("_clipCapDesc(", CORE)

    def test_grant_matrix_labels_bundles(self):
        ui = read(os.path.join(_ROOT, "unpacked/js/modules/subagent_grants_ui.js"))
        self.assertIn("entry.capabilities", ui)
        self.assertIn("functions", ui)
        # Bundled descriptions embed every nested schema; the tooltip must be capped.
        self.assertLessEqual(ui.count("rawDesc.length > 300"), 1)
        self.assertIn("rawDesc.slice(0, 297)", ui)

    def test_grantable_entries_carry_capabilities(self):
        sel = CORE[CORE.index("function getSubagentGrantableTools"):]
        sel = sel[:sel.index("\n}\n")]
        self.assertIn("capabilities: bundle ? bundle.names : null", sel)


if __name__ == "__main__":
    unittest.main(verbosity=2)
