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

Office files (docx, doc, xlsx, xls, pptx, ppt, odt, ods, odp) can be opened in the PDF viewer. The machine running `server.py` converts them to PDF with LibreOffice (`soffice --headless`). Viewing is off by default.

1. **Install LibreOffice on the server machine.** Typical locations: `C:\Program Files\LibreOffice\program\soffice.exe` (Windows), `/Applications/LibreOffice.app/Contents/MacOS/soffice` (macOS), `/usr/bin/soffice` (Linux). `soffice --version` should print a version.
2. **Start the server:** `python3 server.py --static-dir unpacked --webdav-dir <ws>`. If LibreOffice is not on `PATH` or a standard location, pass `--soffice-path "C:\Program Files\LibreOffice\program\soffice.exe"` or set `WORKBENCH_SOFFICE`. The startup log shows which binary was found.
   - `--office-max-mb` (default 400) and `--office-timeout-s` (default 180) limit each conversion.
   - `--office-concurrency` (default 1) sets how many conversions run at once. LibreOffice is slow and memory-hungry, so keep this at 1 unless you have headroom.
   - `--office-allowed-origin URL` (repeatable) lets another origin call the conversion API. By default only the app's own origin may.
3. **Install the tool:** Settings > Tools > browse, then install `view_office` from `/api/jsutils`.
4. **Enable it:** Settings > Workspace > Office Documents, and switch on "Open Office files…". The status line shows the LibreOffice version the server found. Converted PDFs are cached in the browser, so they still open and search without the server.

**Security.** `CORSMiddleware` allows every origin, so it does not protect this endpoint. The conversion API (`/api/convert/office`, `/api/convert/office/status`) checks the `Origin` and `Sec-Fetch-Site` headers itself. Foreign origins and cross-site requests get 403. Conversion runs a large native program on documents that may be untrusted, so keep the server bound to `127.0.0.1`.

**Macros.** Conversion never runs macros. The command does not enable them, and LibreOffice's default macro security level applies. Each run uses a fresh profile in a temporary directory, which is removed afterwards.

**Limitations.** LibreOffice may paginate spreadsheets and slides differently from PowerPoint or Excel, so page numbers can differ. Office fonts are replaced by metric-compatible substitutes. Password-protected files are not supported.

`grep` also searches converted Office text (`file.docx:pN:line`) when the feature is enabled. `read` redirects Office files to `view_office`.
