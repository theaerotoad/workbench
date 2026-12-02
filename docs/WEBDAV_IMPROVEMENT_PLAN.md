# WebDAV Performance & Real-Time Sync Improvement Plan

## 1. Overview & Objectives

When opening workspaces served over WebDAV (primarily hosted locally via `server.py`), users experience two major performance friction points:
1. **High Time-to-Enter (Cold Start)**: Entering a workspace takes several seconds as the frontend recursively traverses directories with sequential N+1 HTTP `PROPFIND` requests and XML DOM parsing.
2. **Heavy Background Polling Chatter**: Periodic polling re-scans the full directory tree and repeatedly issues `GET` requests for the active editor file, consuming CPU and generating continuous network noise.

This plan outlines a phased architecture to:
- Reduce workspace entry time from **3,000–8,000 ms to < 50 ms** (~99% reduction).
- Reduce cold-start network round-trips from **50+ HTTP requests to 1 HTTP request**.
- Eliminate idle background polling chatter entirely using **in-process filesystem watching + Server-Sent Events (SSE)**.
- Retain **100% backward compatibility** with external/standard WebDAV servers (e.g., Nextcloud, Apache, rclone).

---

## 2. Root Cause Analysis

| Bottleneck | Location | Impact |
| :--- | :--- | :--- |
| **Sequential Directory Crawling** | `workspace_core.js` (`fastTraverseDirectory`) | Every directory and subdirectory is queried one by one in serial `for await` loops. A workspace with 25 folders requires 25 sequential HTTP round-trips. |
| **Double Tree Traversal** | `workspace_core.js` (`runSyncWorkspace`) | Calls `prescanGitignoreFiles` followed immediately by `fastTraverseDirectory`. Over WebDAV, every directory is fetched twice per sync cycle. |
| **XML Multi-Status Overhead** | `webdav.js` (`entries`) | Every `PROPFIND` produces an XML string parsed via `DOMParser().parseFromString()` followed by CSS selector querying, adding main-thread serialization delay. |
| **Redundant Active-File Fetching** | `workspace_core.js` (line 640) | Every polling cycle issues a full HTTP `GET` for whichever file is active in Monaco, even if its mtime and size have not changed. |
| **Lack of Change Notifications** | Standard WebDAV protocol | WebDAV does not define push change notifications, forcing the client to repeatedly crawl directory trees to detect external edits. |

---

## 3. Architecture & Solution Design


```

┌─────────────────────────────────────────────────────────────────────────────────┐
│                           BROWSER CLIENT (Ion Frontend)                         │
│                                                                                 │
│   WebDAVDirHandle / workspace_core.js                                           │
│   ┌────────────────────────────────────────┐ ┌──────────────────────────────┐   │
│   │ Fast-Path Tree Discovery               │ │ EventSource (/api/webdav/events) │   │
│   │ 1. GET /api/webdav/tree?path=subfolder │ │ - Real-time push notifications   │   │
│   │ 2. Instantiate handle tree in memory   │ │ - Immediate sync on external     │   │
│   │ 3. (Fallback: standard PROPFIND loop)  │ │   file modifications             │   │
│   └────────────────────┬───────────────────┘ └──────────────▲───────────────┘   │
└────────────────────────┼────────────────────────────────────┼───────────────────┘
│ 1 HTTP Request                     │ Server-Sent Events
▼                                    │
┌─────────────────────────────────────────────────────────────┴───────────────────┐
│                           LOCAL SERVER (server.py)                              │
│                                                                                 │
│   ┌────────────────────────────────────────┐ ┌──────────────────────────────┐   │
│   │ Route: /api/webdav/tree                │ │ Route: /api/webdav/events    │   │
│   │ - os.scandir tree walk in Python       │ │ - watchfiles / watchdog /    │   │
│   │ - Exclude IGNORED_DIRS in kernel/OS    │ │   asyncio mtime scanner      │   │
│   │ - Returns compact JSON manifest        │ │ - Broadcasts SSE events      │   │
│   │ - Scoped to requested subfolder path   │ │ - Debounced change stream    │   │
│   └────────────────────────────────────────┘ └──────────────────────────────┘   │
│   ┌─────────────────────────────────────────────────────────────────────────┐   │
│   │ Existing WSGI WebDAV App (/webdav) via wsgidav (Standard WebDAV Access) │   │
│   └─────────────────────────────────────────────────────────────────────────┘   │
└─────────────────────────────────────────────────────────────────────────────────┘

```

