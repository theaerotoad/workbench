import os
import sys
import tempfile
import unittest

# Add repository root to path
sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from server import create_app

try:
    from starlette.testclient import TestClient
except (ImportError, RuntimeError):
    TestClient = None

from test_server_webdav_api import make_asgi_request


class TestKbAPI(unittest.TestCase):
    """Mirrors the skills-endpoint cases: index, file serving, traversal, disabled."""

    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.root_path = self.temp_dir.name
        self.kb_dir = os.path.join(self.root_path, "kbsrc")
        os.makedirs(self.kb_dir, exist_ok=True)

        # index: lowest order in the repo, own tab
        with open(os.path.join(self.kb_dir, "index.md"), "w") as f:
            f.write("---\ntitle: Overview\ntab: overview\norder: 5\nsummary: Start here\n---\n# Overview\n\nBody of the overview.\n")

        # webdav: same tab as workflows is *not* used here; distinct tab
        with open(os.path.join(self.kb_dir, "webdav.md"), "w") as f:
            f.write("---\ntitle: WebDAV\ntab: webdav\norder: 30\n---\n# WebDAV\n\nSee [browser support](./browser-support.md).\n")

        # no front matter -> slug-derived title/tab, default order 100
        with open(os.path.join(self.kb_dir, "misc_notes.md"), "w") as f:
            f.write("# Misc Notes\n\nNo front matter here.\n")

        # non-markdown must be excluded from the index
        with open(os.path.join(self.kb_dir, "notdoc.txt"), "w") as f:
            f.write("not a doc\n")

        # a subdirectory must not be listed either (only flat kb/*.md)
        os.makedirs(os.path.join(self.kb_dir, "sub"), exist_ok=True)
        with open(os.path.join(self.kb_dir, "sub", "nested.md"), "w") as f:
            f.write("# Nested\n")

        # sibling file used as the traversal target
        with open(os.path.join(self.root_path, "secret.md"), "w") as f:
            f.write("outside the kb root\n")

        self.app = create_app(webdav_dir=self.root_path, kb_dir=self.kb_dir)
        self.client = TestClient(self.app) if TestClient else None

    def tearDown(self):
        self.temp_dir.cleanup()

    def _get(self, path, app=None, client=None):
        target_client = client if client is not None else self.client
        target_app = app if app is not None else self.app
        if target_client:
            return target_client.get(path)
        parts = path.split("?", 1)
        return make_asgi_request(target_app, parts[0], query_string=parts[1] if len(parts) > 1 else "")

    # --- index ------------------------------------------------------------

    def test_kb_listing(self):
        res = self._get("/api/kb")
        self.assertEqual(res.status_code, 200)
        data = res.json()
        self.assertTrue(data["enabled"])

        by_slug = {d["slug"]: d for d in data["docs"]}
        self.assertEqual(set(by_slug), {"index", "webdav", "misc_notes"})

        self.assertEqual(by_slug["index"]["title"], "Overview")
        self.assertEqual(by_slug["index"]["tab"], "overview")
        self.assertEqual(by_slug["index"]["order"], 5)
        self.assertEqual(by_slug["index"]["summary"], "Start here")
        self.assertEqual(by_slug["index"]["path"], "index.md")
        self.assertIsInstance(by_slug["index"]["updated"], int)

        # No front matter -> derived title/tab + default order.
        self.assertEqual(by_slug["misc_notes"]["title"], "misc_notes")
        self.assertEqual(by_slug["misc_notes"]["tab"], "misc_notes")
        self.assertEqual(by_slug["misc_notes"]["order"], 100)
        self.assertEqual(by_slug["misc_notes"]["summary"], "")

        # Sorted by (order, title).
        self.assertEqual([d["slug"] for d in data["docs"]], ["index", "webdav", "misc_notes"])

    def test_kb_index_has_no_bodies(self):
        """The index stays cheap: metadata only, never the markdown text."""
        data = self._get("/api/kb").json()
        for doc in data["docs"]:
            self.assertNotIn("body", doc)

    # --- file serving -----------------------------------------------------

    def test_kb_file_serves_content(self):
        res = self._get("/api/kb/file?path=index.md")
        self.assertEqual(res.status_code, 200)
        self.assertIn("text/plain", res.headers.get("content-type", ""))
        self.assertIn("Body of the overview.", res.content.decode("utf-8"))

    def test_kb_file_with_urlencoded_path(self):
        res = self._get("/api/kb/file?path=webdav.md")
        self.assertEqual(res.status_code, 200)
        self.assertIn("./browser-support.md", res.content.decode("utf-8"))

    def test_kb_file_serves_frontmatter_verbatim(self):
        """The client parses front matter, so the server must not strip it."""
        res = self._get("/api/kb/file?path=index.md")
        self.assertTrue(res.content.decode("utf-8").lstrip().startswith("---"))

    # --- traversal / errors ----------------------------------------------

    def test_kb_file_traversal_forbidden(self):
        for q in (
            "../../server.py",
            "../../../etc/passwd",
            "../secret.md",
            "sub/../../secret.md",
            "..%2Fsecret.md",
        ):
            res = self._get("/api/kb/file?path=" + q)
            self.assertEqual(res.status_code, 403, f"path={q!r} -> {res.status_code}")

    def test_kb_file_not_found(self):
        res = self._get("/api/kb/file?path=nope.md")
        self.assertEqual(res.status_code, 404)

    def test_kb_file_missing_path_param(self):
        res = self._get("/api/kb/file")
        self.assertEqual(res.status_code, 400)

    def test_kb_file_rejects_directory(self):
        res = self._get("/api/kb/file?path=sub")
        self.assertEqual(res.status_code, 404)

    # --- disabled ---------------------------------------------------------

    def test_kb_disabled_without_dir(self):
        app = create_app(webdav_dir=self.root_path, kb_dir=None)
        client = TestClient(app) if TestClient else None
        res = self._get("/api/kb", app=app, client=client)
        self.assertEqual(res.status_code, 200)
        data = res.json()
        self.assertFalse(data["enabled"])
        self.assertEqual(data["docs"], [])

        res2 = self._get("/api/kb/file?path=index.md", app=app, client=client)
        self.assertEqual(res2.status_code, 404)

    def test_kb_missing_directory_is_reported_not_fatal(self):
        missing = os.path.join(self.root_path, "does_not_exist")
        app = create_app(webdav_dir=self.root_path, kb_dir=missing)
        client = TestClient(app) if TestClient else None
        res = self._get("/api/kb", app=app, client=client)
        self.assertEqual(res.status_code, 200)
        data = res.json()
        self.assertTrue(data["enabled"])
        self.assertEqual(data["docs"], [])
        self.assertIn("error", data)

    # --- server info flag -------------------------------------------------

    def test_server_info_reports_kb_enabled(self):
        res = self._get("/api/server/info")
        self.assertEqual(res.status_code, 200)
        self.assertTrue(res.json()["kb"]["enabled"])

    def test_server_info_reports_kb_disabled(self):
        app = create_app(webdav_dir=self.root_path, kb_dir=None)
        client = TestClient(app) if TestClient else None
        res = self._get("/api/server/info", app=app, client=client)
        self.assertEqual(res.status_code, 200)
        self.assertFalse(res.json()["kb"]["enabled"])


