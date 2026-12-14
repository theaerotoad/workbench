---
title: Browser Support
tab: browser
order: 90
summary: What each browser can open, and what to do when a folder won't reopen
---

# Browser Support

## What each browser can open

| Capability | Chromium (Chrome, Edge, Brave, Arc) | Firefox | Safari |
| --- | --- | --- | --- |
| Local folder from disk | ✅ | ❌ | ❌ |
| Virtual workspace | ✅ | ✅ | ✅ |
| WebDAV workspace | ✅ | ✅ | ✅ |
| `server.py` persistence | ✅ | ✅ | ✅ |

Local folders use the **File System Access API** (`showDirectoryPicker`), which
only Chromium implements. In other browsers the app detects this, marks the
document `html.no-fsa`, hides the **Open Folder** button and shows a note. That
is expected behaviour, not a bug.

**Use a local WebDAV server for full disk access in any browser** — see
[WebDAV](./webdav.md).

## "Open Folder" also needs a secure context

The API requires `https://` or `http://localhost`. Opening `index.html` from
`file://`, or serving over plain HTTP from another host, will disable it even in
Chromium.

## A folder that won't reopen

For a local folder, workbench stores a `FileSystemDirectoryHandle` in IndexedDB.
Handles expire, and the browser may require you to re-grant permission. If you
click a local workspace and the OS folder picker opens instead, that's the app
recovering: pick the same folder again and it re-registers.

Deleting a local folder from disk leaves a dead catalog entry. Remove it from the
start screen (hover a row in the left rail, click ✕) and re-add it when the
folder is back.

## Storage limits

Virtual workspaces and conversations live in IndexedDB. Browsers can evict storage
under disk pressure; Chromium apps normally ask for persistent storage but it isn't
guaranteed. Anything you care about long-term belongs in a real folder — over
WebDAV if your browser can't open one directly. With `server.py --data-dir`, state
is additionally persisted server-side in SQLite, which is the durable option. See
[workflows](./workflows.md) for the storage map.

## WebDAV hangs instead of failing?

Almost always CORS rather than credentials. Details in
[WebDAV](./webdav.md#cors).
