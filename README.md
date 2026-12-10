<p align="center">
  <img src="logo.svg" alt="workbench logo" width="96" height="96">
</p>

# workbench

This is a modified version of the [Ion](https://github.com/fredconex/Ion).  It is intended as an entirely browser-based LLM coding / research setup you can run locally, with external OpenAI compatible LLM API calls.

![Screenshot](screenshot.png)

The main changes are:
- Split into smaller, more maintainable (by me and LLMs) chunks, that can be re-minified easily with `esbuild`
- Optionally pull in Network MCP-tools in
- Use WebDAV storage backends
- Optionally serve via simple python backend that:
  - Lets you connect stdio-based MCP tools
  - Serve a local directory over webdav for sharing with the agent
  - Optionally persist workspaces, conversations, checkpoints, and settings in SQLite for durability and multi-device sync

I highly recommend starting from the original, though.

## Optional Server Persistence

Start `server.py` with `--data-dir` to store a durable copy of browser state in SQLite (`<data-dir>/workbench_state.sqlite3`):

```bash
python3 server.py --static-dir unpacked --webdav-dir <workspace-dir> --data-dir ~/.workbench-state

```

CLI flags:

* `--data-dir PATH`: Enables server-side state persistence (directory is created if missing). Without this flag, Workbench runs strictly in browser-only mode.
* `--sync-secrets`: By default, model provider API keys and WebDAV passwords are stripped before upload. Pass `--sync-secrets` on trusted deployments to include them.
* `--max-record-mb N`: Maximum decompressed size of a single stored record in MB (default: `64`).

To take a live backup while the server is running:

```bash
sqlite3 <data-dir>/workbench_state.sqlite3 ".backup workbench_backup.sqlite3"

```

### Multi-Tab / Multi-Device Leasing

When `--data-dir` is enabled, each workspace allows one active writer at a time. Opening the same workspace in another tab or browser opens it in read-only mode with a banner to **Refresh** or **Take Over** control cleanly (with confirmation if the active window is mid-generation).

Each active writer tab keeps one SSE stream open for lease revocation (and WebDAV workspaces keep an additional SSE stream for file-change events). Read-only tabs poll instead of holding a lease stream. Over plain HTTP/1.1, browsers limit concurrent connections to 6 per origin—if you regularly keep many tabs open at once, serve Workbench behind an HTTPS/HTTP/2 reverse proxy to lift that limit.


## License

This project is licensed under the MIT License. See the [LICENSE](LICENSE) file for details.

## Optional: Office document viewing

Office files (docx, doc, xlsx, xls, pptx, ppt, odt, ods, odp) can be opened in the PDF viewer. LibreOffice (WebAssembly) converts them to PDF in the browser. Viewing is off by default.

1. **Fetch the converter (once, ~240 MB):**
   `python3 scripts/fetch_assets.py fetch libreoffice`
   - `--assets-dir DIR` or `WORKBENCH_ASSETS_DIR` sets the shared assets directory (default `workbench/assets`).
   - Offline machines: download `@matbee/libreoffice-converter-<ver>.tgz` elsewhere and pass `--from-tarball PATH`.
   - `python3 scripts/fetch_assets.py list | verify | prune` manage installed packs.
2. **Start the server:** `python3 server.py --static-dir unpacked --webdav-dir <ws>` (add `--assets-dir DIR` if you used a custom directory). `/api/assets` exposes the manifest; `/assets/` serves the files.
3. **Install the tool:** Settings > Tools > browse, then install `view_office` from `/api/jsutils`.
4. **Enable it:** Settings > Workspace > Office Documents, switch on "Open Office files…", then click **Start engine**. Keep the helper tab open while converting. Converted PDFs are cached in the browser, so they still open and search after the tab closes.
5. **Why a separate tab:** the converter needs `SharedArrayBuffer`, which requires cross-origin isolation (COOP/COEP). The main app can't be isolated, so only `/jsutils/office_engine/` and `/assets/` get those headers.
   - Memory: up to about 1 GB while converting.
   - Licence: the converter is MPL-2.0. `LICENSE` and `NOTICE*` files are kept in the pack directory.

`grep` also searches converted Office text (`file.docx:pN:line`) when the feature is enabled. `read` redirects Office files to `view_office`.
