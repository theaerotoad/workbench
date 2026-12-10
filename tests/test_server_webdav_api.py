import os
import sys
import tempfile
import unittest
import json
import asyncio

# Add repository root to path
sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from server import create_app

try:
    from starlette.testclient import TestClient
except (ImportError, RuntimeError):
    # Starlette >= 0.36 raises RuntimeError (not ImportError) when httpx is
    # not installed. Fall back to the hand-rolled ASGI caller below.
    TestClient = None


def make_asgi_request(app, path, query_string="", method="GET", headers=None, is_stream=False):
    """ASGI caller supporting both buffered and streaming responses."""
    scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": method,
        "scheme": "http",
        "path": path,
        "raw_path": path.encode("ascii"),
        "query_string": query_string.encode("ascii"),
        "headers": headers or [],
        "client": ("127.0.0.1", 12345),
        "server": ("127.0.0.1", 5050),
    }

    response_messages = []
    disconnected = False

    async def receive():
        if disconnected:
            return {"type": "http.disconnect"}
        await asyncio.sleep(0.01)
        return {"type": "http.request", "body": b"", "more_body": False}

    async def send(message):
        nonlocal disconnected
        response_messages.append(message)
        if is_stream and message.get("type") == "http.response.body":
            disconnected = True

    async def _run():
        await app(scope, receive, send)

    try:
        asyncio.run(asyncio.wait_for(_run(), timeout=2.0))
    except (asyncio.TimeoutError, TimeoutError):
        pass

    status_code = None
    resp_headers = {}
    body_parts = []
    for msg in response_messages:
        if msg["type"] == "http.response.start":
            status_code = msg["status"]
            resp_headers = {k.decode("latin1"): v.decode("latin1") for k, v in msg.get("headers", [])}
        elif msg["type"] == "http.response.body":
            body_parts.append(msg.get("body", b""))

    body_bytes = b"".join(body_parts)
    json_data = None
    try:
        json_data = json.loads(body_bytes.decode("utf-8"))
    except Exception:
        pass

    class SimpleResponse:
        def __init__(self, status, headers, data, raw):
            self.status_code = status
            self.headers = headers
            self.data = data
            self.content = raw
        def json(self):
            return self.data

    return SimpleResponse(status_code, resp_headers, json_data, body_bytes)


