import asyncio
import json
import os
import stat
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))
sys.path.insert(0, os.path.abspath(os.path.dirname(__file__)))

from server import create_app  # noqa: E402
from test_office_convert import FAKE_SOFFICE  # noqa: E402

ISOLATION = ("cross-origin-opener-policy", "cross-origin-embedder-policy", "cross-origin-resource-policy")
HOST = "127.0.0.1:5050"


class Resp:
    def __init__(self, status, headers, body):
        self.status_code = status
        self.headers = headers
        self.content = body

    def json(self):
        return json.loads(self.content.decode("utf-8"))


def call(app, method, path, *, query="", headers=None, body=b""):
    """Minimal ASGI caller that sends a real request body (the shared helper cannot)."""
    hdrs = [(k.lower().encode("latin1"), v.encode("latin1")) for k, v in (headers or {}).items()]
    if not any(k == b"host" for k, _ in hdrs):
        hdrs.append((b"host", HOST.encode()))
    scope = {
        "type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": method,
        "scheme": "http", "path": path, "raw_path": path.encode("ascii"),
        "query_string": query.encode("ascii"), "headers": hdrs,
        "client": ("127.0.0.1", 12345), "server": ("127.0.0.1", 5050),
    }
    sent = {"done": False}

    async def receive():
        if not sent["done"]:
            sent["done"] = True
            return {"type": "http.request", "body": body, "more_body": False}
        await asyncio.sleep(0.01)
        return {"type": "http.disconnect"}

    out = {"status": None, "headers": {}, "body": []}

    async def send(message):
        if message["type"] == "http.response.start":
            out["status"] = message["status"]
            out["headers"] = {k.decode("latin1"): v.decode("latin1") for k, v in message.get("headers", [])}
        elif message["type"] == "http.response.body":
            out["body"].append(message.get("body", b""))

    asyncio.run(asyncio.wait_for(app(scope, receive, send), timeout=60))
    return Resp(out["status"], out["headers"], b"".join(out["body"]))


def post(app, filename, body=b"docx-bytes", headers=None, with_length=True):
    hdrs = {"content-type": "application/octet-stream"}
    if with_length:
        hdrs["content-length"] = str(len(body))
    hdrs.update(headers or {})
    return call(app, "POST", "/api/convert/office", query=f"filename={filename}", headers=hdrs, body=body)


