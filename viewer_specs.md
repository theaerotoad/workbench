# Ion File-Type Viewer Plugin Specification (`VIEWER_SPECS.md`)

This document describes the architecture, metadata schema, sandboxed iframe runtime, host RPC API, and conventions for authoring optional file-type viewer plugins for Ion / Workbench.

---

## 1. Overview & Architecture

File-type viewer plugins let workspaces attach custom, interactive in-tab views to specific file formats (for example: spreadsheet editors for `.csv`/`.tsv`, 3D WebGL viewers for `.stl`/`.glb`/`.gltf`, multi-step LLM/tool workflow runners for `.wf.json`, or alternate game HUDs for `.html`) without modifying core code.

Viewers follow the same security boundary as Ion's agent tools, using a visible sandboxed iframe per open tab instead of a Web Worker:

```text
┌─────────────────────────────────────────────────────────────┐
│  Ion Main Application (unpacked/)                           │
│  - Viewer Registry (static VIEWER_META literal parser)      │
│  - Viewer Host (#filetype-viewer-container, 1 iframe / tab) │
│  - RPC Bridge (path guards, read-only leases, checkpoints)  │
└─────────────────────────────┬───────────────────────────────┘
                              │ postMessage (RPC + Transferables)
┌─────────────────────────────▼───────────────────────────────┐
│  Sandboxed IFRAME (sandbox="allow-scripts")                 │
│  - Opaque Origin (null origin; no allow-same-origin)        │
│  - Blocks localStorage, IndexedDB, cookies, and parent DOM  │
│  - Full DOM, CSS, Canvas, WebGL, and CDN ES module imports  │
│  - Automatically receives Ion theme CSS variables           │
└─────────────────────────────────────────────────────────────┘
```

### Key Characteristics

- **Per-Workspace Storage:** Installed viewers live in `.agent/viewers/<id>.js` with workspace configuration in `.agent/viewers.json` (enabled flags, locks, and per-viewer settings). Both persist to `localStorage` (`viewer_files_<wsKey>`, `viewers_config_<wsKey>`) and automatically sync across devices when `server.py --data-dir` is enabled, as well as in Data → Backup & Restore.
- **Distribution:** Optional server-hosted viewers live in `jsutils/viewers/*.js` and are served via `/api/viewers` and `/jsutils/viewers/<file>.js`. Users can also install from GitHub repositories, drop local `.js` files, or author plugins directly in Settings → File Viewers → Blank (or edit `.agent/viewers/<id>.js` in Monaco with hot-reload on save).
- **Zero Host Evaluation:** `VIEWER_META` is parsed with a strict static literal parser on the host. No plugin JavaScript ever runs in Ion's main `window`.
- **Persistent Tab State:** Switching to Chat or another tab hides the iframe (`display: none`) rather than destroying it, so table scroll/filters, WebGL cameras, and running workflows stay intact. Up to **8 live viewer iframes** are retained simultaneously (LRU-evicted on overflow; dirty tabs and tabs with active LLM streams or tool runs are never evicted).
- **Zero-Copy Binary Transfer:** `api.readBytes()` and `api.readRelatedBytes()` transfer `ArrayBuffer`s over `postMessage` up to **64 MB** per file.

---

## 2. File Anatomy

Every viewer plugin is a single standalone `.js` file with two top-level declarations:

1. **`VIEWER_META`**: A **static JavaScript object literal** defining identity, file matching rules, mode, capabilities, and settings.
2. **`mount(root, api)`**: A function (typically `async`) executed inside the sandboxed iframe that mounts the UI into `root` and may return a cleanup function `() => void`.

Top-level helper functions and constants may live alongside `mount`. The host strips `VIEWER_META` and evaluates the rest of the file inside the sandboxed iframe.

```javascript
// .agent/viewers/my_viewer.js

const VIEWER_META = {
    id: "my_viewer",
    name: "My Viewer",
    description: "Brief description shown in Settings and tooltips.",
    icon: "preview",
    color: "var(--primary)",
    extensions: [".ext"],
    mode: "text",
    defaultView: "viewer",
    capabilities: ["read"],
    settings: []
};

async function mount(root, api) {
    const text = await api.readText();
    root.textContent = text;

    return () => {
        // Optional teardown invoked when the tab closes or reloads
    };
}
```

