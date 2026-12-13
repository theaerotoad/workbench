"""Regression tests for the generated MCP tool bundle source.

Tool bundles do NOT run on the page: worker.js evaluates them inside a Web Worker
(new Function + 'use strict', no DOM globals, self.location is a blob: URL). Any
reference to `window`/`document` inside the emitted source therefore throws a
ReferenceError the moment the tool is called ("Tool \\"x\\" failed: window is not
defined"), and a relative SSE URL cannot be resolved there either. So every URL the
bundle needs must be baked in absolute at creation time.
"""

import os
import re
import sys
import unittest

_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
sys.path.insert(0, _ROOT)

# Literal path (kept as a literal so file-loading sandboxes prefetch it).
TOOLS_UI = os.path.join(_ROOT, "unpacked/js/modules/tools_ui.js")


def read_tools_ui():
    with open(TOOLS_UI, "r", encoding="utf-8") as f:
        return f.read()


def read_generate_mcp_bundle_js():
    src = read_tools_ui()
    start = src.index("function generateMcpBundleJs")
    # The emitted template literal ends with the "`;\n}" sequence closing the return.
    end = src.index("\n`;\n}", start) + len("\n`;\n}")
    return src[start:end]


def emitted_template(fn_src):
    """Return only the template literal (the source handed to the browser tool)."""
    start = fn_src.index("return `")
    end = fn_src.rindex("`;")
    return fn_src[start:end]


class TestGeneratedBundleIsWorkerSafe(unittest.TestCase):
    def setUp(self):
        self.fn = read_generate_mcp_bundle_js()
        self.tpl = emitted_template(self.fn)

    def test_generator_extracted(self):
        self.assertIn("const TOOL_META = {", self.tpl)
        self.assertIn("async function handler(args, api)", self.tpl)

    def test_no_page_only_globals_in_emitted_source(self):
        # These exist on the page but not inside the tool Web Worker.
        for token in (r"\bwindow\b", r"\bdocument\b"):
            match = re.search(token, self.tpl)
            self.assertIsNone(
                match,
                "emitted bundle must not reference %s (tools run in a Web Worker); found %r"
                % (token, self.tpl[max(0, match.start() - 60):match.start() + 60] if match else ""),
            )

    def test_no_page_relative_location_in_emitted_source(self):
        # self.location inside the worker is a blob: URL, so page-relative
        # resolution would silently produce nonsense.
        self.assertIsNone(re.search(r"\blocation\.(href|origin)\b", self.tpl))

    def test_urls_are_baked_absolute(self):
        self.assertIn("const mcpUrl = ${JSON.stringify(sseUrlAbs)};", self.tpl)
        self.assertIn("const mcpOrigin = ${JSON.stringify(mcpOriginAbs)};", self.tpl)
        # The origin must come from the baked value, not be computed at call time.
        self.assertIn("targetUrl = mcpOrigin + targetUrl;", self.tpl)

    def test_generator_resolves_url_on_main_thread(self):
        self.assertIn("const sseUrlAbs = absoluteUrlFromPage(url);", self.fn)
        self.assertIn("new URL(sseUrlAbs).origin", self.fn)
        self.assertIn("function absoluteUrlFromPage(raw)", read_tools_ui())

    def test_env_overrides_use_settings_and_query_string(self):
        self.assertIn("api.getSetting(d.key)", self.tpl)
        self.assertIn("qp.set('env.' + d.key", self.tpl)
        self.assertIn("const ENV_DEFS = ${JSON.stringify(cleanEnvDefs)};", self.tpl)

    def test_boolean_default_is_tristate_select(self):
        # A plain boolean setting normalises its default to false and would silently
        # override a YAML 'True', so booleans must be emitted as a 3-way select.
        self.assertIn('"(server default)"', self.fn)
        self.assertIn("type: 'select'", self.fn)


if __name__ == "__main__":
    unittest.main()