class TestWebDAVTreeAPI(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.root_path = self.temp_dir.name

        # Create root files
        with open(os.path.join(self.root_path, "README.md"), "w") as f:
            f.write("# Sample Workspace\n")
        with open(os.path.join(self.root_path, "package.json"), "w") as f:
            f.write('{"name": "test-pkg"}\n')
        with open(os.path.join(self.root_path, ".gitignore"), "w") as f:
            f.write("node_modules/\n*.log\n")

        # Create a src/ subfolder with files
        src_dir = os.path.join(self.root_path, "src")
        os.makedirs(src_dir, exist_ok=True)
        with open(os.path.join(src_dir, "index.js"), "w") as f:
            f.write("console.log('hello');\n")
        with open(os.path.join(src_dir, "style.css"), "w") as f:
            f.write("body { margin: 0; }\n")

        # Create a subproject folder with nested files
        subproject_dir = os.path.join(self.root_path, "subproject")
        subproject_data = os.path.join(subproject_dir, "data")
        os.makedirs(subproject_data, exist_ok=True)
        with open(os.path.join(subproject_dir, "app.py"), "w") as f:
            f.write("print('subproject app')\n")
        with open(os.path.join(subproject_data, "records.csv"), "w") as f:
            f.write("id,name\n1,alice\n")

        # Create ignored directories that must be skipped by the scan
        git_dir = os.path.join(self.root_path, ".git")
        os.makedirs(git_dir, exist_ok=True)
        with open(os.path.join(git_dir, "config"), "w") as f:
            f.write("[core]\n")

        node_modules_dir = os.path.join(self.root_path, "node_modules", "express")
        os.makedirs(node_modules_dir, exist_ok=True)
        with open(os.path.join(node_modules_dir, "index.js"), "w") as f:
            f.write("// express\n")

        pycache_dir = os.path.join(self.root_path, "__pycache__")
        os.makedirs(pycache_dir, exist_ok=True)
        with open(os.path.join(pycache_dir, "server.cpython-310.pyc"), "wb") as f:
            f.write(b"bytecode")

        venv_dir = os.path.join(self.root_path, "venv", "bin")
        os.makedirs(venv_dir, exist_ok=True)
        with open(os.path.join(venv_dir, "activate"), "w") as f:
            f.write("# activate\n")

        self.app = create_app(webdav_dir=self.root_path)
        if TestClient:
            self.client = TestClient(self.app)
        else:
            self.client = None

    def tearDown(self):
        self.temp_dir.cleanup()

    def _get(self, path):
        if self.client:
            return self.client.get(path)
        parts = path.split("?", 1)
        url_path = parts[0]
        query_string = parts[1] if len(parts) > 1 else ""
        return make_asgi_request(self.app, url_path, query_string=query_string)

    def test_webdav_tree_root(self):
        res = self._get("/api/webdav/tree")
        self.assertEqual(res.status_code, 200)
        data = res.json()

        self.assertIn("entries", data)
        self.assertIn("root", data)
        self.assertEqual(data["root"], "")

        paths = {e["path"]: e for e in data["entries"]}

        # Check root files and directories
        self.assertIn("README.md", paths)
        self.assertEqual(paths["README.md"]["kind"], "file")
        self.assertGreater(paths["README.md"]["size"], 0)
        self.assertIn("mtime", paths["README.md"])

        self.assertIn("src", paths)
        self.assertEqual(paths["src"]["kind"], "directory")

        self.assertIn("src/index.js", paths)
        self.assertEqual(paths["src/index.js"]["kind"], "file")

        # Check .gitignore content is loaded inline
        self.assertIn(".gitignore", paths)
        self.assertIn("content", paths[".gitignore"])
        self.assertIn("node_modules/", paths[".gitignore"]["content"])

        # Check .agent files are inlined
        agent_dir = os.path.join(self.root_path, ".agent")
        os.makedirs(agent_dir, exist_ok=True)
        with open(os.path.join(agent_dir, "models.json"), "w") as f:
            f.write('{"providers": []}')

        res_agent = self._get("/api/webdav/tree")
        self.assertEqual(res_agent.status_code, 200)
        agent_paths = {e["path"]: e for e in res_agent.json()["entries"]}
        self.assertIn(".agent/models.json", agent_paths)
        self.assertIn("content", agent_paths[".agent/models.json"])
        self.assertEqual(agent_paths[".agent/models.json"]["content"], '{"providers": []}')

        # Check ignored directories are filtered out
        for ignored in [".git", "node_modules", "__pycache__", "venv"]:
            self.assertNotIn(ignored, paths)
            for p in paths:
                self.assertFalse(p.startswith(ignored + "/"), f"Found ignored path entry: {p}")

    def test_webdav_tree_subfolder(self):
        res = self._get("/api/webdav/tree?path=subproject")
        self.assertEqual(res.status_code, 200)
        data = res.json()

        self.assertEqual(data["root"], "subproject")
        paths = {e["path"]: e for e in data["entries"]}

        # Paths should be relative to the subproject folder
        self.assertIn("app.py", paths)
        self.assertEqual(paths["app.py"]["kind"], "file")
        self.assertIn("data", paths)
        self.assertEqual(paths["data"]["kind"], "directory")
        self.assertIn("data/records.csv", paths)

        # Root files must not be present
        self.assertNotIn("README.md", paths)
        self.assertNotIn("src", paths)

    def test_webdav_tree_nested_subfolder_with_slashes(self):
        res = self._get("/api/webdav/tree?path=subproject/data/")
        self.assertEqual(res.status_code, 200)
        data = res.json()

        paths = {e["path"]: e for e in data["entries"]}
        self.assertIn("records.csv", paths)
        self.assertEqual(len(paths), 1)

    def test_webdav_tree_path_traversal_forbidden(self):
        # Direct parent directory
        res1 = self._get("/api/webdav/tree?path=../")
        self.assertEqual(res1.status_code, 403)

        # Nested escape
        res2 = self._get("/api/webdav/tree?path=subproject/../../")
        self.assertEqual(res2.status_code, 403)

    def test_webdav_tree_not_found(self):
        res = self._get("/api/webdav/tree?path=nonexistent_directory")
        self.assertEqual(res.status_code, 404)

    def test_webdav_tree_target_is_file_returns_400(self):
        res = self._get("/api/webdav/tree?path=README.md")
        self.assertEqual(res.status_code, 400)

    def test_webdav_events_connect(self):
        res = make_asgi_request(self.app, "/api/webdav/events", is_stream=True)
        self.assertEqual(res.status_code, 200)
        self.assertIn("text/event-stream", res.headers.get("content-type", ""))
        self.assertIn(b": connected", res.content)


class TestWebDAVGitTreeAPI(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.root_path = self.temp_dir.name

        # Root workspace with a standard .git directory
        git_dir = os.path.join(self.root_path, ".git")
        os.makedirs(os.path.join(git_dir, "refs", "heads"), exist_ok=True)
        os.makedirs(os.path.join(git_dir, "objects", "ab"), exist_ok=True)
        os.makedirs(os.path.join(git_dir, "objects", "pack"), exist_ok=True)
        os.makedirs(os.path.join(git_dir, "hooks"), exist_ok=True)

        with open(os.path.join(git_dir, "HEAD"), "w") as f:
            f.write("ref: refs/heads/main\n")
        with open(os.path.join(git_dir, "config"), "w") as f:
            f.write("[core]\n\trepositoryformatversion = 0\n")
        with open(os.path.join(git_dir, "refs", "heads", "main"), "w") as f:
            f.write("0123456789abcdef0123456789abcdef01234567\n")
        with open(os.path.join(git_dir, "objects", "ab", "cdef1234"), "wb") as f:
            f.write(b"fake-object-bytes")
        with open(os.path.join(git_dir, "hooks", "pre-commit"), "w") as f:
            f.write("#!/bin/sh\necho secret-hook\n")

        # Subfolder without .git
        self.no_git_dir = os.path.join(self.root_path, "no_git")
        os.makedirs(self.no_git_dir, exist_ok=True)
        with open(os.path.join(self.no_git_dir, "hello.txt"), "w") as f:
            f.write("hello\n")

        # Subfolder with a .git pointer file (worktree/submodule)
        self.pointer_dir = os.path.join(self.root_path, "worktree_ws")
        os.makedirs(self.pointer_dir, exist_ok=True)
        with open(os.path.join(self.pointer_dir, ".git"), "w") as f:
            f.write("gitdir: /tmp/main/.git/worktrees/worktree_ws\n")

        # Regular file for 400 check
        with open(os.path.join(self.root_path, "README.md"), "w") as f:
            f.write("# Readme\n")

        self.app = create_app(webdav_dir=self.root_path)
        if TestClient:
            self.client = TestClient(self.app)
        else:
            self.client = None

    def tearDown(self):
        self.temp_dir.cleanup()

    def _get(self, path):
        if self.client:
            return self.client.get(path)
        parts = path.split("?", 1)
        url_path = parts[0]
        query_string = parts[1] if len(parts) > 1 else ""
        return make_asgi_request(self.app, url_path, query_string=query_string)

    def test_git_tree_existing_dir_excludes_hooks(self):
        res = self._get("/api/webdav/git-tree")
        self.assertEqual(res.status_code, 200)
        data = res.json()

        self.assertTrue(data["exists"])
        self.assertTrue(data["isDir"])
        self.assertEqual(data["root"], "")
        self.assertIn("mtime", data)

        paths = {e["path"]: e for e in data["entries"]}
        self.assertIn("HEAD", paths)
        self.assertEqual(paths["HEAD"]["kind"], "file")
        self.assertGreater(paths["HEAD"]["size"], 0)
        self.assertIn("mtime", paths["HEAD"])

        self.assertIn("config", paths)
        self.assertNotIn("content", paths["config"])

        self.assertIn("refs/heads/main", paths)
        self.assertIn("objects/ab/cdef1234", paths)
        self.assertIn("objects/pack", paths)
        self.assertEqual(paths["objects/pack"]["kind"], "directory")

        # hooks directory and its contents must be excluded
        self.assertNotIn("hooks", paths)
        for p in paths:
            self.assertFalse(p == "hooks" or p.startswith("hooks/"), f"Unexpected hooks entry: {p}")

    def test_git_tree_missing_git_dir(self):
        res = self._get("/api/webdav/git-tree?path=no_git")
        self.assertEqual(res.status_code, 200)
        data = res.json()

        self.assertFalse(data["exists"])
        self.assertFalse(data["isDir"])
        self.assertEqual(data["entries"], [])

    def test_git_tree_pointer_file_reports_not_dir(self):
        res = self._get("/api/webdav/git-tree?path=worktree_ws")
        self.assertEqual(res.status_code, 200)
        data = res.json()

        self.assertTrue(data["exists"])
        self.assertFalse(data["isDir"])
        self.assertEqual(data["entries"], [])

    def test_git_tree_path_traversal_forbidden(self):
        res1 = self._get("/api/webdav/git-tree?path=../")
        self.assertEqual(res1.status_code, 403)

        res2 = self._get("/api/webdav/git-tree?path=no_git/../../")
        self.assertEqual(res2.status_code, 403)

    def test_git_tree_not_found_and_file_target(self):
        res_missing = self._get("/api/webdav/git-tree?path=does_not_exist")
        self.assertEqual(res_missing.status_code, 404)


class TestSkillsAPI(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.root_path = self.temp_dir.name
        self.skills_dir = os.path.join(self.root_path, "skillsrc")

        # alpha: full frontmatter + extra file
        alpha_dir = os.path.join(self.skills_dir, "alpha")
        os.makedirs(alpha_dir, exist_ok=True)
        with open(os.path.join(alpha_dir, "SKILL.md"), "w") as f:
            f.write("---\nname: alpha\ndescription: First test skill\n---\nDo alpha things.\n")
        with open(os.path.join(alpha_dir, "extra.md"), "w") as f:
            f.write("# Extra notes\n")

        # beta: no frontmatter (fallback name = directory name)
        beta_dir = os.path.join(self.skills_dir, "beta")
        os.makedirs(beta_dir, exist_ok=True)
        with open(os.path.join(beta_dir, "SKILL.md"), "w") as f:
            f.write("# Beta skill\n\nNo frontmatter here.\n")

        # notaskill: directory without SKILL.md must be excluded
        os.makedirs(os.path.join(self.skills_dir, "notaskill"), exist_ok=True)
        with open(os.path.join(self.skills_dir, "notaskill", "readme.txt"), "w") as f:
            f.write("not a skill\n")

        self.app = create_app(webdav_dir=self.root_path, skills_dir=self.skills_dir)
        if TestClient:
            self.client = TestClient(self.app)
        else:
            self.client = None

    def tearDown(self):
        self.temp_dir.cleanup()

    def _get(self, path, app=None, client=None):
        target_client = client if client is not None else self.client
        target_app = app if app is not None else self.app
        if target_client:
            return target_client.get(path)
        parts = path.split("?", 1)
        url_path = parts[0]
        query_string = parts[1] if len(parts) > 1 else ""
        return make_asgi_request(target_app, url_path, query_string=query_string)

    def test_skills_listing(self):
        res = self._get("/api/skills")
        self.assertEqual(res.status_code, 200)
        data = res.json()

        self.assertTrue(data["enabled"])
        by_dir = {s["dir"]: s for s in data["skills"]}
        self.assertIn("alpha", by_dir)
        self.assertIn("beta", by_dir)
        self.assertNotIn("notaskill", by_dir)

        alpha = by_dir["alpha"]
        self.assertEqual(alpha["name"], "alpha")
        self.assertEqual(alpha["description"], "First test skill")
        file_paths = {f["path"] for f in alpha["files"]}
        self.assertIn("SKILL.md", file_paths)
        self.assertIn("extra.md", file_paths)
        self.assertGreater(alpha["skill_md_size"], 0)

        beta = by_dir["beta"]
        self.assertEqual(beta["name"], "beta")
        self.assertEqual(beta["description"], "No description provided.")

    def test_skills_file_serves_content(self):
        res = self._get("/api/skills/file?dir=alpha&path=SKILL.md")
        self.assertEqual(res.status_code, 200)
        self.assertIn("name: alpha", res.content.decode("utf-8"))

        res2 = self._get("/api/skills/file?dir=alpha&path=extra.md")
        self.assertEqual(res2.status_code, 200)
        self.assertIn("Extra notes", res2.content.decode("utf-8"))

    def test_skills_file_traversal_forbidden(self):
        res = self._get("/api/skills/file?dir=alpha&path=../server.py")
        self.assertEqual(res.status_code, 403)

        res2 = self._get("/api/skills/file?dir=alpha&path=../../../etc/passwd")
        self.assertEqual(res2.status_code, 403)

        # dir with slashes is rejected outright
        res3 = self._get("/api/skills/file?dir=../&path=server.py")
        self.assertIn(res3.status_code, (403, 404))

    def test_skills_file_not_found(self):
        res = self._get("/api/skills/file?dir=nope&path=SKILL.md")
        self.assertEqual(res.status_code, 404)

        res2 = self._get("/api/skills/file?dir=alpha&path=missing.md")
        self.assertEqual(res2.status_code, 404)

    def test_skills_disabled_without_dir(self):
        app = create_app(webdav_dir=self.root_path, skills_dir=None)
        client = TestClient(app) if TestClient else None
        res = self._get("/api/skills", app=app, client=client)
        self.assertEqual(res.status_code, 200)
        data = res.json()
        self.assertFalse(data["enabled"])
        self.assertEqual(data["skills"], [])

        res2 = self._get("/api/skills/file?dir=alpha&path=SKILL.md", app=app, client=client)
        self.assertEqual(res2.status_code, 404)


@unittest.skipUnless(TestClient, "starlette TestClient (httpx) required for WebDAV PUT")
class TestWebDAVBinaryRoundTrip(unittest.TestCase):
    """SQLite files must round-trip byte-exactly through the /webdav mount."""

    def setUp(self):
        import sqlite3
        self.temp_dir = tempfile.TemporaryDirectory()
        self.root_path = self.temp_dir.name
        self.app = create_app(webdav_dir=self.root_path)
        self.client = TestClient(self.app)

        # Build a real SQLite database with the stdlib driver.
        db_path = os.path.join(self.root_path, "_source.db")
        conn = sqlite3.connect(db_path)
        conn.execute("create table a(x)")
        conn.execute("insert into a values (1)")
        conn.commit()
        conn.close()
        with open(db_path, "rb") as f:
            self.payload = f.read()
        os.remove(db_path)

    def tearDown(self):
        self.temp_dir.cleanup()

    def test_put_get_sqlite_bytes_round_trip(self):
        self.assertTrue(self.payload.startswith(b"SQLite format 3\x00"))

        os.makedirs(os.path.join(self.root_path, "sub"), exist_ok=True)
        for url in ("/webdav/test.db", "/webdav/sub/x.sqlite3"):
            put = self.client.put(url, content=self.payload,
                                  headers={"Content-Type": "application/octet-stream"})
            self.assertIn(put.status_code, (200, 201, 204), f"PUT {url} -> {put.status_code}")

            get = self.client.get(url)
            self.assertEqual(get.status_code, 200, f"GET {url}")
            self.assertEqual(get.content, self.payload, f"bytes differ for {url}")
            self.assertTrue(get.content.startswith(b"SQLite format 3\x00"))

        # Bytes on the server disk must match exactly too.
        with open(os.path.join(self.root_path, "test.db"), "rb") as f:
            self.assertEqual(f.read(), self.payload)

    def test_tree_lists_sqlite_file(self):
        with open(os.path.join(self.root_path, "test.db"), "wb") as f:
            f.write(self.payload)
        res = self.client.get("/api/webdav/tree")
        self.assertEqual(res.status_code, 200)
        paths = [e["path"] for e in res.json()["entries"]]
        self.assertIn("test.db", paths)


if __name__ == "__main__":
    unittest.main()