### Static Literal Requirement for `VIEWER_META`

Because the host parses `VIEWER_META` without `eval`, it must contain only static literals:

- **Allowed:** Plain objects (`{}`), arrays (`[]`), double/single/backtick strings (no `${...}` interpolation), numbers, booleans, `null`, trailing commas, and `//` or `/* */` comments.
- **Not allowed:** Function calls, regex literals (use escaped regex strings for `contentPattern`), variable references, arithmetic expressions, or template literal interpolation.

---

## 3. `VIEWER_META` Specification

| Property | Type | Default | Description |
| --- | --- | --- | --- |
| `id` | `string` | **Required** | Unique identifier matching `^[a-zA-Z_][a-zA-Z0-9_]*$`. Must match the file stem `<id>.js`. |
| `name` | `string` | `id` | Display name shown in Settings, doc-bar badge, Edit/View toggle, and viewer switcher. |
| `description` | `string` | `""` | Short summary displayed in Settings → Browse/Import and tooltips. |
| `icon` | `string` | `"preview"` | Material Symbols Outlined icon name (used in Explorer, tabs, doc-bar, and Settings). |
| `color` | `string` | `"var(--primary)"` | CSS color or Ion CSS variable for the viewer icon. |
| `extensions` | `string[]` | `[]` | Case-insensitive extensions (e.g. `[".csv", ".tsv"]` or `[".wf.json"]`). Leading `.` is normalized if omitted. |
| `pathPatterns` | `string[]` | `[]` | Optional case-insensitive workspace-relative glob patterns supporting `*`, `**`, and `?` (e.g. `["games/**/*.html"]`). |
| `contentPattern` | `string` | `""` | Optional case-insensitive regex string tested against the first 4,096 characters of text files (e.g. `"<!--\\s*@game\\b"`). |
| `mode` | `"text" \| "binary" \| "any"` | `"text"` | `"text"` shares the tab with Monaco Editor (Edit/Render toggle, `Ctrl+S`, dirty dot). `"binary"` replaces the Binary notice without Monaco. `"any"` matches both text and binary files (e.g., ASCII and binary `.stl` or `.gltf`/`.glb`). |
| `defaultView` | `"viewer" \| "edit" \| "manual"` | `"viewer"` | `"viewer"` opens directly in the plugin; `"edit"` opens in Monaco with the plugin one click away; `"manual"` never auto-activates (selectable from the doc-bar viewer switcher). |
| `capabilities` | `string[]` | `["read"]` | Host-enforced permissions: `"read"` (always granted), `"write"`, `"relatedFiles"`, `"writeRelated"`, `"listFiles"`, `"model"`, and `"tools"`. |
| `settings` | `object[]` | `[]` | User-configurable settings rendered in Settings → File Viewers → Installed. |

### Matching Rules

- A viewer must declare **at least one** of `extensions`, `pathPatterns`, or `contentPattern` (otherwise it is marked `broken` and disabled).
- Within each array (`extensions`, `pathPatterns`), entries are combined with **OR**.
- Across matcher types (`extensions` + `pathPatterns` + `contentPattern`), declared matchers are combined with **AND**. For example, `extensions: [".html"]` plus `contentPattern: "<!--\\s*@game\\b"` only matches `.html` files whose header contains `<!-- @game`.
- Viewer files themselves (`.agent/viewers/*.js`) are never matched by viewers, so editing a viewer source file always opens in Monaco.

### Multiple Matching Viewers (Alternate Interfaces)

When more than one text renderer or plugin matches a file (for instance, built-in HTML Render plus a custom Game HUD viewer on `game.html`), Ion automatically renders a viewer `<select>` switcher in `#doc-control-bar`. Non-manual plugins take precedence over built-in renderers; `defaultView: "manual"` plugins appear in the switcher without hijacking the default open behavior.

---

## 4. Viewer Settings (`VIEWER_META.settings`)

Viewers share Ion's tool settings UI (`text`, `number`, `boolean`, `select`; `"model"` is not available as a setting type):