---

## 4. Phased Implementation Roadmap

### Phase 1: Server-Side Fast-Path Manifest (`server.py`)
Add a dedicated, secure manifest endpoint in `server.py` that crawls the physical workspace on disk and returns a full file tree in a single JSON payload.

1. **Endpoint Specification**:
   - **Route**: `GET /api/webdav/tree`
   - **Query Parameter**: `path` (optional subfolder path, e.g., `?path=my-project` or `?path=`)
   - **Security / Path Traversal Guard**:
     ```python
     base_dir = os.path.abspath(args.webdav_dir)
     requested_subpath = request.query_params.get("path", "").strip("/\\")
     target_dir = os.path.abspath(os.path.join(base_dir, requested_subpath))
     if os.path.commonpath([base_dir, target_dir]) != base_dir or not os.path.exists(target_dir):
         return JSONResponse({"error": "Invalid or forbidden path"}, status_code=403)
     ```
   - **Fast Traversal Logic**:
     - Use `os.scandir` to recursively inspect entries.
     - Skip ignored directories immediately at the OS level (`.git`, `node_modules`, `__pycache__`, `venv`, `.venv`, `target`, `build`, `dist`).
     - Collect relative paths (relative to `target_dir`), file sizes, modification timestamps (`mtime`), and binary flags.
   - **Payload Shape**:
     ```json
     {
       "root": "my-project",
       "mtime": 1718000000.123,
       "entries": [
         { "path": "package.json", "kind": "file", "size": 1240, "mtime": 1718000000 },
         { "path": "src", "kind": "directory" },
         { "path": "src/index.js", "kind": "file", "size": 4320, "mtime": 1718000000 }
       ]
     }
     ```

2. **Performance Gain**:
   - A workspace with 500 files across 30 directories executes in **< 5 ms** in Python, serialized and delivered over loopback in **~10 ms total**.

---

### Phase 2: Client Fast-Path Integration (`webdav.js` & `workspace_core.js`)
Wire the client to leverage the JSON manifest when available, falling back gracefully to standard `PROPFIND` traversal for remote/generic WebDAV servers.

1. **Manifest Probe in `WebDAVDirHandle`**:
   - In `WebDAVDirHandle`, add a method `fetchFastTree()`:
     - Derives the subfolder path relative to the WebDAV root.
     - Attempts `GET /api/webdav/tree?path=${encodeURIComponent(subpath)}`.
     - If the response is HTTP 200 with valid JSON:
       - Maps the returned `entries` directly into the `targetMap`.
       - Instantiates `WebDAVFileHandle` and `WebDAVDirHandle` instances synchronously without network calls.
       - Returns `true` (fast-path succeeded).
     - If the response is HTTP 404, 500, or network failure (e.g., when pointing to an external WebDAV server):
       - Returns `false` (proceed to standard traversal).

2. **Deduplicate Traversal in `workspace_core.js`**:
   - Merge `prescanGitignoreFiles` into the single traversal pass:
     - When inspecting a folder (either via fast-path or during fallback traversal), read `.gitignore` rules before scanning child entries, eliminating the redundant first crawl.

3. **Concurrency for Fallback Traversal**:
   - For generic WebDAV servers without `/api/webdav/tree`, replace serial recursion in `fastTraverseDirectory` with bounded parallelism (concurrency limit of 6 using `Promise.all`), speeding up fallback traversal by 3x–5x.

