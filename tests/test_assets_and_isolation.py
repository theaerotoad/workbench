import json
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))
sys.path.insert(0, os.path.abspath(os.path.dirname(__file__)))

from server import create_app  # noqa: E402
from test_server_webdav_api import make_asgi_request  # noqa: E402

ISOLATION = ("cross-origin-opener-policy", "cross-origin-embedder-policy", "cross-origin-resource-policy")


class TestAssetsAndIsolation(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = self.tmp.name
        self.assets = os.path.join(root, "assets")
        self.jsutils = os.path.join(root, "jsutils")
        self.static = os.path.join(root, "static")
        self.webdav = os.path.join(root, "ws")
        for d in (self.assets, self.jsutils, self.static, self.webdav):
            os.makedirs(d, exist_ok=True)
        os.makedirs(os.path.join(self.assets, "libreoffice", "1.0.0", "wasm"))
        with open(os.path.join(self.assets, "libreoffice", "1.0.0", "wasm", "x.wasm"), "wb") as f:
            f.write(b"\x00asm\x01\x00\x00\x00")
        os.makedirs(os.path.join(self.assets, ".tmp", "abc"))
        with open(os.path.join(self.assets, ".tmp", "abc", "secret.txt"), "w") as f:
            f.write("nope")
        self.manifest = {
            "schema": 1,
            "packs": {"libreoffice": {"current": "1.0.0", "versions": {"1.0.0": {
                "dir": "libreoffice/1.0.0/",
                "entry": {"browserModule": "dist/browser.js", "worker": "dist/browser.worker.js", "wasmBase": "wasm/"}}}}},
        }
        with open(os.path.join(self.assets, "manifest.json"), "w") as f:
            json.dump(self.manifest, f)
        os.makedirs(os.path.join(self.jsutils, "office_engine"))
        with open(os.path.join(self.jsutils, "office_engine", "index.html"), "w") as f:
            f.write("<!doctype html><title>engine</title>")
        with open(os.path.join(self.jsutils, "hexdump.js"), "w") as f:
            f.write("const TOOL_META = {};")
        with open(os.path.join(self.static, "index.html"), "w") as f:
            f.write("<!doctype html><title>app</title>")
        self.app = self._make()

    def tearDown(self):
        self.tmp.cleanup()

    def _make(self, assets_dir=None):
        return create_app(webdav_dir=self.webdav, static_dir=self.static, jsutils_dir=self.jsutils,
                          assets_dir=assets_dir or self.assets)

    def assertIsolated(self, headers):
        for h in ISOLATION:
            self.assertIn(h, headers, f"missing {h}")
        self.assertEqual(headers["cross-origin-opener-policy"], "same-origin")
        self.assertEqual(headers["cross-origin-embedder-policy"], "require-corp")

    def assertNotIsolated(self, headers):
        self.assertNotIn("cross-origin-opener-policy", headers)
        self.assertNotIn("cross-origin-embedder-policy", headers)

    def test_api_assets_manifest(self):
        r = make_asgi_request(self.app, "/api/assets")
        self.assertEqual(r.status_code, 200)
        data = r.json()
        self.assertEqual(data["baseUrl"], "/assets/")
        self.assertEqual(data["packs"]["libreoffice"]["current"], "1.0.0")
        self.assertIn("no-cache", r.headers.get("cache-control", ""))

    def test_wasm_asset_headers(self):
        r = make_asgi_request(self.app, "/assets/libreoffice/1.0.0/wasm/x.wasm")
        self.assertEqual(r.status_code, 200)
        self.assertTrue(r.headers.get("content-type", "").startswith("application/wasm"))
        self.assertIsolated(r.headers)
        self.assertIn("immutable", r.headers.get("cache-control", ""))
        self.assertEqual(r.content, b"\x00asm\x01\x00\x00\x00")

    def test_engine_page_isolated(self):
        r = make_asgi_request(self.app, "/jsutils/office_engine/index.html")
        self.assertEqual(r.status_code, 200)
        self.assertIsolated(r.headers)
        self.assertIn("no-cache", r.headers.get("cache-control", ""))
        r = make_asgi_request(self.app, "/jsutils/office_engine/")
        self.assertEqual(r.status_code, 200)
        self.assertIn(b"engine", r.content)
        self.assertIsolated(r.headers)

    def test_app_and_other_jsutils_not_isolated(self):
        r = make_asgi_request(self.app, "/")
        self.assertEqual(r.status_code, 200)
        self.assertNotIsolated(r.headers)
        r = make_asgi_request(self.app, "/jsutils/hexdump.js")
        self.assertEqual(r.status_code, 200)
        self.assertNotIsolated(r.headers)
        r = make_asgi_request(self.app, "/api/jsutils")
        self.assertNotIsolated(r.headers)
        names = [i["name"] for i in r.json()]
        self.assertEqual(names, ["hexdump.js"])

    def test_missing_manifest(self):
        empty = os.path.join(self.tmp.name, "empty_assets")
        os.makedirs(empty)
        app = self._make(assets_dir=empty)
        r = make_asgi_request(app, "/api/assets")
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.json()["packs"], {})
        self.assertEqual(r.json()["baseUrl"], "/assets/")

    def test_missing_assets_dir(self):
        app = self._make(assets_dir=os.path.join(self.tmp.name, "does_not_exist"))
        r = make_asgi_request(app, "/api/assets")
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.json()["packs"], {})

    def test_bad_manifest_500(self):
        with open(os.path.join(self.assets, "manifest.json"), "w") as f:
            f.write("{not json")
        r = make_asgi_request(self.app, "/api/assets")
        self.assertEqual(r.status_code, 500)

    def test_hidden_assets_404(self):
        r = make_asgi_request(self.app, "/assets/.tmp/abc/secret.txt")
        self.assertEqual(r.status_code, 404)
        r = make_asgi_request(self.app, "/assets/libreoffice/.hidden")
        self.assertEqual(r.status_code, 404)

    def test_env_var_assets_dir(self):
        old = os.environ.get("WORKBENCH_ASSETS_DIR")
        os.environ["WORKBENCH_ASSETS_DIR"] = self.assets
        try:
            app = create_app(webdav_dir=self.webdav, static_dir=self.static, jsutils_dir=self.jsutils)
            r = make_asgi_request(app, "/api/assets")
            self.assertEqual(r.json()["packs"]["libreoffice"]["current"], "1.0.0")
        finally:
            if old is None:
                os.environ.pop("WORKBENCH_ASSETS_DIR", None)
            else:
                os.environ["WORKBENCH_ASSETS_DIR"] = old


if __name__ == "__main__":
    unittest.main()
