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

## Configuration File

Instead of a long list of flags, put the server settings in one YAML file:

```bash
python3 server.py --setup            # first time: guided wizard writes workbench.yml
python3 server.py --config workbench.yml
```

`--setup` asks about host/port, directories, state persistence, MCP and LibreOffice, and writes a fully-commented `workbench.yml` (refuses to overwrite without `--setup-force`; `--setup --yes` writes defaults without prompting). Prefer editing by hand? Copy `workbench.example.yml` instead.

Precedence: explicit CLI flag > config file > built-in defaults, so `python3 server.py --config workbench.yml --port 9000` still works for one-off overrides. Relative paths in the file resolve against the file's directory (not the launch directory), and `~` / `$VAR` are expanded. Unknown keys and wrong types are rejected at startup. The file holds paths, ports and flags only — no secrets; MCP env values stay in the separate stdio MCP config.

| Section | Keys |
|---|---|
| `server:` | `host`, `port` |
| `paths:` | `static_dir`, `jsutils_dir`, `webdav_dir`, `kb_dir`, `skills_dir` |
| `state:` | `data_dir`, `sync_secrets`, `max_record_mb` |
| `mcp:` | `stdio_cfg` **or** `command` (mutually exclusive) |
| `office:` | `soffice_path` (empty = auto-detect), `max_mb`, `timeout_s`, `concurrency`, `allowed_origins` |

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


## Knowledge Base (`kb/`) and the Start Screen

The start screen's **Welcome to Workbench** panel renders the markdown files in
`kb/` — one file per tab, cross-linked with relative markdown links that are
resolved client-side (clicking `./webdav.md` swaps the panel content in place, it
never navigates).