---

### Phase 3: Active-File & Polling Optimization (`workspace_core.js`)
Eliminate wasteful network I/O during idle and active editing sessions.

1. **Active Editor Tab mtime/Size Verification**:
   - In `runSyncWorkspace()`, before calling `readFileContent(fp)` on the open tab:
     - Compare the file's current `mtime` and `size` against `registry.meta[fp]`.
     - Skip the HTTP `GET` if neither the size nor the timestamp has changed.
2. **Page Visibility Awareness**:
   - Listen to `document.addEventListener('visibilitychange', ...)`:
     - When `document.hidden === true` (tab backgrounded or browser minimized), pause polling completely.
     - When `document.hidden === false`, trigger an immediate lightweight sync check.

---

### Phase 4: Real-Time Filesystem Watching via SSE (`server.py` + `webdav.js`)
Replace client polling with real-time push events from the server.

1. **Server-Side Watcher**:
   - Implement an async filesystem watcher in `server.py`:
     - Utilize `watchfiles` (built on Rust `notify`) if available, with a clean fallback to a lightweight background mtime scanner.
     - Debounce file events by 150 ms to coalesce batch writes from compilers, git checkouts, or external editors.
2. **SSE Endpoint (`/api/webdav/events`)**:
   - Clients connect via `EventSource('/api/webdav/events?path=' + encodeURIComponent(subpath))`.
   - On change, server yields:
     ```
     event: change
     data: {"type": "modify", "path": "src/App.js", "mtime": 1718000050}
     ```
3. **Client SSE Listener**:
   - When an SSE event is received:
     - If the change was initiated by the agent (matches current `wsMutationEpoch`), ignore to prevent loopback cascades.
     - Otherwise, schedule a debounced `syncWorkspace(true)`.
   - If SSE disconnects or is unsupported, client falls back to the low-frequency idle polling timer (30s interval).

---

## 5. Decision Log & Safeguards

| Concern | Resolution |
| :--- | :--- |
| **Subfolders on WebDAV Share** | The server checks `os.path.commonpath` to ensure strict confinement within `args.webdav_dir`. The subpath is resolved relative to the server's root. |
| **No Stale-Tree Rendering** | We do not render unvalidated IndexedDB cache prior to sync. Because Phase 1 completes in ~10–20 ms, the tree displays authoritative, fresh data almost immediately. |
| **External WebDAV Compatibility** | If `/api/webdav/tree` or `/api/webdav/events` returns 404/error, the client automatically defaults to standard WebDAV RFC4918 methods (`PROPFIND`, HTTP polling). |
| **Agent vs. User Edit Race Conditions** | Mutex/epoch tracking (`wsMutationEpoch`) prevents server-pushed SSE change events from clobbering in-flight agent file tool executions. |

---

## 6. Verification & Test Plan

1. **Entry Speed Benchmark**:
   - Measure `performance.now()` in `setWorkspace()` from handle selection to `renderExplorerTree()`.
   - Verify cold-start loads in < 50 ms for workspaces with 500+ files.
2. **Network Traffic Audit**:
   - Open Browser DevTools Network tab on workspace open.
   - Verify exactly **1 request** (`/api/webdav/tree`) occurs instead of dozens of `PROPFIND` requests.
3. **Subfolder Scoping**:
   - Test connecting to root `/webdav` and subfolder `/webdav/my-subfolder/`.
   - Ensure paths in `registry.meta` are properly relative to the workspace root and files can be read/written by tools.
4. **SSE Event Reactivity**:
   - Edit a file externally via terminal (`echo "test" >> file.txt`).
   - Confirm Monaco/Explorer detects the change within 100 ms without polling lag.
5. **Fallback Test**:
   - Simulate an external WebDAV server by temporarily disabling the `/api/webdav/tree` route.
   - Verify workspace loads successfully via standard `PROPFIND`.
