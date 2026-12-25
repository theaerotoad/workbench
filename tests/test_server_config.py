import os
import sys
import tempfile
import types
import unittest
from unittest import mock

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

import server_config as sc
from server_config import (
    ConfigError, _ask_folder_overrides, expand_paths, load_config,
    merge_with_cli, render_template, run_setup,
)


def _write(tmp, name, text):
    path = os.path.join(tmp, name)
    with open(path, "w") as f:
        f.write(text)
    return path


def _cli(**overrides):
    """A namespace shaped like main()'s argparse output (None = not given)."""
    ns = types.SimpleNamespace(
        host=None, port=None, webdav_dir=None, static_dir=None, jsutils_dir=None,
        mcp_command=None, stdio_mcp_cfg=None, data_dir=None,
        sync_secrets=False, no_sync_secrets=False, max_record_mb=None,
        soffice_path=None, office_max_mb=None, office_timeout_s=None,
        office_concurrency=None, office_allowed_origin=[],
        skills_dir=None, kb_dir=None,
    )
    for key, value in overrides.items():
        setattr(ns, key, value)
    return ns


class TestLoadConfig(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()

    def tearDown(self):
        self.tmp.cleanup()

    def load(self, text):
        return load_config(_write(self.tmp.name, "c.yml", text))

    def test_empty_file_is_empty_config(self):
        self.assertEqual(self.load(""), {})
        self.assertEqual(self.load("# just a comment\n"), {})

    def test_parses_full_example(self):
        cfg = self.load(
            "server:\n  host: 0.0.0.0\n  port: 8000\n"
            "paths:\n  static_dir: unpacked\n  webdav_dir: ~/ws\n  kb_dir: kb\n"
            "state:\n  data_dir: ~/.wb\n  sync_secrets: true\n  max_record_mb: 32\n"
            "mcp:\n  stdio_cfg: mcp.yml\n"
            "office:\n  soffice_path: \"\"\n  max_mb: 100\n  allowed_origins: [https://x]\n"
        )
        self.assertEqual(cfg["server"], {"host": "0.0.0.0", "port": 8000})
        self.assertEqual(cfg["paths"]["webdav_dir"], "~/ws")
        self.assertIs(cfg["state"]["sync_secrets"], True)
        self.assertEqual(cfg["mcp"], {"stdio_cfg": "mcp.yml"})
        self.assertEqual(cfg["office"]["allowed_origins"], ["https://x"])

    def test_mcp_command_string_is_split(self):
        cfg = self.load('mcp:\n  command: "npx -y @mcp/server"\n')
        self.assertEqual(cfg["mcp"]["command"], ["npx", "-y", "@mcp/server"])

    def test_unknown_top_level_key(self):
        with self.assertRaises(ConfigError):
            self.load("servr:\n  port: 8000\n")

    def test_unknown_nested_key(self):
        with self.assertRaises(ConfigError):
            self.load("server:\n  prot: 8000\n")

    def test_string_port_rejected(self):
        with self.assertRaises(ConfigError):
            self.load('server:\n  port: "8000"\n')

    def test_bool_port_rejected(self):
        with self.assertRaises(ConfigError):
            self.load("server:\n  port: true\n")

    def test_port_out_of_range(self):
        for bad in ("0", "65536"):
            with self.assertRaises(ConfigError):
                self.load(f"server:\n  port: {bad}\n")

    def test_sync_secrets_string_rejected(self):
        with self.assertRaises(ConfigError):
            self.load('state:\n  sync_secrets: "true"\n')

    def test_both_mcp_options_rejected(self):
        with self.assertRaises(ConfigError):
            self.load("mcp:\n  stdio_cfg: a.yml\n  command: [npx]\n")

    def test_non_mapping_top_level(self):
        with self.assertRaises(ConfigError):
            self.load("- just\n- a\n- list\n")

    def test_section_not_mapping(self):
        with self.assertRaises(ConfigError):
            self.load("server: 8000\n")

    def test_missing_file(self):
        with self.assertRaises(ConfigError):
            load_config(os.path.join(self.tmp.name, "nope.yml"))

    def test_invalid_yaml(self):
        with self.assertRaises(ConfigError):
            self.load("server: [unclosed\n")


class TestExpandPaths(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()

    def tearDown(self):
        self.tmp.cleanup()

    def test_relative_resolved_against_base_dir(self):
        out = expand_paths({"paths": {"static_dir": "unpacked", "kb_dir": "kb"}}, self.tmp.name)
        self.assertEqual(out["paths"]["static_dir"], os.path.join(self.tmp.name, "unpacked"))
        self.assertEqual(out["paths"]["kb_dir"], os.path.join(self.tmp.name, "kb"))

    def test_absolute_untouched(self):
        out = expand_paths({"state": {"data_dir": "/var/lib/wb"}}, self.tmp.name)
        self.assertEqual(out["state"]["data_dir"], "/var/lib/wb")

    def test_tilde_expanded(self):
        out = expand_paths({"paths": {"webdav_dir": "~/ws"}}, self.tmp.name)
        self.assertEqual(out["paths"]["webdav_dir"], os.path.join(os.path.expanduser("~"), "ws"))

    def test_env_var_expanded(self):
        with mock.patch.dict(os.environ, {"WB_HOME": self.tmp.name}):
            out = expand_paths({"state": {"data_dir": "$WB_HOME/state"}}, "/elsewhere")
        self.assertEqual(out["state"]["data_dir"], os.path.join(self.tmp.name, "state"))

    def test_empty_soffice_path_left_alone(self):
        out = expand_paths({"office": {"soffice_path": ""}}, self.tmp.name)
        self.assertEqual(out["office"]["soffice_path"], "")

    def test_input_not_mutated(self):
        cfg = {"paths": {"static_dir": "unpacked"}}
        expand_paths(cfg, self.tmp.name)
        self.assertEqual(cfg["paths"]["static_dir"], "unpacked")


class TestMergeWithCli(unittest.TestCase):
    def test_defaults_when_neither(self):
        merged = merge_with_cli({}, _cli())
        self.assertEqual(merged["host"], "127.0.0.1")
        self.assertEqual(merged["port"], 5050)
        self.assertEqual(merged["static_dir"], "extracted")
        self.assertIs(merged["sync_secrets"], False)
        self.assertIsNone(merged["data_dir"])
        self.assertEqual(merged["office_allowed_origins"], [])

    def test_config_only(self):
        cfg = {"server": {"port": 8000}, "paths": {"static_dir": "/srv/wb"},
               "state": {"sync_secrets": True}, "mcp": {"command": ["npx"]},
               "office": {"max_mb": 10, "allowed_origins": ["https://a"]}}
        merged = merge_with_cli(cfg, _cli())
        self.assertEqual(merged["port"], 8000)
        self.assertEqual(merged["static_dir"], "/srv/wb")
        self.assertIs(merged["sync_secrets"], True)
        self.assertEqual(merged["mcp_command"], ["npx"])
        self.assertEqual(merged["max_office_mb"], 10)
        self.assertEqual(merged["office_allowed_origins"], ["https://a"])

    def test_cli_overrides_config(self):
        cfg = {"server": {"port": 8000}, "paths": {"static_dir": "/srv/wb"}}
        merged = merge_with_cli(cfg, _cli(port=9000, static_dir="unpacked"))
        self.assertEqual(merged["port"], 9000)
        self.assertEqual(merged["static_dir"], "unpacked")

    def test_no_sync_secrets_beats_config_true(self):
        merged = merge_with_cli({"state": {"sync_secrets": True}}, _cli(no_sync_secrets=True))
        self.assertIs(merged["sync_secrets"], False)

    def test_cli_sync_secrets_beats_config_false(self):
        merged = merge_with_cli({"state": {"sync_secrets": False}}, _cli(sync_secrets=True))
        self.assertIs(merged["sync_secrets"], True)

    def test_empty_allowed_origins_is_unset(self):
        merged = merge_with_cli({"office": {"allowed_origins": ["https://a"]}}, _cli(office_allowed_origin=[]))
        self.assertEqual(merged["office_allowed_origins"], ["https://a"])

    def test_cli_allowed_origins_override(self):
        merged = merge_with_cli({"office": {"allowed_origins": ["https://a"]}},
                                _cli(office_allowed_origin=["https://b"]))
        self.assertEqual(merged["office_allowed_origins"], ["https://b"])

    def test_empty_soffice_path_in_config_keeps_default(self):
        merged = merge_with_cli({"office": {"soffice_path": ""}}, _cli())
        self.assertIsNone(merged["soffice_path"])


class TestRenderTemplate(unittest.TestCase):
    def _roundtrip(self, answers):
        with tempfile.TemporaryDirectory() as tmp:
            path = _write(tmp, "c.yml", render_template(answers))
            return load_config(path)

    def test_full_answers_roundtrip(self):
        cfg = self._roundtrip({
            "host": "0.0.0.0", "port": 8000, "static_dir": "unpacked",
            "webdav_dir": "~/ws", "kb_dir": "kb", "skills_dir": "skills",
            "data_dir": "~/.wb", "sync_secrets": True, "max_record_mb": 32,
            "mcp_stdio_cfg": "~/mcp.yml", "soffice_path": "/usr/bin/soffice",
            "office_max_mb": 100, "office_allowed_origins": ["https://x"],
        })
        self.assertEqual(cfg["server"]["port"], 8000)
        self.assertEqual(cfg["paths"]["kb_dir"], "kb")
        self.assertIs(cfg["state"]["sync_secrets"], True)
        self.assertEqual(cfg["mcp"]["stdio_cfg"], "~/mcp.yml")
        self.assertEqual(cfg["office"]["soffice_path"], "/usr/bin/soffice")
        self.assertEqual(cfg["office"]["allowed_origins"], ["https://x"])

    def test_minimal_answers_omit_optional_dirs(self):
        text = render_template({})
        cfg = self._roundtrip({})
        self.assertNotIn("kb_dir", cfg.get("paths", {}))
        self.assertNotIn("data_dir", cfg.get("state", {}))
        self.assertNotIn("null", text)

    def test_mcp_command_roundtrip(self):
        cfg = self._roundtrip({"mcp_command": ["npx", "-y", "@mcp/server"]})
        self.assertEqual(cfg["mcp"]["command"], ["npx", "-y", "@mcp/server"])
        self.assertNotIn("stdio_cfg", cfg["mcp"])


class TestAskFolderOverrides(unittest.TestCase):
    def _answers(self):
        return {"static_dir": "unpacked", "jsutils_dir": "jsutils",
                "kb_dir": "kb", "skills_dir": "skills"}

    def test_declining_keeps_defaults_and_asks_nothing_else(self):
        answers = self._answers()
        with mock.patch("builtins.input", side_effect=["n"]) as inp:
            self.assertFalse(_ask_folder_overrides(answers))
        self.assertEqual(inp.call_count, 1)  # only the gate question
        self.assertEqual(answers, {"static_dir": "unpacked", "jsutils_dir": "jsutils",
                                   "kb_dir": "kb", "skills_dir": "skills"})

    def test_enter_on_gate_also_keeps_defaults(self):
        answers = self._answers()
        with mock.patch("builtins.input", side_effect=[""]):
            self.assertFalse(_ask_folder_overrides(answers))
        self.assertEqual(answers, self._answers())

    def test_overriding_asks_each_folder(self):
        answers = self._answers()
        answers["skills_dir"] = None  # no skills dir found, so blank disables it
        # Gate yes, then: static, jsutils, kb, skills.
        with mock.patch("builtins.input", side_effect=["y", "dist", "tools", "docs", ""]):
            self.assertTrue(_ask_folder_overrides(answers))
        self.assertEqual(answers["static_dir"], "dist")
        self.assertEqual(answers["jsutils_dir"], "tools")
        self.assertEqual(answers["kb_dir"], "docs")
        self.assertIsNone(answers["skills_dir"])

    def test_overriding_with_enters_keeps_each_default(self):
        answers = self._answers()
        with mock.patch("builtins.input", side_effect=["yes", "", "", "", ""]):
            self.assertTrue(_ask_folder_overrides(answers))
        self.assertEqual(answers, self._answers())


class TestRunSetup(unittest.TestCase):
    def _args(self, **overrides):
        args = types.SimpleNamespace(setup_output="workbench.yml", setup_force=False, yes=True)
        for key, value in overrides.items():
            setattr(args, key, value)
        return args

    def test_yes_writes_parseable_file_without_prompting(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = os.path.join(tmp, "wb.yml")
            with mock.patch("builtins.input", side_effect=AssertionError("must not prompt")):
                written = run_setup(self._args(setup_output=out))
            self.assertEqual(written, out)
            cfg = load_config(out)
            self.assertEqual(cfg["server"]["port"], 5050)

    def test_existing_target_refused_without_force(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = _write(tmp, "wb.yml", "sentinel")
            with self.assertRaises(SystemExit) as ctx:
                run_setup(self._args(setup_output=out))
            self.assertEqual(ctx.exception.code, 2)
            with open(out) as f:
                self.assertEqual(f.read(), "sentinel")

    def test_existing_target_overwritten_with_force(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = _write(tmp, "wb.yml", "sentinel")
            run_setup(self._args(setup_output=out, setup_force=True))
            self.assertNotEqual(open(out).read(), "sentinel")
            load_config(out)  # still parseable


if __name__ == "__main__":
    unittest.main()
