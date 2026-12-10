import base64
import gzip
import hashlib
import importlib.util
import io
import json
import os
import tarfile
import tempfile
import unittest
from contextlib import redirect_stdout, redirect_stderr
from pathlib import Path

_SCRIPT = Path(__file__).resolve().parent.parent / "scripts" / "fetch_assets.py"
_spec = importlib.util.spec_from_file_location("fetch_assets", _SCRIPT)
fa = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(fa)


def _add_bytes(tar, name, data, **kw):
    info = tarfile.TarInfo(name)
    info.size = len(data)
    for k, v in kw.items():
        setattr(info, k, v)
    tar.addfile(info, io.BytesIO(data))


def build_tgz(path, extra=None, package_json=None):
    pkg = package_json or {"name": "@matbee/libreoffice-converter", "version": "9.9.9",
                           "exports": {"./browser": {"import": "./dist/browser.js"}}}
    wasm = b"\x00asm" + b"\x01" * 1000
    with tarfile.open(path, "w:gz") as tar:
        _add_bytes(tar, "package/package.json", json.dumps(pkg).encode())
        _add_bytes(tar, "package/LICENSE", b"MPL-2.0")
        _add_bytes(tar, "package/README.md", b"ignored")
        _add_bytes(tar, "package/src/index.ts", b"ignored")
        _add_bytes(tar, "package/dist/browser.js", b"export class WorkerBrowserConverter {}")
        _add_bytes(tar, "package/dist/browser.worker.global.js", b"self.onmessage=()=>{}")
        _add_bytes(tar, "package/wasm/soffice.wasm.gz", gzip.compress(wasm))
        _add_bytes(tar, "package/wasm/soffice.js", b"var Module={}")
        for item in extra or []:
            item(tar)
    return wasm