@unittest.skipIf(os.name == "nt", "fake soffice is a POSIX script")
class TestOfficeRoutes(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = self.tmp.name
        self.webdav = os.path.join(root, "ws")
        self.static = os.path.join(root, "static")
        self.jsutils = os.path.join(root, "jsutils")
        for d in (self.webdav, self.static, self.jsutils):
            os.makedirs(d)
        with open(os.path.join(self.static, "index.html"), "w") as f:
            f.write("<!doctype html><title>app</title>")
        self.soffice = os.path.join(root, "soffice")
        with open(self.soffice, "w") as f:
            f.write(FAKE_SOFFICE.replace("{python}", sys.executable))
        os.chmod(self.soffice, os.stat(self.soffice).st_mode | stat.S_IEXEC | stat.S_IXUSR)
        self.app = self._make(self.soffice)
        self._old_mode = os.environ.get("FAKE_SOFFICE_MODE")
        os.environ["FAKE_SOFFICE_MODE"] = "ok"

    def tearDown(self):
        if self._old_mode is None:
            os.environ.pop("FAKE_SOFFICE_MODE", None)
        else:
            os.environ["FAKE_SOFFICE_MODE"] = self._old_mode
        self.tmp.cleanup()

    def _make(self, soffice_path, **kw):
        return create_app(webdav_dir=self.webdav, static_dir=self.static, jsutils_dir=self.jsutils,
                          soffice_path=soffice_path, **kw)

    def test_status_available(self):
        r = call(self.app, "GET", "/api/convert/office/status", headers={"host": HOST})
        self.assertEqual(r.status_code, 200)
        data = r.json()
        self.assertTrue(data["available"])
        self.assertEqual(data["path"], self.soffice)
        self.assertIn("LibreOffice 7.6.4.1", data["version"])
        self.assertEqual(data["maxBytes"], 400 * 1024 * 1024)
        self.assertEqual(data["timeoutSec"], 180)

    def test_status_unavailable_with_bad_path(self):
        app = self._make(os.path.join(self.tmp.name, "missing-soffice"))
        r = call(app, "GET", "/api/convert/office/status")
        self.assertEqual(r.status_code, 200)
        self.assertFalse(r.json()["available"])
        self.assertIsNone(r.json()["path"])

    def test_post_success(self):
        r = post(self.app, "report.docx")
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.headers.get("content-type"), "application/pdf")
        self.assertTrue(r.content.startswith(b"%PDF-"))

    def test_foreign_origin_rejected(self):
        r = post(self.app, "a.docx", headers={"origin": "https://evil.example"})
        self.assertEqual(r.status_code, 403)

    def test_cross_site_fetch_metadata_rejected(self):
        r = post(self.app, "a.docx", headers={"sec-fetch-site": "cross-site"})
        self.assertEqual(r.status_code, 403)

    def test_same_origin_and_no_origin_allowed(self):
        self.assertEqual(post(self.app, "a.docx").status_code, 200)
        self.assertEqual(post(self.app, "a.docx", headers={"origin": "http://127.0.0.1:5050"}).status_code, 200)
        self.assertEqual(post(self.app, "a.docx", headers={"origin": "http://localhost:5050"}).status_code, 403)

    def test_origin_guard_on_status(self):
        r = call(self.app, "GET", "/api/convert/office/status", headers={"origin": "https://evil.example", "host": HOST})
        self.assertEqual(r.status_code, 403)

    def test_extra_allowed_origin(self):
        app = self._make(self.soffice, office_allowed_origins=["https://tool.example"])
        self.assertEqual(post(app, "a.docx", headers={"origin": "https://tool.example"}).status_code, 200)
        self.assertEqual(post(app, "a.docx", headers={"origin": "https://evil.example"}).status_code, 403)

    def test_traversal_filename_rejected(self):
        self.assertEqual(post(self.app, "..%2F..%2Fetc%2Fpasswd.docx").status_code, 400)
        self.assertEqual(post(self.app, "a%2Fb.docx").status_code, 400)

    def test_bad_extension_rejected(self):
        self.assertEqual(post(self.app, "evil.exe").status_code, 400)

    def test_oversized_declared_length_rejected_before_body(self):
        app = self._make(self.soffice, max_office_mb=1)
        r = post(app, "a.docx", body=b"", headers={"content-length": str(2 * 1024 * 1024)}, with_length=False)
        self.assertEqual(r.status_code, 413)
        self.assertEqual(r.json()["code"], "too_large")

    def test_oversized_streamed_body_rejected(self):
        app = self._make(self.soffice, max_office_mb=1)
        r = post(app, "a.docx", body=b"x" * (1024 * 1024 + 10), with_length=False)
        self.assertEqual(r.status_code, 413)

    def test_no_soffice_returns_503_json(self):
        app = self._make(os.path.join(self.tmp.name, "missing"))
        r = post(app, "a.docx")
        self.assertEqual(r.status_code, 503)
        self.assertEqual(r.json()["code"], "unavailable")

    def test_conversion_failure_maps_to_500(self):
        os.environ["FAKE_SOFFICE_MODE"] = "nopdf"
        r = post(self.app, "a.docx")
        self.assertEqual(r.status_code, 500)
        self.assertEqual(r.json()["code"], "failed")
        self.assertIn("could not load document", r.json()["error"])

    def test_timeout_maps_to_504(self):
        app = self._make(self.soffice, office_timeout_s=1)
        os.environ["FAKE_SOFFICE_MODE"] = "sleep"
        r = post(app, "a.docx")
        self.assertEqual(r.status_code, 504)
        self.assertEqual(r.json()["code"], "timeout")

    def test_app_and_routes_not_isolated(self):
        r = call(self.app, "GET", "/")
        self.assertEqual(r.status_code, 200)
        for h in ISOLATION:
            self.assertNotIn(h, r.headers)
        r = post(self.app, "a.docx")
        for h in ISOLATION:
            self.assertNotIn(h, r.headers)

    def test_removed_engine_routes_gone(self):
        self.assertEqual(call(self.app, "GET", "/api/assets").status_code, 404)


if __name__ == "__main__":
    unittest.main()
