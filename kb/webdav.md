---
title: WebDAV
tab: webdav
order: 30
summary: Mount a real project folder over HTTP, in any browser
---

# WebDAV

WebDAV lets workbench read and write real project folders over HTTP. It works in Firefox, Safari and Chromium alike, which makes it the only way to get disk access outside Chromium — see [browser support](./browser-support.md).

## Start a server

workbench ships one:

```bash
python3 server.py --config workbench.yml
```

Generate that file once with `python3 server.py --setup`, or start with `--static-dir unpacked --webdav-dir ~/projects/my-app --kb-dir kb` on the command line instead.

Then **Connect WebDAV** in the left rail, and use `http://127.0.0.1:8000/webdav/<folder>/`. When the app is served by that same `server.py`, the dialog prefills the URL for you.

rclone is a good alternative:

```bash
rclone serve webdav ./projects --addr 127.0.0.1:8000
```

## URL format

```
http://127.0.0.1:8000/webdav/<folder>/
```

The trailing slash matters. `Root Folder Path` in the dialog is appended to the URL's own path and is created if missing.

## CORS

The browser talks to the WebDAV server directly, so the server must allow the origin workbench is served from, and these methods:

`PROPFIND`, `GET`, `PUT`, `DELETE`, `MKCOL`, `MOVE`, `COPY`, `OPTIONS`, `HEAD`

`server.py` sets permissive CORS itself. Third-party servers usually need a flag. If a connection hangs rather than failing, that's almost always CORS, not auth.

## Credentials

Username and password are stored in `recent_folders_json` in your browser, in plain text, because the browser needs them for every request. Treat that browser profile as holding those secrets. Don't use WebDAV credentials you care about on a shared machine.

## Sessions and history

Each WebDAV workspace's conversations are namespaced under a storage key derived from its URL, path and name. That's why the start screen deliberately offers no rename: renaming an entry would recompute that key and orphan the workspace's history. Editing the entry from the workspace switcher keeps the key pinned when one exists.

## Next

- [Workflows](./workflows.md) — what to do once you're in
- [Keyboard shortcuts](./shortcuts.md)
