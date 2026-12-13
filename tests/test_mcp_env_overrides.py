import os
import sys
import asyncio
import types
import unittest

# Add repository root to path
sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from mcp_proxy import StdioToSSEProxy


YAML_ENV = {"QMD_CONFIG": "/x.yml", "QMD_XML": True, "QMD_DEEP": False}


class FakeStream:
    async def readline(self):
        return b""  # immediate EOF


class FakeStdin:
    def write(self, data):
        pass

    async def drain(self):
        pass


class FakeProcess:
    def __init__(self):
        self.returncode = None
        self.stdin = FakeStdin()
        self.stdout = FakeStream()
        self.stderr = FakeStream()

    def terminate(self):
        self.returncode = 0


class FakeRequest:
    """Minimal stand-in for starlette.requests.Request (query_params + url.path)."""

    def __init__(self, path="/qmd/sse", query_params=None):
        self.query_params = dict(query_params or {})
        self.url = types.SimpleNamespace(path=path)


def parse(params):
    proxy = StdioToSSEProxy(["true"], env=dict(YAML_ENV))
    return proxy._parse_env_overrides(FakeRequest(query_params=params).query_params)


class TestParseEnvOverrides(unittest.TestCase):
    def test_declared_key_accepted(self):
        overrides, rejected = parse({"env.QMD_CONFIG": "/alt.yml"})
        self.assertEqual(overrides, {"QMD_CONFIG": "/alt.yml"})
        self.assertEqual(rejected, [])

    def test_bool_declared_key_accepted(self):
        # The allow-list is about key names, not value types.
        overrides, rejected = parse({"env.QMD_XML": "false"})
        self.assertEqual(overrides, {"QMD_XML": "false"})
        self.assertEqual(rejected, [])

    def test_empty_value_is_a_legitimate_override(self):
        overrides, rejected = parse({"env.QMD_CONFIG": ""})
        self.assertEqual(overrides, {"QMD_CONFIG": ""})
        self.assertEqual(rejected, [])

    def test_missing_value_becomes_empty_string(self):
        overrides, rejected = parse({"env.QMD_CONFIG": None})
        self.assertEqual(overrides, {"QMD_CONFIG": ""})
        self.assertEqual(rejected, [])

    def test_undeclared_key_rejected(self):
        overrides, rejected = parse({"env.EVIL": "1"})
        self.assertEqual(overrides, {})
        self.assertEqual(rejected, ["EVIL"])

    def test_non_env_params_ignored(self):
        overrides, rejected = parse({"sessionId": "abc", "foo": "bar"})
        self.assertEqual(overrides, {})
        self.assertEqual(rejected, [])

    def test_bare_prefix_rejected(self):
        overrides, rejected = parse({"env.": "1"})
        self.assertEqual(overrides, {})
        self.assertEqual(rejected, [""])

    def test_mixed_params(self):
        overrides, rejected = parse({
            "sessionId": "abc",
            "env.QMD_CONFIG": "/alt.yml",
            "env.EVIL": "x",
            "env.QMD_DEEP": "true",
        })
        self.assertEqual(overrides, {"QMD_CONFIG": "/alt.yml", "QMD_DEEP": "true"})
        self.assertEqual(sorted(rejected), ["EVIL"])

    def test_no_env_map_rejects_everything(self):
        proxy = StdioToSSEProxy(["true"])
        self.assertEqual(proxy.allowed_env_keys, set())
        overrides, rejected = proxy._parse_env_overrides({"env.QMD_CONFIG": "x"})
        self.assertEqual(overrides, {})
        self.assertEqual(rejected, ["QMD_CONFIG"])

    def test_values_are_always_strings(self):
        overrides, _ = parse({"env.QMD_XML": 1, "env.QMD_CONFIG": "/p"})
        for v in overrides.values():
            self.assertIsInstance(v, str)


class TestHandleSSEEnvMerge(unittest.TestCase):
    """handle_sse spawns the subprocess, so that's where overrides must land."""

    def _run_handle_sse(self, query_params):
        captured = {}
        proxy = StdioToSSEProxy(["true"], env=dict(YAML_ENV))

        async def fake_exec(*cmd, **kwargs):
            captured["cmd"] = cmd
            captured["env"] = kwargs.get("env") or {}
            return FakeProcess()

        original = asyncio.create_subprocess_exec

        async def scenario():
            asyncio.create_subprocess_exec = fake_exec
            try:
                return await proxy.handle_sse(FakeRequest("/qmd/sse", query_params))
            finally:
                asyncio.create_subprocess_exec = original
                await asyncio.sleep(0)  # let the stderr logging task finish

        try:
            response = asyncio.run(scenario())
        finally:
            asyncio.create_subprocess_exec = original
        return response, captured["env"]

    def test_yaml_defaults_stringified_when_no_override(self):
        response, env = self._run_handle_sse({})
        self.assertEqual(response.status_code, 200)
        # Existing behaviour: YAML True/False reach the subprocess as "True"/"False".
        self.assertEqual(env["QMD_XML"], "True")
        self.assertEqual(env["QMD_DEEP"], "False")
        self.assertEqual(env["QMD_CONFIG"], "/x.yml")

    def test_override_replaces_yaml_default(self):
        _, env = self._run_handle_sse({"env.QMD_CONFIG": "/alt.yml"})
        self.assertEqual(env["QMD_CONFIG"], "/alt.yml")
        # Untouched keys keep their YAML value.
        self.assertEqual(env["QMD_XML"], "True")

    def test_override_cannot_add_undeclared_keys(self):
        _, env = self._run_handle_sse({"env.EVIL": "boom", "sessionId": "x"})
        self.assertNotIn("EVIL", env)
        self.assertNotIn("boom", env.values())
        self.assertEqual(env["QMD_CONFIG"], "/x.yml")


if __name__ == "__main__":
    unittest.main()