```javascript
settings: [
    {
        key: "hasHeader",
        label: "First row is header",
        type: "boolean",
        default: true,
        description: "Treat row 1 as column titles."
    },
    {
        key: "wireframe",
        label: "Render Mode",
        type: "select",
        options: ["shaded", "wireframe", "normals"],
        default: "shaded",
        description: "Initial mesh shading style."
    },
    {
        key: "pageSize",
        label: "Rows per page",
        type: "number",
        default: 250,
        min: 25,
        max: 5000,
        description: "Maximum rows rendered per page."
    }
]
```

| Type | Extra Properties | Returned by `api.getSetting(key)` |
| --- | --- | --- |
| `"text"` | `default` | `string` |
| `"number"` | `default`, `min?`, `max?` | `number` |
| `"boolean"` | `default` | `boolean` |
| `"select"` | `options` (`string[]`), `default` | `string` |

When the user changes a setting in Settings → File Viewers, all live iframes for that viewer immediately receive `api.onSettingsChanged({ settings })`.

---

## 5. The `mount(root, api)` Runtime API

`root` is the full-viewport `#viewer-root` element inside the iframe (`width: 100%; height: 100%; overflow: auto`).

### File Metadata (`api.file`)

```javascript
api.file = {
    path: "models/part.stl", // Workspace-relative path
    name: "part.stl",        // Basename
    ext: ".stl",             // Lowercase extension including dot (or "")
    size: 482304,            // Size in bytes (0 if unknown)
    readOnly: false          // Reflects multi-tab workspace lease state
};
```

### Reading Files

- **`api.readText() -> Promise<string>`**
  Reads the opened file as text. If a Monaco model is open for the file (including unsaved edits), returns the live Monaco buffer.
- **`api.readBytes() -> Promise<Uint8Array>`**
  Reads the opened file as raw bytes (up to 64 MB, transferred zero-copy). Works for Local FSA, Virtual FS, and WebDAV workspaces.
- **`api.readRelatedText(relPath, opts?) -> Promise<string>`** *(requires `"relatedFiles"`)*
  Reads another workspace file as text (throws if the file does not exist or is a directory). Paths without a leading `/` resolve relative to the opened file's directory unless `{ rootRelative: true }` is passed; paths starting with `/` always resolve from workspace root. Path traversal outside root, protected paths, and `.agent/` paths are rejected.
- **`api.readRelatedBytes(relPath, opts?) -> Promise<Uint8Array>`** *(requires `"relatedFiles"`)*
  Reads another workspace file as raw bytes (up to 64 MB, transferable). Supports `{ rootRelative: true }`. Useful for `.gltf` loading sibling `.bin` buffers/textures or HTML games loading local assets.
- **`api.readRelatedImageDataUrl(relPath, opts?) -> Promise<{ dataUrl: string, path: string }>`** *(requires `"relatedFiles"`)*
  Reads a workspace image file and returns a `data:image/...` data URL along with its normalized workspace path. Enforces path security guards and rejects unreadable or non-image files. Useful for passing workspace images into multimodal `api.chatStream()` calls or rendering thumbnails without manual MIME/base64 conversion.
