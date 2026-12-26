import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from datetime import date
from unittest import mock

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

import build_stamp
from build_stamp import get_build_stamp

GIT_AVAILABLE = shutil.which("git") is not None
TODAY = date.today().isoformat()


def _run_git(cwd, *args, env=None):
    return subprocess.run(
        ["git", "-C", cwd] + list(args),
        capture_output=True, text=True, check=True, env=env,
    )


class TestBuildStampRealRepo(unittest.TestCase):
    @unittest.skipUnless(GIT_AVAILABLE, "git not on PATH")
    def test_real_repo_from_nested_subdir(self):
        with tempfile.TemporaryDirectory() as tmp:
            env = dict(os.environ)
            env.update({
                "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@example.com",
                "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@example.com",
                "GIT_AUTHOR_DATE": "2026-02-14T12:00:00+00:00",
                "GIT_COMMITTER_DATE": "2026-02-14T12:00:00+00:00",
            })
            _run_git(tmp, "init", "-q")
            with open(os.path.join(tmp, "file.txt"), "w") as f:
                f.write("hi\n")
            _run_git(tmp, "add", ".", env=env)
            _run_git(tmp, "commit", "-q", "-m", "init", env=env)
            nested = os.path.join(tmp, "a", "b")
            os.makedirs(nested)
            stamp = get_build_stamp(nested)
            self.assertEqual(
                stamp["rev"],
                _run_git(tmp, "rev-parse", "--short", "HEAD").stdout.strip(),
            )
            self.assertEqual(
                stamp["date"],
                _run_git(tmp, "log", "-1", "--format=%cs").stdout.strip(),
            )
            self.assertEqual(stamp["date"], "2026-02-14")


class TestBuildStampFallbacks(unittest.TestCase):
    def test_no_git_ancestor(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.assertEqual(
                get_build_stamp(tmp), {"rev": "unknown", "date": TODAY}
            )

    def test_git_missing_raises_file_not_found(self):
        with tempfile.TemporaryDirectory() as tmp:
            os.makedirs(os.path.join(tmp, ".git"))
            with mock.patch.object(
                build_stamp.subprocess, "run",
                side_effect=FileNotFoundError("no git"),
            ):
                self.assertEqual(
                    get_build_stamp(tmp), {"rev": "unknown", "date": TODAY}
                )

    def test_git_nonzero_exit(self):
        with tempfile.TemporaryDirectory() as tmp:
            os.makedirs(os.path.join(tmp, ".git"))
            completed = subprocess.CompletedProcess(
                ["git"], 128, stdout="", stderr="fatal: not a git repository"
            )
            with mock.patch.object(
                build_stamp.subprocess, "run", return_value=completed
            ):
                self.assertEqual(
                    get_build_stamp(tmp), {"rev": "unknown", "date": TODAY}
                )

    def test_garbage_output_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            os.makedirs(os.path.join(tmp, ".git"))
            calls = []

            def fake_run(cmd, **kwargs):
                calls.append(cmd)
                out = "not-a-hash!!\n" if "rev-parse" in cmd else "14 Feb 2026\n"
                return subprocess.CompletedProcess(cmd, 0, stdout=out, stderr="")

            with mock.patch.object(build_stamp.subprocess, "run", side_effect=fake_run):
                self.assertEqual(
                    get_build_stamp(tmp), {"rev": "unknown", "date": TODAY}
                )

    def test_valid_mocked_output(self):
        with tempfile.TemporaryDirectory() as tmp:
            os.makedirs(os.path.join(tmp, ".git"))

            def fake_run(cmd, **kwargs):
                out = "abc1234\n" if "rev-parse" in cmd else "2026-02-14\n"
                return subprocess.CompletedProcess(cmd, 0, stdout=out, stderr="")

            with mock.patch.object(build_stamp.subprocess, "run", side_effect=fake_run):
                self.assertEqual(
                    get_build_stamp(tmp),
                    {"rev": "abc1234", "date": "2026-02-14"},
                )


class TestInlineBuildStamp(unittest.TestCase):
    def _import_build_esbuild(self):
        import importlib.util
        path = os.path.join(
            os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
            "build_esbuild.py",
        )
        spec = importlib.util.spec_from_file_location("build_esbuild", path)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return mod

    def test_inline_build_stamp_parseable_and_no_script_close(self):
        mod = self._import_build_esbuild()
        html = mod.reserve_body_anchor("<html><body>hi</body></html>")
        out = mod.inline_build_stamp(html, {"rev": "abc1234", "date": "2026-02-14"})
        out = mod.drop_body_anchor(out)
        self.assertIn('id="build-stamp"', out)
        m = re.search(
            r'<script id="build-stamp" type="application/json">([\s\S]*?)</script>', out
        )
        self.assertIsNotNone(m)
        self.assertEqual(
            __import__("json").loads(m.group(1)),
            {"rev": "abc1234", "date": "2026-02-14"},
        )
        self.assertEqual(out.count("</script>"), 1)


if __name__ == "__main__":
    unittest.main()