class TestSafeMemberTarget(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.stage = Path(self.tmp.name) / "stage"
        self.stage.mkdir()

    def tearDown(self):
        self.tmp.cleanup()

    def test_ok(self):
        t = fa.safe_member_target(self.stage, "dist/browser.js")
        self.assertEqual(t, (self.stage / "dist" / "browser.js").resolve())

    def test_rejects_traversal(self):
        with self.assertRaises(fa.FetchError):
            fa.safe_member_target(self.stage, "package/dist/../../x")
        with self.assertRaises(fa.FetchError):
            fa.safe_member_target(self.stage, "../x")

    def test_rejects_absolute(self):
        with self.assertRaises(fa.FetchError):
            fa.safe_member_target(self.stage, "/etc/passwd")
        with self.assertRaises(fa.FetchError):
            fa.safe_member_target(self.stage, "C:/windows/x")

    def test_rejects_links(self):
        sym = tarfile.TarInfo("package/dist/link")
        sym.type = tarfile.SYMTYPE
        sym.linkname = "/etc/passwd"
        with self.assertRaises(fa.FetchError):
            fa.safe_member_target(self.stage, sym)
        hard = tarfile.TarInfo("package/dist/hard")
        hard.type = tarfile.LNKTYPE
        hard.linkname = "package/dist/browser.js"
        with self.assertRaises(fa.FetchError):
            fa.safe_member_target(self.stage, hard)


class TestVerifyIntegrity(unittest.TestCase):
    def test_sha512_and_sha1(self):
        with tempfile.NamedTemporaryFile(delete=False) as f:
            f.write(b"hello world")
            p = f.name
        try:
            good = "sha512-" + base64.b64encode(hashlib.sha512(b"hello world").digest()).decode()
            self.assertEqual(fa.verify_integrity(p, good), "sha512")
            bad = "sha512-" + base64.b64encode(hashlib.sha512(b"other").digest()).decode()
            with self.assertRaises(fa.FetchError):
                fa.verify_integrity(p, bad)
            self.assertEqual(fa.verify_integrity(p, None, hashlib.sha1(b"hello world").hexdigest()), "sha1")
            with self.assertRaises(fa.FetchError):
                fa.verify_integrity(p, None, "0" * 40)
            with self.assertRaises(fa.FetchError):
                fa.verify_integrity(p, None, None)
        finally:
            os.unlink(p)


class TestDetectEntries(unittest.TestCase):
    def _detect(self, exports, files=()):
        with tempfile.TemporaryDirectory() as d:
            d = Path(d)
            (d / "package.json").write_text(json.dumps({"exports": exports}))
            for f in files:
                (d / f).parent.mkdir(parents=True, exist_ok=True)
                (d / f).write_text("x")
            return fa.detect_entries(d)

    def test_dict_form(self):
        e = self._detect({"./browser": {"types": "./x.d.ts", "import": "./dist/browser.mjs"}},
                         ["dist/browser.worker.global.js"])
        self.assertEqual(e["browserModule"], "dist/browser.mjs")
        self.assertEqual(e["worker"], "dist/browser.worker.global.js")
        self.assertEqual(e["wasmBase"], "wasm/")

    def test_browser_key_preferred(self):
        e = self._detect({"./browser": {"browser": "./dist/b.js", "import": "./dist/i.js"}})
        self.assertEqual(e["browserModule"], "dist/b.js")

    def test_string_form(self):
        e = self._detect({"./browser": "./dist/browser.esm.js"}, ["dist/browser.worker.js"])
        self.assertEqual(e["browserModule"], "dist/browser.esm.js")
        self.assertEqual(e["worker"], "dist/browser.worker.js")

    def test_default(self):
        e = self._detect({})
        self.assertEqual(e["browserModule"], "dist/browser.js")


class TestFetchFromTarball(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.assets = self.root / "assets"

    def tearDown(self):
        self.tmp.cleanup()

    def _run(self, *argv):
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            rc = fa.main(["--assets-dir", str(self.assets), *argv])
        return rc, out.getvalue(), err.getvalue()

    def test_end_to_end(self):
        tgz = self.root / "pkg.tgz"
        wasm = build_tgz(tgz)
        rc, out, err = self._run("fetch", "libreoffice", "--from-tarball", str(tgz))
        self.assertEqual(rc, 0, out + err)
        vdir = self.assets / "libreoffice" / "9.9.9"
        self.assertTrue((vdir / "pack.json").is_file())
        self.assertEqual((vdir / "wasm" / "soffice.wasm").read_bytes(), wasm)
        self.assertFalse((vdir / "wasm" / "soffice.wasm.gz").exists())
        self.assertTrue((vdir / "LICENSE").is_file())
        self.assertFalse((vdir / "README.md").exists())
        self.assertFalse((vdir / "src").exists())
        self.assertFalse((self.assets / ".tmp").exists())
        pack = json.loads((vdir / "pack.json").read_text())
        self.assertEqual(pack["entry"]["browserModule"], "dist/browser.js")
        self.assertEqual(pack["entry"]["worker"], "dist/browser.worker.global.js")
        manifest = json.loads((self.assets / "manifest.json").read_text())
        lo = manifest["packs"]["libreoffice"]
        self.assertEqual(lo["current"], "9.9.9")
        self.assertEqual(lo["versions"]["9.9.9"]["dir"], "libreoffice/9.9.9/")

        # re-run without --force refuses; with --force succeeds (keeping .gz)
        rc, out, err = self._run("fetch", "libreoffice", "--from-tarball", str(tgz))
        self.assertNotEqual(rc, 0)
        self.assertIn("already exists", err)
        rc, out, err = self._run("fetch", "libreoffice", "--from-tarball", str(tgz), "--force", "--keep-gz")
        self.assertEqual(rc, 0, out + err)
        self.assertTrue((vdir / "wasm" / "soffice.wasm.gz").exists())

        rc, out, _ = self._run("verify")
        self.assertEqual(rc, 0, out)
        rc, out, _ = self._run("list")
        self.assertIn("libreoffice 9.9.9", out)

    def test_prune(self):
        for ver in ("1.0.0", "2.0.0"):
            tgz = self.root / f"pkg{ver}.tgz"
            build_tgz(tgz, package_json={"version": ver, "exports": {"./browser": "./dist/browser.js"}})
            rc, out, err = self._run("fetch", "libreoffice", "--from-tarball", str(tgz))
            self.assertEqual(rc, 0, out + err)
        rc, out, _ = self._run("prune", "libreoffice")
        self.assertEqual(rc, 0)
        self.assertFalse((self.assets / "libreoffice" / "1.0.0").exists())
        self.assertTrue((self.assets / "libreoffice" / "2.0.0").exists())
        manifest = json.loads((self.assets / "manifest.json").read_text())
        self.assertEqual(list(manifest["packs"]["libreoffice"]["versions"]), ["2.0.0"])

    def test_rejects_malicious_tarball(self):
        def evil(tar):
            _add_bytes(tar, "package/dist/../../evil.txt", b"pwned")
        tgz = self.root / "evil.tgz"
        build_tgz(tgz, extra=[evil])
        rc, out, err = self._run("fetch", "libreoffice", "--from-tarball", str(tgz))
        self.assertNotEqual(rc, 0)
        self.assertFalse((self.root / "evil.txt").exists())
        self.assertFalse((self.assets / "evil.txt").exists())
        self.assertFalse((self.assets / "libreoffice" / "9.9.9").exists())

    def test_rejects_symlink_tarball(self):
        def link(tar):
            info = tarfile.TarInfo("package/dist/link.js")
            info.type = tarfile.SYMTYPE
            info.linkname = "/etc/passwd"
            tar.addfile(info)
        tgz = self.root / "link.tgz"
        build_tgz(tgz, extra=[link])
        rc, _, err = self._run("fetch", "libreoffice", "--from-tarball", str(tgz))
        self.assertNotEqual(rc, 0)
        self.assertIn("link", err)


if __name__ == "__main__":
    unittest.main()
