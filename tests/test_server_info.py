import os
import sys
import tempfile
import unittest
import json
import re
import asyncio

# Add repository root to path, and this tests dir (for sibling test imports
# such as test_server_webdav_api below; needed under `python3 -m unittest
# tests.…` as well as `python3 -m unittest discover -s tests`).
sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from server import create_app

# Reuse the hand-rolled ASGI caller (starlette.testclient requires httpx, which
# is not a dependency of this project).
from test_server_webdav_api import make_asgi_request


MCP_CFG = """
dynamic_servers:
  qmd:
    command: "true"
    args: []
    mount_path: "qmd"
    env:
      QMD_CONFIG: "/x.yml"
      QMD_XML: True
"""


class TestServerInfoAPI(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.root_path = self.temp_dir.name

        # WebDAV root
        self.webdav_dir = os.path.join(self.root_path, "webdav")
        os.makedirs(self.webdav_dir, exist_ok=True)

        # A real static dir => "unpacked"
        self.static_dir = os.path.join(self.root_path, "unpacked")
        os.makedirs(self.static_dir, exist_ok=True)

        # MCP config with a str + a bool env var
        self.mcp_cfg = os.path.join(self.root_path, "mcp.yml")
        with open(self.mcp_cfg, "w") as f:
            f.write(MCP_CFG)

    def tearDown(self):
        self.temp_dir.cleanup()

    def _info(self, **kwargs):
        app = create_app(webdav_dir=self.webdav_dir, static_dir=self.static_dir, **kwargs)
        return make_asgi_request(app, "/api/server/info")

    def test_server_info_reports_build_stamp(self):
        data = self._info().json()
        build = data["build"]
        self.assertEqual(set(build), {"rev", "date"})
        self.assertIsInstance(build["rev"], str)
        self.assertIsInstance(build["date"], str)
        self.assertRegex(build["date"], r"^\d{4}-\d{2}-\d{2}$")
        self.assertTrue(build["rev"] == "unknown" or re.match(r"^[0-9a-f]{7,40}$", build["rev"]))
        # A rev/date pair is safe: neither carries a filesystem path.
        self.assertNotIn("/", build["rev"])
        self.assertNotIn("/", build["date"])

    def test_server_info_reports_unpacked_and_webdav(self):
        resp = self._info()
        self.assertEqual(resp.status_code, 200)
        data = resp.json()
        self.assertEqual(data["apiVersion"], 1)
        self.assertTrue(data["served"])
        self.assertEqual(data["static_mode"], "unpacked")
        self.assertTrue(data["webdav"]["enabled"])
        self.assertEqual(data["webdav"]["mount_path"], "/webdav")

    def test_server_info_single_file_mode(self):
        app = create_app(
            webdav_dir=self.webdav_dir,
            static_dir=os.path.join(self.root_path, "nope", "missing"),
        )
        resp = make_asgi_request(app, "/api/server/info")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.json()["static_mode"], "single-file")

    def test_server_info_webdav_disabled_when_dir_missing(self):
        app = create_app(
            webdav_dir=os.path.join(self.root_path, "no-webdav"),
            static_dir=self.static_dir,
        )
        resp = make_asgi_request(app, "/api/server/info")
        self.assertEqual(resp.status_code, 200)
        data = resp.json()
        self.assertFalse(data["webdav"]["enabled"])
        self.assertIsNone(data["webdav"]["mount_path"])

    def test_server_info_advertises_mcp_servers(self):
        resp = self._info(stdio_mcp_cfg=self.mcp_cfg)
        self.assertEqual(resp.status_code, 200)
        servers = resp.json()["mcp_servers"]
        self.assertEqual(len(servers), 1)
        srv = servers[0]
        self.assertEqual(srv["name"], "qmd")
        self.assertEqual(srv["mount_path"], "qmd")
        self.assertEqual(srv["sse_path"], "/qmd/sse")
        self.assertEqual(srv["messages_path"], "/qmd/messages")
        self.assertEqual(srv["env_keys"], ["QMD_CONFIG", "QMD_XML"])
        self.assertEqual(srv["env_types"], {"QMD_CONFIG": "str", "QMD_XML": "bool"})

    def test_server_info_leaks_no_env_values_or_abs_paths(self):
        resp = self._info(stdio_mcp_cfg=self.mcp_cfg)
        body = resp.content.decode("utf-8")
        # Env values are redacted...
        self.assertNotIn("/x.yml", body)
        # ...and so is anything absolute (webdav dir, static dir, temp root).
        self.assertNotIn(self.root_path, body)
        self.assertNotIn(self.webdav_dir, body)
        self.assertNotIn(self.static_dir, body)
        self.assertNotIn(self.mcp_cfg, body)

    def test_server_info_no_mcp_config(self):
        resp = self._info()
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.json()["mcp_servers"], [])

    def test_server_info_single_mcp_command(self):
        app = create_app(
            webdav_dir=self.webdav_dir,
            static_dir=self.static_dir,
            mcp_command=["true"],
        )
        resp = make_asgi_request(app, "/api/server/info")
        self.assertEqual(resp.status_code, 200)
        servers = resp.json()["mcp_servers"]
        self.assertEqual(len(servers), 1)
        self.assertEqual(servers[0]["sse_path"], "/mcp/sse")
        self.assertEqual(servers[0]["env_keys"], [])

    def test_server_info_is_json(self):
        resp = self._info()
        self.assertIn("application/json", resp.headers.get("content-type", ""))
        # Body must round-trip as JSON.
        self.assertIsInstance(json.loads(resp.content.decode("utf-8")), dict)

    def test_dynamic_restart_route_is_small_and_redacted(self):
        app = create_app(
            webdav_dir=self.webdav_dir, static_dir=self.static_dir,
            stdio_mcp_cfg=self.mcp_cfg,
        )
        resp = make_asgi_request(app, "/qmd/restart", method="POST")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.json(), {"restarted": True, "generation": 1})
        body = resp.content.decode("utf-8")
        self.assertNotIn("/x.yml", body)
        self.assertNotIn(self.root_path, body)

    def test_single_command_restart_route(self):
        app = create_app(
            webdav_dir=self.webdav_dir, static_dir=self.static_dir,
            mcp_command=["true"],
        )
        resp = make_asgi_request(app, "/mcp/restart", method="POST")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.json(), {"restarted": True, "generation": 1})


if __name__ == "__main__":
    unittest.main()