class TestKbBuildInlining(unittest.TestCase):
    """build_esbuild.inline_kb_docs: front matter, ordering, escaping, no-op."""

    def setUp(self):
        import importlib
        self.build = importlib.import_module("build_esbuild")
        self.temp_dir = tempfile.TemporaryDirectory()
        self.kb_dir = self.temp_dir.name

    def tearDown(self):
        self.temp_dir.cleanup()

    def _write(self, name, text):
        with open(os.path.join(self.kb_dir, name), "w") as f:
            f.write(text)

    def test_parses_frontmatter_and_strips_body(self):
        self._write("a.md", "---\ntitle: Alpha\ntab: guide\norder: 20\nsummary: First\n---\n# Alpha\n\nHello </script> world.\n")
        docs = self.build.collect_kb_docs(self.kb_dir)
        self.assertEqual(len(docs), 1)
        d = docs[0]
        self.assertEqual(d["slug"], "a")
        self.assertEqual(d["title"], "Alpha")
        self.assertEqual(d["tab"], "guide")
        self.assertEqual(d["order"], 20)
        self.assertEqual(d["summary"], "First")
        self.assertEqual(d["path"], "a.md")
        # Front matter stripped from the body, content preserved verbatim.
        self.assertFalse(d["body"].startswith("---"))
        self.assertIn("Hello </script> world.", d["body"])

    def test_ordering_is_stable_and_ascending(self):
        self._write("z.md", "---\ntitle: Z\norder: 9\n---\nbody")
        self._write("a.md", "---\ntitle: A\norder: 1\n---\nbody")
        self._write("m.md", "no front matter")
        docs = self.build.collect_kb_docs(self.kb_dir)
        self.assertEqual([d["slug"] for d in docs], ["a", "z", "m"])

    def test_bad_order_value_falls_back(self):
        self._write("a.md", "---\norder: not-a-number\n---\nbody")
        docs = self.build.collect_kb_docs(self.kb_dir)
        self.assertEqual(docs[0]["order"], 100)

    def test_inline_emits_escaped_json_block(self):
        self._write("a.md", "---\ntitle: Alpha\n---\n<script>alert(1)</script> and </script>")
        html = "<html><body><p>x</p></body></html>"
        out = self.build.inline_kb_docs(html, self.kb_dir)
        self.assertIn('<script id="kb-embedded" type="application/json">', out)
        # Exactly one closing </script> beyond the opening tag: the payload's own
        # occurrences must be escaped so the tag can never be closed early.
        payload_start = out.index('type="application/json">') + len('type="application/json">')
        payload = out[payload_start:out.index("</script>", payload_start)]
        self.assertNotIn("</script", payload)
        self.assertIn("<\\/script", payload)

    def test_inline_payload_is_valid_json(self):
        import json
        self._write("a.md", "---\ntitle: Alpha\n---\nBody with \"quotes\" and \\<html>.")
        out = self.build.inline_kb_docs("<body></body>", self.kb_dir)
        start = out.index('type="application/json">') + len('type="application/json">')
        raw = out[start:out.index("</script>", start)]
        data = json.loads(raw.replace("<\\/", "</"))
        self.assertEqual(data["generatedFrom"], "kb/")
        self.assertEqual(data["docs"][0]["title"], "Alpha")
        self.assertIn('Body with "quotes"', data["docs"][0]["body"])

    def test_missing_kb_dir_is_a_silent_noop(self):
        html = "<html><body></body></html>"
        missing = os.path.join(self.temp_dir.name, "nope")
        self.assertEqual(self.build.collect_kb_docs(missing), [])
        self.assertEqual(self.build.inline_kb_docs(html, missing), html)

    def test_oversized_doc_is_skipped(self):
        self._write("big.md", "x" * (self.build.MAX_KB_FILE_BYTES + 10))
        self._write("small.md", "---\ntitle: Small\n---\nok")
        docs = self.build.collect_kb_docs(self.kb_dir)
        self.assertEqual([d["slug"] for d in docs], ["small"])


