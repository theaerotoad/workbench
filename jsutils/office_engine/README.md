# Workbench Office Engine

A helper page that converts Office documents (docx/doc/xlsx/xls/pptx/ppt/odt/ods/odp)
to PDF in the browser with [`@matbee/libreoffice-converter`](https://www.npmjs.com/package/@matbee/libreoffice-converter)
(LibreOffice compiled to WebAssembly). The main workbench app sends it conversion
requests and shows the resulting PDF in its normal PDF viewer, `view_office`
tool and `grep`.

## Step 0 (feasibility spike) result

**Failed, as expected.** Chrome 158.0 (Windows 11), `workbench/candidate/` served
without COOP/COEP. The page reported: "Cross-Origin Isolation missing. LibreOffice WASM
needs SharedArrayBuffer." The converter therefore cannot run in the non-isolated main app,
so the separate isolated engine tab is required. `office_host.js` uses the in-page transport
only when `window.crossOriginIsolated` is true.

## Why a separate tab?

The converter needs `SharedArrayBuffer` (WASM pthreads), so it only works on a
cross-origin-isolated page (`COOP: same-origin` + `COEP: require-corp`). The main
app cannot be isolated: it loads CDN scripts, Google Fonts, a `data:` Monaco
worker and sandboxed iframes, and these would break. `server.py` therefore sends
the isolation headers **only** for `/jsutils/office_engine/` and `/assets/`.

## Setup

```bash
python3 scripts/fetch_assets.py fetch libreoffice     # ~240 MB, once
python3 server.py --static-dir unpacked --webdav-dir <ws>
```
Then in workbench, open Settings > Workspace > Office Documents, enable it and click **Start engine**.
Keep the tab that opens. The first start downloads the WASM, which the browser then caches;
the engine uses up to about 1 GB of RAM.

## Protocol (`BroadcastChannel('workbench-office-engine-v1')`)

client → engine
- `{type:'hello', clientId}`: the engine replies with a `status` message.
- `{type:'convert', clientId, reqId, filename, bytes:ArrayBuffer, outputFormat:'pdf'}`

engine → all
- `{type:'status', engineId, state:'loading'|'ready'|'error'|'offline', percent, message, version, isolated, queue}`.
  Sent on every change, in reply to `hello`, and as a heartbeat every 5 s.
- `{type:'result', engineId, clientId, reqId, ok:true, data:ArrayBuffer, mimeType, ms}`
- `{type:'result', engineId, clientId, reqId, ok:false, error, ms}`

Conversions are serialized (FIFO). Only one engine tab may run at a time
(`navigator.locks`, lock name `workbench-office-engine`). On `pagehide` the engine
broadcasts `state:'offline'`.

Note: the server writes Office-engine assets under `/assets/`. Their fetch and serve paths are covered by `tests/test_assets_and_isolation.py` and `tests/test_fetch_assets.py`.
