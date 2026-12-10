# Office → PDF via server-side LibreOffice

Status: implemented. Phase 0 (manual smoke test on the target machine) is **not yet recorded**.

## Phase 0 record (to fill in)

| Item | Value |
|---|---|
| Machine / OS | _TBD_ |
| `soffice` path | _TBD_ (user reported `/usr/bin/soffice`) |
| `soffice --version` | _TBD_ |
| Smoke test (13.2 MB deck) time to PDF | _TBD_ |

## Design

- `office_convert.py` (stdlib only): finds `soffice`, validates filenames, builds the command, runs one conversion in its own temp directory and profile, and cleans up.
- `server.py`:
  - `GET /api/convert/office/status` returns `{available, path, version, maxBytes, timeoutSec}`.
  - `POST /api/convert/office?filename=<name>` takes the raw bytes and returns `application/pdf`, or JSON `{error, code}` with the matching status.
- The client (`unpacked/js/modules/office_host.js`) uses the server as its only transport. It caches results in memory and in Cache Storage, keyed by LibreOffice version and file identity.
- The old WASM engine (`jsutils/office_engine/`), the `/assets` mount, `/api/assets`, `scripts/fetch_assets.py`, and the cross-origin isolation middleware were removed. The fetched `candidate/static/libreoffice/` files were deleted.

## Conversion command

```
soffice -env:UserInstallation=file:///<tmp>/profile \
  --headless --norestore --nolockcheck --nologo --nofirststartwizard \
  --convert-to pdf --outdir <tmp>/out <tmp>/in/input.<ext>
```

Each run gets a fresh `mkdtemp` directory, so profiles never share a lock. `SAL_USE_VCLPLUGIN=svp` is set so no display is needed on Linux.

## Limits (defaults)

| Setting | Default | Flag |
|---|---|---|
| Max file size | 400 MB | `--office-max-mb` |
| Conversion timeout | 180 s | `--office-timeout-s` |
| Concurrent conversions | 1 | `--office-concurrency` |
| Extra allowed origins | none (same-origin only) | `--office-allowed-origin` (repeatable) |
| Binary | auto | `--soffice-path`, or `$WORKBENCH_SOFFICE`, or PATH and standard install locations |

A request is rejected with 413 before its body is buffered when `Content-Length` is over the limit, and again while streaming if the body grows past it.

## Security

- `CORSMiddleware` allows every origin, so the conversion routes check `Origin` and `Sec-Fetch-Site` themselves. The rule is same-origin unless an extra origin is listed.
- Filenames are validated and never used as paths. Only the extension whitelist applies.
- Macros are not enabled by the command. LibreOffice's default macro security applies.
- On timeout, the whole process group is killed (`taskkill /T` on Windows).
- The server must stay bound to `127.0.0.1`.

## Open items

- **Cross-origin access, if the app is ever served elsewhere.** The current rule is same-origin only. Serving the app from another host means adding that host with `--office-allowed-origin`. Otherwise it fails with 403.
- **Shared server.** Multiple users would need a queue, auth, and per-user temp handling. None of that is in scope.
- **Windows process handling.** `taskkill` on timeout is untested. Test it in Phase 0.
- **Tests not yet run in the authoring environment.** See the final message.