class TestBodyAnchorSplicing(unittest.TestCase):
    """Regression guard for the single-file build.

    The bundled JS contains a literal '</body>' (modules/viewer_host.js builds a
    viewer iframe srcdoc), so after step 2 inlines the bundle the FIRST '</body>'
    in the working string sits inside a JS template literal. Inserting the KB
    block there buried it inside <script type="module">, which made the browser
    end the bundle at the block's own </script> and paint ~1.7k lines of
    minified JS onto the page. These tests reproduce that without esbuild by
    feeding a fake bundle that contains '</body>'.
    """

    TEMPLATE = os.path.join(
        os.path.dirname(os.path.abspath(__file__)), "..", "unpacked", "index.template.html"
    )
    KB_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "kb")

    # A stand-in for esbuild's output: note the '</body>' inside a string literal.
    FAKE_BUNDLE = (
        "const srcdoc = `<!doctype html><html><body>viewer</body></html>`;\n"
        "function tail(){return 1}"
    )

    @staticmethod
    def _script_regions(doc):
        """Model the HTML5 script-data rule: a <script>'s content ends at the
        very next '</script'. Returns [(open_index, close_index), ...]."""
        scan, regions = 0, []
        while True:
            s = doc.find("<script", scan)
            if s < 0:
                break
            e = doc.find("</script", s)
            e = e if e >= 0 else len(doc)
            regions.append((s, e))
            scan = e + 1
        return regions

    def setUp(self):
        import importlib
        self.build = importlib.import_module("build_esbuild")
        self.temp_dir = tempfile.TemporaryDirectory()

    def tearDown(self):
        self.temp_dir.cleanup()

    def _write(self, name, text):
        with open(os.path.join(self.temp_dir.name, name), "w") as f:
            f.write(text)

    def _pipeline(self, template):
        """Steps 2 + 4 of build_with_esbuild, minus the esbuild subprocess."""
        html = self.build.reserve_body_anchor(template)
        html = self.build.splice_before_body(
            html, "<script type=\"module\">\n" + self.FAKE_BUNDLE + "\n</script>\n"
        )
        html = self.build.inline_kb_docs(html, self.KB_DIR)
        return self.build.drop_body_anchor(html)

    def test_anchor_reserves_the_documents_body_only(self):
        html = self.build.reserve_body_anchor(
            "<html><body><p>x</p></body></html>"
        )
        self.assertEqual(html.count(self.build.BODY_MARKER), 1)
        self.assertTrue(html.startswith("<html><body><p>x</p>" + self.build.BODY_MARKER))
        self.assertEqual(self.build.drop_body_anchor(html), "<html><body><p>x</p></body></html>")

    def test_anchor_survives_a_bundle_that_contains_body_close(self):
        out = self._pipeline("<html><head></head><body>\n<div id=app></div>\n</body>\n</html>")
        kb = out.find('<script id="kb-embedded"')
        self.assertGreater(kb, -1)
        trapped = any(s < kb < e for s, e in self._script_regions(out))
        self.assertFalse(trapped, "KB block landed inside another <script>")

    def test_bundle_text_is_not_poisoned_by_the_kb_block(self):
        out = self._pipeline("<html><body></body></html>")
        regions = dict(self._script_regions(out))
        mod = out.find('<script type="module">')
        self.assertIn(mod, regions)
        bundle_text = out[mod + len('<script type="module">\n'):regions[mod]]
        self.assertEqual(bundle_text, self.FAKE_BUNDLE + "\n")
        self.assertNotIn("kb-embedded", bundle_text)

    def test_generated_blocks_keep_script_order(self):
        out = self._pipeline("<html><body></body></html>")
        self.assertLess(out.find('<script type="module">'), out.find('<script id="kb-embedded"'))

    def test_marker_is_absent_from_the_output(self):
        out = self._pipeline("<html><body></body></html>")
        self.assertNotIn("ION-BODY-END", out)

    def test_kb_payload_parses_after_splicing(self):
        import json
        out = self._pipeline("<html><body></body></html>")
        tag = '<script id="kb-embedded" type="application/json">'
        start = out.index(tag) + len(tag)
        raw = out[start:out.index("</script>", start)]
        docs = json.loads(raw.replace("<\\/", "</"))["docs"]
        self.assertEqual(len(docs), 6)

    def test_html_comment_cannot_escape_the_script_state(self):
        """'<!--' in script data puts the element in HTML's escaped state, where
        </script> no longer terminates it and the rest of the page is swallowed."""
        self._write("c.md", "---\ntitle: C\n---\nbefore <!-- hidden --> after")
        out = self.build.inline_kb_docs("<html><body></body></html>", self.temp_dir.name)
        start = out.index('type="application/json">') + len('type="application/json">')
        raw = out[start:out.index("</script>", start)]
        self.assertNotIn("<!--", raw)

    def test_real_template_with_real_kb_and_a_hostile_bundle(self):
        """End-to-end over the checked-in template + kb/, sans esbuild."""
        if not os.path.exists(self.TEMPLATE):
            self.skipTest("index.template.html not available")
        with open(self.TEMPLATE, "r", encoding="utf-8") as f:
            out = self._pipeline(f.read())
        kb = out.find('<script id="kb-embedded"')
        self.assertGreater(kb, -1)
        self.assertFalse(
            any(s < kb < e for s, e in self._script_regions(out)),
            "KB block landed inside another <script>",
        )
        self.assertTrue(out.rstrip().endswith("</body>\n</html>"))