Serve them from the folder, live and always current (see [Configuration File](#configuration-file) for the `--config` / `--setup` alternative):

```bash
python3 server.py --static-dir unpacked --webdav-dir <workspace-dir> --kb-dir kb
```

* `--kb-dir PATH` — enables `GET /api/kb` (doc index) and `GET /api/kb/file?path=<rel.md>`
  (doc text, `text/plain`). Without the flag both return `{"enabled": false}` / 404 and
  the panel silently falls back to the inlined copy below. Reads are confined to the
  kb root (path traversal → 403), capped at 512 KB per file.
* `GET /api/server/info` also reports `"kb": { "enabled": true|false }`.

**Single-file builds inline the docs.** `build_esbuild.py` globs `kb/*.md`
(`--kb-dir`, default `../kb` relative to the template) and injects one
`<script id="kb-embedded" type="application/json">` block before `</body>`, so a
hand-opened `index.html` with no server still shows the real documentation.
Precedence at runtime is: live `/api/kb` → inlined `#kb-embedded` → a tiny
built-in stub. **Rebuild `index.html` after editing `kb/`** or the embedded copy
goes stale (the live server always wins when it's running).

### Authoring a `kb/` doc

Plain markdown, one file per panel. Front matter drives the tab strip:

```markdown
---
title: WebDAV
tab: webdav
order: 30
summary: Mount a real project folder over HTTP, in any browser
---
```

* `tab` groups docs under one tab; the lowest `order` inside a group names the tab.
* `order` sorts both tabs and docs within a tab (ascending; missing = 100).
* `title` and `summary` are display strings. `slug` is the filename stem.
* **Cross-reference with relative links** — `[WebDAV](./webdav.md)`, optionally
  `./webdav.md#cors`. They are intercepted and rendered in place, with a Back
  control. `http(s)://` links open in a new tab. A link to a doc owned by another
  tab switches tabs rather than dead-ending.
* No YAML dependency: front matter is parsed with the same minimal
  `key: value` rules as skills (`skills_core.js` client, `_parse_skill_frontmatter`
  server-side, `parse_kb_frontmatter` in the build).

## MCP tools (stdio servers bundled into the browser)

`server.py` can expose stdio-based MCP servers over SSE (`--stdio-mcp-cfg mcp-example.yml`, or `mcp.stdio_cfg` in the [config file](#configuration-file); see that file for the schema) and advertise them to the browser, so no SSE URL has to be typed by hand.

`GET /api/server/info` (unauthenticated, like every other `/api/*` route here — it exposes mount names and env **key** names only, never values or absolute paths) answers:

```json
{
  "apiVersion": 1,
  "served": true,
  "static_mode": "unpacked",
  "webdav": { "enabled": true, "mount_path": "/webdav" },
  "mcp_servers": [
    {
      "name": "qmd",
      "mount_path": "qmd",
      "sse_path": "/qmd/sse",
      "messages_path": "/qmd/messages",
      "env_keys": ["QMD_CONFIG", "QMD_DEEP", "QMD_XML"],
      "env_types": { "QMD_CONFIG": "str", "QMD_DEEP": "bool", "QMD_XML": "bool" },
      "env_defaults_redacted": true
    }
  ]
}
```

UI flow: **Settings → Tools & MCP → Connect MCP** lists those servers under *Available MCP Servers*. Clicking **Fetch** fills the SSE URL (`http://host:5050/qmd/sse`), pre-fills the bundle name with the server's **mount path** (so the tool name matches its mount point), and lists the live tools for selection. **Create Bundle** writes `.agent/tools/<mount>.js`. `static_mode` is also what lets the *Connect WebDAV Workspace* dialog prefill `http://host:5050/webdav` for a new workspace. On a built single-file `index.html` the endpoint 404s and both affordances disappear silently.

### Overriding MCP `env:` values from the browser

Every key in a server's YAML `env:` map becomes a per-workspace tool setting (**Settings → Security & Tools → <bundle>**): a text field for string values, and a three-way dropdown for booleans — `(server default)` / `true` / `false`. At call time the bundle sends the *overridden* values as query parameters on the SSE connection — `GET /qmd/sse?env.QMD_CONFIG=/tmp/alt.yml&env.QMD_XML=false` — and `mcp_proxy.py` merges them into the subprocess environment.

* **Allow-listed:** only keys already declared in that server's YAML `env:` map are accepted. Unknown `?env.X` keys are ignored and logged by name (`Ignored env override keys (not declared in config)`); applied keys are logged by name only, never by value.
* **Defaults win:** an empty text field and the `(server default)` dropdown entry are not sent at all, so the YAML value still applies. The YAML *values* are never sent to the browser (only key names), which is why booleans offer "server default" instead of pre-selecting one. An explicitly sent empty value *is* an override to empty.
* `--mcp-command` servers declare no env map, so all overrides for them are rejected.
* Browser-side values are stored in `localStorage` and mirrored into `.agent/tools.json` (synced into the workspace, and to SQLite when `--data-dir` is used). Fine for paths and flags — **not** for API keys.

This probe is a one-shot cached `GET`, not another SSE stream, so it does not consume any of the 6 HTTP/1.1 connections per origin mentioned above.

### Process reuse and explicit restart

For clients with the same command and effective declared environment, `mcp_proxy.py` reuses one stdio child instead of terminating it whenever an EventSource closes. The effective environment includes YAML defaults plus only accepted browser overrides; different effective configurations never share a child. The child has one stdout/stderr pump, and JSON-RPC request IDs are routed back to the requesting SSE session rather than broadcast. This means clients of the same configuration share MCP server state, including any mutable state maintained by that server.

An idle child is reaped after **15 minutes without activity**. **Restart MCP** in **Connect MCP** explicitly terminates all cached children for that advertised server and invalidates their sessions. It does not spawn a replacement; the next **Fetch** or tool invocation starts one. The small restart response reports only `restarted` and a generation number—never environment values or command paths.

The existing server-list **Re-scan** action only refreshes advertised information. Neither action reloads YAML, rebuilds routes, or changes commands: restart the Workbench server after editing MCP configuration. Existing generated tool bundles remain compatible because the proxy handles the repeated legacy `initialize` handshake and suppresses duplicate `notifications/initialized` messages.

Each browser MCP tool call still uses its own SSE connection. Browsers commonly allow only six HTTP/1.1 connections per origin, and long-lived SSE streams can occupy them; closing each call's EventSource releases that connection while the child remains cached. For HTTP/2 or HTTP/3 hosting, connection limits differ, but the same lifecycle rules apply.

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