- **`api.listFiles(opts?) -> Promise<string[]>`** *(requires `"listFiles"`)*
  Returns sorted workspace-relative file paths filtered by Ion's path security guards (excluding protected paths, sensitive user files, and `.agent/`). Optional `opts`:
  - `prefix` (`string`): Filter to files under a directory prefix (workspace-root-relative by default; pass `relative: true` to resolve relative to the opened file's directory).
  - `extensions` (`string[]`): Case-insensitive suffix filter (e.g. `[".md", ".wf.run.json"]`).

### Editing & Saving Files

Write operations on the opened file require `"write"`; writes to other workspace files require `"writeRelated"`. All write operations are rejected host-side when the workspace is read-only.

- **`api.updateContent(text, opts?) -> Promise<boolean>`** *(requires `"write"`, for `mode: "text"`)*
  Updates the tab's Monaco model with `text` and marks the tab dirty (showing the dirty dot and highlighting the doc-bar Save button). Pass `{ save: true }` to also save to disk immediately. Does not echo back to `api.onFileChanged`.
- **`api.writeFile(content) -> Promise<boolean>`** *(requires `"write"`)*
  Writes a `string`, `Uint8Array`, or `ArrayBuffer` directly to disk via Ion's `writeDisk` (recording session checkpoints and syncing Monaco if present), then clears dirty state.
- **`api.writeRelatedFile(relPath, content, opts?) -> Promise<{ path: string }>`** *(requires `"writeRelated"`)*
  Writes a `string`, `Uint8Array`, or `ArrayBuffer` to another path in the workspace (subject to path guards and read-only lease enforcement). Optional `opts`:
  - `rootRelative` (`boolean`, default `false`): Resolve bare paths from workspace root instead of the opened file's directory.
  - `sidecar` (`boolean`, default `false`): When `true`, writes via `rawWrite` (auto-creating parent directories and refreshing the Explorer) without recording a Session Checkpoint entry—ideal for run-state sidecars. When `false`, writes via `writeDisk` so outputs are tracked and revertible in Session Checkpoints.
- **`api.setDirty(dirty) -> Promise<boolean>`**
  Sets or clears the tab's dirty indicator. For `mode: "binary"` viewers with `"write"`, setting `dirty = true` also reveals the doc-bar Save button.
- **`api.setBusy(busy) -> Promise<boolean>`**
  Marks the viewer tab as actively working (`true`) or idle (`false`), pulsing/glowing the tab icon (and the top-bar brand icon) and preventing LRU eviction while busy. Active `api.chatStream()` and `api.runTool()` calls also mark the tab busy automatically; calling `setBusy(true)` around multi-step runs prevents flicker between steps.

### LLM Model & Streaming API *(requires `"model"`)*

All model requests are routed host-side using the provider's configured endpoint URL, `Authorization` header, and `/proxy` setting. API keys and endpoint URLs never enter the sandboxed iframe, and keys are redacted from error messages. Closing or reloading the tab automatically aborts all active streams.

- **`api.listModels() -> Promise<Array<{ id, uuid, provider, name, displayName, contextWindow, vision, type }>>`**
  Returns public metadata for all configured models in Settings → Models. `type`
  is one of `llm`, `type1`, `tts`, `stt`, `image_gen`, `image_edit`, `other`.
- **`api.getActiveModel() -> Promise<{ id, uuid, provider, name, displayName, contextWindow, vision, type } | null>`**
  Returns public metadata for Ion's currently selected active model (or `null` if none is configured).
- **`api.chatStream(req, callbacks?) -> { streamId, abort, promise }`**
  Starts a clean-room chat-completion request with only the messages and parameters passed in `req` (no Ion system prompt, chat history, or tool definitions):
  - `req.model` (`string`, optional): `"active"` (default), a model `id`/UUID, `"provider::model"`, `"provider/model"`, or model name.
  - `req.messages` (`Array<{ role: "system" | "user" | "assistant", content: string | ContentPart[] }>`): Required non-empty message list. `content` may be a plain string or an OpenAI-style multimodal array of `{ type: "text", text: string }` and `{ type: "image_url", image_url: { url: "data:image/..." } }` parts. If any message includes `image_url` parts and the resolved model does not have `vision: true` in Settings → Models, the host rejects before calling the endpoint.
  - `req.params` (`object`, optional): Standard OpenAI-compatible fields (`temperature`, `top_p`, `max_completion_tokens`, `max_tokens`, `reasoning_effort`, `stop`, `response_format`, `presence_penalty`, `frequency_penalty`, `seed`) plus optional `extra` object spread onto the wire body.
  - `callbacks`: Optional `{ onChunk({ streamId, delta, reasoningDelta }), onDone(result), onError({ streamId, error, status, elapsedMs }) }`.
  - Returns `{ streamId, abort: () => Promise<boolean>, promise }` where `promise` resolves with `{ streamId, text, reasoning, usage, finishReason, elapsedMs, model, aborted }`.
- **`api.abortChat(streamId) -> Promise<boolean>`**
  Aborts an in-flight stream started by `api.chatStream`.

### Workspace Tools API *(requires `"tools"`)*

Viewers declaring `"tools"` can inspect and invoke Ion's installed workspace tools (built-ins, custom `jsutils`, and MCP-bundled tools) through Ion's shared sandboxed `worker.js` engine in **headless mode**. All permission checks, argument validation, read-only workspace guards, and tool settings are enforced strictly on the host.

- **`api.listTools() -> Promise<Array<{ name, description, ioKind, permission, builtin, error, parameters }>>`**
  Returns sanitized metadata for every installed tool (`ioKind`: `"read" | "write" | "mixed"`; `permission`: `"always" | "ask" | "never"`). Tool source code, API keys, and internal URLs are never exposed.
- **`api.requestToolApproval(toolNames, opts?) -> Promise<{ approved, grantId?, grantedTools?, blocked?, cancelled?, error?, missing?, broken?, never?, readOnlyBlocked? }>`**
  Validates a list of tool names against the workspace registry, Settings → Security permissions, and read-only lease state:
  - Immediately returns `{ approved: false, blocked: true, error, ... }` if any tool is missing, broken, set to `"never"`, or is a write/mixed tool while the workspace is read-only.
  - If one or more requested tools have permission `"ask"`, opens a single host-owned confirmation dialog listing those tools and their IO kinds.
  - If approved (or if all tools are `"always"`), stores a run-scoped `grantId` on the host view and returns `{ approved: true, grantId, grantedTools }`.
- **`api.revokeToolApproval(grantId) -> Promise<boolean>`**
  Revokes a previously issued run-scoped grant. All grants for a tab are also cleared automatically when the tab closes or reloads.
- **`api.runTool(req, callbacks?) -> { runId, abort, promise }`**
  Executes an installed tool headlessly in `worker.js`:
  - `req.tool` (`string`, required): Registered tool name.
  - `req.args` (`object`, optional): Argument object validated host-side via `validateToolArgs()`.
  - `req.grantId` (`string`, optional): Required when the tool's effective permission is `"ask"`.
  - `req.timeoutSec` (`number`, optional): Per-call timeout override (clamped to `5`–`600` seconds; defaults to Ion's `tool-timeout` setting).
  - `callbacks`: Optional `{ onStatus({ runId, message }), onDone(result), onError({ runId, tool, error, elapsedMs, aborted }) }`.
  - Returns `{ runId, abort: () => Promise<boolean>, promise }` where `promise` resolves with `{ runId, tool, ok, output, summary, images, elapsedMs, aborted }`.
  - **Headless execution guarantees:** `displayHtml` and non-interactive `api.showUI()` HTML frames are ignored and omitted; `api.setHeaderMsg()` streams to `onStatus`; interactive `data-choice` UI prompts (such as `show_options`) fail fast rather than hanging the worker; in-memory image returns (`__imageDataUrl` / `__imagesDataUrls`) are normalized into `images: Array<{ url: string, label: string }>`.
- **`api.abortTool(runId) -> Promise<boolean>`**
  Aborts an in-flight tool execution started by `api.runTool`. Closing or reloading the tab aborts all active tool runs automatically.

### Doc-Bar Actions & Host Utilities

- **`api.setActions(actions) -> Promise<boolean>`**
  Registers up to **6** buttons in `#doc-bar-extra-actions` while this viewer is visible:
  ```javascript
  api.setActions([
      { id: "reset_cam", label: "Reset View", icon: "center_focus_strong", title: "Reset camera" },
      { id: "wireframe", label: "Wireframe", icon: "grid_4x4", active: false }
  ]);
  ```
- **`api.getSetting(key) -> Promise<any>`** / **`api.getAllSettings() -> Promise<Object>`**
  Fetches coerced setting values declared in `VIEWER_META.settings`.
- **`api.showToast(message, kind?) -> Promise<boolean>`**
  Shows a host toast (`"info"`, `"success"`, or `"error"`).
- **`api.copyText(text) -> Promise<boolean>`**
  Copies text via the host Clipboard API (use this instead of `navigator.clipboard` inside the sandboxed iframe).
- **`api.openFile(relPath, opts?) -> Promise<boolean>`**
  Opens a workspace file in a tab (path-guarded; supports `{ rootRelative, line, heading, viewMode, viewerId }`).

### Lifecycle Events

Every `api.on*` listener returns an `unsubscribe()` function.

- **`api.onAction(({ id }) => void)`**
  Called when the user clicks a doc-bar action registered via `api.setActions`. *(For `mode: "binary"` viewers, clicking the doc-bar Save button triggers `{ id: "__save" }`.)*
- **`api.onFileChanged(({ path, source }) => void)`**
  Called when the file changes outside the viewer (Monaco save, diff save, agent tool write, or WebDAV/workspace sync). Self-originated writes are suppressed to avoid echo loops.
- **`api.onThemeChanged(({ theme, classes, vars }) => void)`**
  Called when the user switches theme or accent color. The iframe's root class and `:root` CSS variables are updated automatically before this fires (use this hook to update Canvas/WebGL clear colors). `theme` is `"dark"`, `"medium"` or `"light"`; `classes` is the class string mirrored onto the iframe's `<html>` (`""`, `"theme-medium"` or `"theme-light"`). Prefer keying off the CSS variables rather than `theme` — they are already the resolved values for whichever theme is active.
- **`api.onReadOnlyChanged(({ readOnly }) => void)`**
  Called when multi-tab lease ownership changes. `api.file.readOnly` is updated before this fires.
- **`api.onSettingsChanged(({ settings }) => void)`**
  Called when the user changes any setting for this viewer in Settings.
- **`api.onSaveRequested(() => void)`**
  Called when the user presses `Ctrl+S` / `Cmd+S` inside a `mode: "binary"` viewer. *(In `mode: "text"` viewers, `Ctrl+S` triggers host `saveEditorFile()` directly.)*

---

## 6. Styling, Theme Variables & External Libraries

### Ion Theme Variables

The iframe bootstrap injects Ion's active CSS variables into `:root` and keeps them synchronized live:

- **Surfaces:** `var(--bg-main)`, `var(--bg-panel)`, `var(--bg-input)`, `var(--bg-hover)`, `var(--bg-card)`, `var(--bg-canvas)`
- **Borders:** `var(--border)`, `var(--border-highlight)`
- **Text & Fonts:** `var(--fg)`, `var(--dim)`, `var(--font-mono)`, `var(--font-sans)`
- **Accents & Status:** `var(--primary)`, `var(--primary-rgb)`, `var(--primary-2)`, `var(--accent)`, `var(--green)`, `var(--red)`, `var(--yellow)`, `var(--blue)`, `var(--magenta)`, `var(--orange)`, `var(--purple)`
- **Accent roles** (present only in the medium theme): `var(--primary-text)` for the accent used as text or an icon, and `var(--on-accent)` for ink placed *on top of* an accent fill. In dark and light these are undefined, so `var(--primary-text, var(--primary))` is the safe form.

The root element receives `class="theme-light"` in light mode and `class="theme-medium"` in medium mode; in dark mode it carries no theme class. Because medium is a *dark-variant* theme (light text on mid-dark surfaces), anything that already handles dark keeps working — but if you branch on a hardcoded clear colour, add a `theme-medium` arm rather than letting it fall through to dark's navy.

> Note: `color-scheme` is set from the theme's *variant*, not the theme name — medium maps to `dark`, since `color-scheme` only accepts `light` / `dark` / `only`.

### Importing Third-Party Libraries (CDN / ES Modules)

Ion's Content Security Policy permits scripts and styles from **`https://cdn.jsdelivr.net`** (as well as `blob:` and `data:`):

```javascript
const THREE = await import("[https://cdn.jsdelivr.net/npm/three@0.170.0/build/three.module.min.js](https://cdn.jsdelivr.net/npm/three@0.170.0/build/three.module.min.js)");
```

Pin explicit versions and handle offline/network failures gracefully with a clear fallback message inside `root`.

---

## 7. Security & Workspace Guardrails

- **Opaque Sandbox:** Viewers run inside `<iframe sandbox="allow-scripts">` (no `allow-same-origin`). They cannot read Ion's `localStorage`, IndexedDB, cookies, API keys, or parent DOM.
- **Path Protection:** All file RPCs (`readRelated*`, `writeRelatedFile`, `listFiles`, `openFile`) enforce `isSecurityProtectedPath` (`.git`, `.env`, keys, `.gitignore`), `isSensitiveUserFile` (`models.json`, `config.json`, `tools.json`, `viewers.json`), and block `.agent/` access.
- **Read-Only Leases:** In multi-tab/multi-device read-only mode, `updateContent`, `writeFile`, and `writeRelatedFile` are rejected host-side regardless of UI state.
- **Model Credential Isolation:** Viewers declaring `"model"` only receive public model metadata (`id`, `provider`, `name`, `vision`). Endpoints, API keys, and `/proxy` routing stay strictly on the host, API keys are redacted from error text, and active HTTP streams are aborted immediately if the tab is closed or evicted.
- **Tool Permission & Headless Isolation:** Viewers declaring `"tools"` cannot bypass Settings → Security (`"never"` tools are hard-blocked; `"ask"` tools require a host-confirmed run-scoped `grantId`), cannot run write/mixed tools in a read-only workspace lease, and execute tools headlessly (`displayHtml` omitted, interactive `data-choice` prompts rejected immediately rather than hanging).
- **Locking Viewer Files:** Users can click the lock icon in Settings → File Viewers → Installed to prevent LLM tools from modifying `.agent/viewers/<id>.js`.

---

## 8. Reference Templates

### Example 1: Binary 3D / Canvas Viewer (`mode: "binary"`)

```javascript
const VIEWER_META = {
    id: "binary_inspector",
    name: "Binary Inspector",
    description: "Inspects binary file headers and byte histograms.",
    icon: "memory",
    color: "var(--blue)",
    extensions: [".bin", ".dat"],
    mode: "binary",
    defaultView: "viewer",
    capabilities: ["read"]
};

async function mount(root, api) {
    let rafId = 0;

    async function render() {
        const bytes = await api.readBytes();
        root.innerHTML = "";
        const pre = document.createElement("pre");
        pre.style.cssText = "margin: 0; padding: 16px; font-family: var(--font-mono); color: var(--fg);";
        const preview = Array.from(bytes.slice(0, 64))
            .map(b => b.toString(16).padStart(2, "0"))
            .join(" ");
        pre.textContent = `${api.file.name} (${bytes.byteLength} bytes)\n\nFirst 64 bytes:\n${preview}`;
        root.appendChild(pre);
    }

    api.onFileChanged(() => render());
    await render();

    return () => {
        if (rafId) cancelAnimationFrame(rafId);
    };
}
```

### Example 2: Alternate Interface for Specific HTML Files (`defaultView: "manual"`)

```javascript
const VIEWER_META = {
    id: "game_hud",
    name: "Game HUD",
    description: "Alternate interactive game viewport with FPS overlay and state reset.",
    icon: "sports_esports",
    color: "var(--magenta)",
    extensions: [".html", ".htm"],
    contentPattern: "<canvas\\b",
    mode: "text",
    defaultView: "manual",
    capabilities: ["read", "relatedFiles"]
};

async function mount(root, api) {
    // Mounts only when the user selects "Game HUD" in the doc-bar viewer switcher.
    const html = await api.readText();
    // ... build custom chrome + nested sandboxed frame ...
}
```

---

## 9. Authoring Checklist

- [ ] Is `VIEWER_META` a pure static object literal (no functions, variables, or regex literals)?
- [ ] Does `VIEWER_META.id` match `^[a-zA-Z_][a-zA-Z0-9_]*$` and the filename `<id>.js`?
- [ ] Is at least one matcher (`extensions`, `pathPatterns`, or `contentPattern`) declared?
- [ ] Is `mode` set appropriately (`"text"` for Monaco-backed formats like CSV/HTML, `"binary"` for pure binary formats, `"any"` for hybrid formats like STL/GLB/glTF)?
- [ ] If the viewer is an alternate interface for a common extension like `.html`, is `defaultView: "manual"` or a narrow `pathPatterns`/`contentPattern` used?
- [ ] Are elevated capabilities (`"write"`, `"relatedFiles"`, `"writeRelated"`, `"listFiles"`, `"model"`, `"tools"`) declared only when needed?
- [ ] Does `mount` respect `api.file.readOnly` and subscribe to `api.onReadOnlyChanged`?
- [ ] Does `mount` return a teardown function to cancel `requestAnimationFrame` loops, dispose WebGL renderers/textures, abort streams/tool runs, revoke tool grants, and revoke `URL.createObjectURL` blobs?
- [ ] Are all user/file strings escaped or assigned via `textContent` (avoiding raw `innerHTML` injection)?
- [ ] Do styles use Ion theme CSS variables (`var(--bg-main)`, `var(--fg)`, `var(--border)`, `var(--primary)`) so both dark and light themes look native?