class TestViewerSrcdocEscaping(unittest.TestCase):
    """The viewer bootstrap srcdoc must not hand build_esbuild a real '</body>'."""

    SRC = os.path.join(
        os.path.dirname(os.path.abspath(__file__)), "..",
        "unpacked", "js", "modules", "viewer_host.js"
    )

    def test_no_unescaped_body_or_html_close_in_module(self):
        if not os.path.exists(self.SRC):
            self.skipTest("viewer_host.js not available")
        with open(self.SRC, "r", encoding="utf-8") as f:
            text = f.read()
        # Checked against the whole file, comments included: esbuild strips
        # comments when minifying, but a raw close tag in a comment is a
        # landmine waiting for the next build step that does not strip.
        self.assertNotIn("</body>", text)
        self.assertIn("<\\/body>", text)


class TestKbContent(unittest.TestCase):
    """The shipped kb/ folder must satisfy the authoring convention."""

    KB_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "kb")

    def test_docs_exist_and_have_frontmatter(self):
        import importlib
        build = importlib.import_module("build_esbuild")
        docs = build.collect_kb_docs(self.KB_DIR)
        self.assertGreaterEqual(len(docs), 5)
        for d in docs:
            self.assertTrue(d["title"], f"{d['path']} has no title")
            self.assertTrue(d["tab"], f"{d['path']} has no tab")
            self.assertTrue(d["body"], f"{d['path']} has no body")

    def test_cross_reference_links_resolve(self):
        """Every relative ./x.md link must point at a real kb doc."""
        import re
        import importlib
        build = importlib.import_module("build_esbuild")
        docs = build.collect_kb_docs(self.KB_DIR)
        slugs = {d["slug"] for d in docs}
        link_re = re.compile(r"\[[^\]]*\]\((\./[a-z0-9_-]+\.md)(?:#[^)]*)?\)")
        for d in docs:
            for target in link_re.findall(d["body"]):
                ref = target[2:-3]
                self.assertIn(ref, slugs, f"{d['path']} links to missing {target}")

    def test_orders_are_unique_per_tab(self):
        import importlib
        build = importlib.import_module("build_esbuild")
        seen = {}
        for d in build.collect_kb_docs(self.KB_DIR):
            key = (d["tab"], d["order"])
            self.assertNotIn(key, seen, f"{d['path']} reuses order {d['order']} in tab {d['tab']}")
            seen[key] = d["path"]


if __name__ == "__main__":
    unittest.main()
