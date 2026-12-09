import gzip
import json
import shutil
import tarfile
import urllib.request
from pathlib import Path

PKG_META_URL = "https://registry.npmjs.org/@matbee/libreoffice-converter/latest"
OUT_DIR = Path("static/libreoffice")


def fetch_assets():
    print(f"Fetching package metadata from {PKG_META_URL}...")
    with urllib.request.urlopen(PKG_META_URL) as resp:
        meta = json.loads(resp.read().decode("utf-8"))

    version = meta["version"]
    tarball_url = meta["dist"]["tarball"]
    print(f"Downloading @matbee/libreoffice-converter v{version}...")

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    tgz_path = OUT_DIR / "package.tgz"
    urllib.request.urlretrieve(tarball_url, tgz_path)

    print("Extracting dist/ and wasm/ static assets...")
    with tarfile.open(tgz_path, "r:gz") as tar:
        for member in tar.getmembers():
            # Keep only dist/, wasm/, package.json, and license notices
            if not member.isfile():
                continue
            parts = Path(member.name).parts
            if len(parts) < 2 or parts[0] != "package":
                continue
            rel = Path(*parts[1:])
            if rel.parts[0] not in ("dist", "wasm") and rel.name not in (
                "package.json",
                "LICENSE",
                "NOTICE.txt",
            ):
                continue

            dest = OUT_DIR / rel
            dest.parent.mkdir(parents=True, exist_ok=True)
            with tar.extractfile(member) as src, open(dest, "wb") as dst:
                shutil.copyfileobj(src, dst)

    tgz_path.unlink()

    # Decompress any .wasm.gz / .data.gz files so any static server can serve them directly
    wasm_dir = OUT_DIR / "wasm"
    if wasm_dir.exists():
        for gz_file in wasm_dir.glob("*.gz"):
            target = gz_file.with_suffix("")
            if not target.exists():
                print(f"Decompressing {gz_file.name} -> {target.name}")
                with gzip.open(gz_file, "rb") as f_in, open(target, "wb") as f_out:
                    shutil.copyfileobj(f_in, f_out)

    # Detect exact browser module & worker filenames and write static config.json
    pkg = json.loads((OUT_DIR / "package.json").read_text("utf-8"))
    browser_export = pkg.get("exports", {}).get("./browser")
    if isinstance(browser_export, dict):
        browser_rel = (
            browser_export.get("browser")
            or browser_export.get("import")
            or browser_export.get("default")
            or "dist/browser.js"
        )
    elif isinstance(browser_export, str):
        browser_rel = browser_export
    else:
        browser_rel = "dist/browser.js"
    browser_rel = browser_rel.lstrip("./")

    worker_candidates = [
        "dist/browser.worker.js",
        "dist/browser.worker.global.js",
        "dist/browser.worker.mjs",
        "wasm/browser.worker.js",
        "wasm/browser.worker.global.js",
    ]
    worker_rel = next(
        (c for c in worker_candidates if (OUT_DIR / c).exists()),
        "dist/browser.worker.js",
    )

    config = {
        "installed": True,
        "version": version,
        "browserModuleUrl": f"/libreoffice/{browser_rel}",
        "workerUrl": f"/libreoffice/{worker_rel}",
        "wasmBaseUrl": "/libreoffice/wasm/",
    }
    (OUT_DIR / "config.json").write_text(json.dumps(config, indent=2), "utf-8")
    print(f"Done. Static assets ready in {OUT_DIR.resolve()}")


if __name__ == "__main__":
    fetch_assets()
