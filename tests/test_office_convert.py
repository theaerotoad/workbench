import os
import stat
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

import office_convert as oc  # noqa: E402

# A fake soffice: parses --outdir and the input path, writes <stem>.pdf.
# Behaviour is chosen with the FAKE_SOFFICE_MODE env var: ok | sleep | nopdf | badpdf.
FAKE_SOFFICE = r'''#!{python}
import os, sys, time
args = sys.argv[1:]
if "--version" in args:
    print("LibreOffice 7.6.4.1 fake")
    sys.exit(0)
mode = os.environ.get("FAKE_SOFFICE_MODE", "ok")
outdir = args[args.index("--outdir") + 1]
src = args[-1]
stem = os.path.splitext(os.path.basename(src))[0]
profile = [a for a in args if a.startswith("-env:UserInstallation=")]
if profile:
    os.makedirs(profile[0].split("=", 1)[1].replace("file:///", "/"), exist_ok=True)
if mode == "sleep":
    time.sleep(60)
if mode == "nopdf":
    sys.stderr.write("fake failure: could not load document")
    sys.exit(1)
os.makedirs(outdir, exist_ok=True)
with open(os.path.join(outdir, stem + ".pdf"), "wb") as f:
    f.write(b"%PDF-1.4 fake" if mode != "badpdf" else b"NOTPDF")
'''


class FakeSofficeTestCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.path = os.path.join(self.tmp.name, "soffice")
        with open(self.path, "w") as f:
            f.write(FAKE_SOFFICE.replace("{python}", sys.executable))
        os.chmod(self.path, os.stat(self.path).st_mode | stat.S_IEXEC | stat.S_IXUSR)
        self._env = mock.patch.dict(os.environ, {"FAKE_SOFFICE_MODE": "ok"})
        self._env.start()

    def tearDown(self):
        self._env.stop()
        self.tmp.cleanup()

    def mode(self, value):
        os.environ["FAKE_SOFFICE_MODE"] = value


@unittest.skipIf(os.name == "nt", "fake soffice is a POSIX shell-less script")
class TestConvertBytes(FakeSofficeTestCase):
    def test_success_returns_pdf(self):
        pdf = oc.convert_bytes(self.path, b"docx-bytes", "report.docx", timeout_s=20)
        self.assertTrue(pdf.startswith(b"%PDF-"))

    def test_name_with_spaces_and_ampersand(self):
        pdf = oc.convert_bytes(self.path, b"x", "02-11 PJR & AEDL Summary FINAL.pptx", timeout_s=20)
        self.assertTrue(pdf.startswith(b"%PDF-"))

    def test_size_cap_raises_before_subprocess(self):
        with mock.patch.object(oc, "_run") as run:
            with self.assertRaises(oc.TooLarge) as cm:
                oc.convert_bytes(self.path, b"x" * 11, "a.docx", max_bytes=10)
            run.assert_not_called()
        self.assertEqual(cm.exception.status, 413)

    def test_timeout_kills_and_cleans_up(self):
        self.mode("sleep")
        created = []
        real_mkdtemp = tempfile.mkdtemp

        def spy(*a, **kw):
            d = real_mkdtemp(*a, **kw)
            created.append(d)
            return d

        with mock.patch.object(oc.tempfile, "mkdtemp", side_effect=spy):
            with self.assertRaises(oc.ConversionTimeout) as cm:
                oc.convert_bytes(self.path, b"x", "a.docx", timeout_s=1)
        self.assertEqual(cm.exception.status, 504)
        self.assertTrue(created)
        self.assertFalse(os.path.exists(created[0]))

    def test_no_pdf_raises_conversion_failed_with_stderr(self):
        self.mode("nopdf")
        with self.assertRaises(oc.ConversionFailed) as cm:
            oc.convert_bytes(self.path, b"x", "a.docx", timeout_s=20)
        self.assertIn("could not load document", str(cm.exception))
        self.assertEqual(cm.exception.status, 500)

    def test_non_pdf_output_rejected(self):
        self.mode("badpdf")
        with self.assertRaises(oc.ConversionFailed):
            oc.convert_bytes(self.path, b"x", "a.docx", timeout_s=20)

    def test_bad_filename_rejected_before_subprocess(self):
        with mock.patch.object(oc, "_run") as run:
            with self.assertRaises(ValueError):
                oc.convert_bytes(self.path, b"x", "../x.docx", timeout_s=20)
            run.assert_not_called()


class TestSafeSourceName(unittest.TestCase):
    def test_rejects_bad_names(self):
        for bad in ["../x.docx", "a/b.docx", "a\\b.docx", "x.exe", "", "noext", ".docx",
                    "bad\x00.docx", "tab\t.docx", ".", ".."]:
            with self.subTest(name=bad):
                with self.assertRaises(ValueError):
                    oc.safe_source_name(bad)

    def test_accepts_office_names(self):
        self.assertEqual(oc.safe_source_name("02-11 PJR & AEDL Summary FINAL.pptx"),
                         "02-11 PJR & AEDL Summary FINAL.pptx")
        self.assertEqual(oc.safe_source_name("Report.DOCX"), "Report.DOCX")

    def test_rejects_too_long(self):
        with self.assertRaises(ValueError):
            oc.safe_source_name("a" * 300 + ".docx")


class TestBuildCommand(unittest.TestCase):
    def test_command_shape(self):
        profile = os.path.join(os.sep, "tmp", "profile")
        cmd = oc.build_command("/usr/bin/soffice", "/tmp/in/input.docx", "/tmp/out", profile)
        self.assertEqual(cmd[0], "/usr/bin/soffice")
        self.assertIn("--headless", cmd)
        self.assertIn("--norestore", cmd)
        self.assertIn("--nofirststartwizard", cmd)
        self.assertIn("--convert-to", cmd)
        self.assertEqual(cmd[cmd.index("--convert-to") + 1], "pdf")
        self.assertEqual(cmd[cmd.index("--outdir") + 1], "/tmp/out")
        self.assertEqual(cmd[-1], "/tmp/in/input.docx")
        env_arg = [a for a in cmd if a.startswith("-env:UserInstallation=")]
        self.assertEqual(len(env_arg), 1)
        self.assertTrue(env_arg[0].split("=", 1)[1].startswith("file:///"))
        self.assertEqual(env_arg[0].split("=", 1)[1], Path(profile).as_uri())
        self.assertNotIn("--convert-to-macro", " ".join(cmd))  # no macro-related flags


class TestFindSoffice(unittest.TestCase):
    def test_missing_explicit_path_returns_none(self):
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop(oc.ENV_VAR, None)
            self.assertIsNone(oc.find_soffice("/definitely/not/here/soffice"))

    def test_explicit_beats_env(self):
        with tempfile.TemporaryDirectory() as d:
            explicit = os.path.join(d, "explicit")
            other = os.path.join(d, "other")
            for p in (explicit, other):
                with open(p, "w") as f:
                    f.write("#!/bin/sh\n")
                os.chmod(p, 0o755)
            with mock.patch.dict(os.environ, {oc.ENV_VAR: other}):
                self.assertEqual(oc.find_soffice(explicit), explicit)
                self.assertEqual(oc.find_soffice(None), other)

    def test_env_missing_does_not_fall_back(self):
        with mock.patch.dict(os.environ, {oc.ENV_VAR: "/nope/soffice"}):
            self.assertIsNone(oc.find_soffice(None))


if __name__ == "__main__":
    unittest.main()
