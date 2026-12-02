# Implementation Plan: `*.wf.json` LLM Workflow Viewer Plugin

## 1. Goal & Scope

Build a clean-room, multi-step LLM **Workflow** viewer plugin (`jsutils/viewers/workflow_viewer.js`) for **`*.wf.json`** files on top of Ion/Workbench's sandboxed file-type viewer system.

Core design principles:

* **Pure LLM execution:** Workflows make direct, self-contained LLM chat-completion calls with zero hidden chat history, no Ion default system prompts, and no agent tool calling in v1. The `.wf.json` file (and user overrides in the UI) controls the exact messages and parameters sent to the model.
* **User-initiated only:** Opening a `*.wf.json` file never auto-runs. Execution begins only when the user clicks **Run All** or **Run Step**.
* **Active model by default:** Steps default to Ion's currently selected model (`"active"`), with optional per-step JSON hints and UI model override dropdowns. All requests route host-side using the provider's configured endpoint, auth, and `/proxy` setting—API keys and endpoint URLs never enter the sandboxed iframe.
* **Tier 1 & Tier 2 workspace file I/O:** Workflows can pick/read workspace files as inputs (Tier 1), save outputs manually (Tier 1), and optionally auto-save step outputs to declared paths (Tier 2). All reads/writes obey Ion's path security guards, read-only workspace leases, and session checkpoints.
* **Run-state sidecars in `runs/`:** Configurable in the UI header, defaulting to saving one JSON sidecar per run under `<workflow-dir>/runs/<workflow-stem>/<timestamp>.wf.run.json`, with a **Run History** dropdown to inspect/reload past runs.
* **Authoring in Monaco (v1):** Uses the existing **Edit | Workflow** doc-bar toggle (`mode: "text"`), with a starter template generator inside the viewer when a `.wf.json` file is empty.

---

## 2. Files an Implementing LLM Must Inspect First

Before writing code, read these files to match Ion's exact conventions, proxy behavior, and RPC patterns:

| File | Why It's Needed |
| --- | --- |
| `unpacked/js/modules/viewers_registry.js` | Add new capabilities (`"model"`, `"listFiles"`, `"writeRelated"`) to `VALID_VIEWER_CAPABILITIES`. Verify extension matching (`endsWith('.wf.json')`). |
| `unpacked/js/modules/viewer_host.js` | Add host RPC methods (`listModels`, `getActiveModel`, `chatStream`, `abortChat`, `listFiles`, `writeRelatedFile`), streaming `postEvent` delivery, and stream abort cleanup inside `destroyView()`. |
| `unpacked/js/modules/task_runner.js` | **Critical:** Inspect how Ion builds chat-completion URLs, attaches `Authorization` headers, handles `useProxy` (`/proxy` + `x-proxy-target`), passes `reasoning_effort`, parses SSE `data:` chunks (including `reasoning` / `reasoning_content` / `usage`), and handles non-streaming or error responses. Reuse this exact logic. |
| `unpacked/js/models.js` | Inspect `getAllModelEntries()`, `findModelEntryById()`, `findModelEntryFlexible()`, `getCurrentModelInfo()`, and provider object shape (`url`, `key`, `useProxy`, `name`, `uuid`, `vision`). |
| `unpacked/js/constants.js` | Reference `TOOL_API_METHODS.listModels`, `TOOL_API_METHODS.callModel`, and `TOOL_API_METHODS.listFiles` for security filters and path guards. |
| `unpacked/js/fs_core.js` | Check `writeDisk(path, content, opts)` to confirm parent directory auto-creation and checkpoint behavior (and whether sidecars should use `rawWrite` vs. `writeDisk`). |
| `unpacked/js/modules/ui_layout.js` | Confirm how `mode: "text"` viewers receive `onFileChanged`, `updateDocumentControlBar`, and doc-bar actions. |
| `unpacked/js/modules/viewers_ui.js` | Optional small update so Installed viewer rows display capability badges (e.g., `model`, `write`) for transparency. |
| `jsutils/viewers/csv_viewer.js` | Reference for iframe CSS styling using Ion theme variables, doc-bar actions, and `mount(root, api)` conventions. |
| `docs/VIEWER_SPECS.md` | Update documentation with the new capabilities, RPC methods, and `"any"` mode. |

*(Note: `server.py` already serves all `jsutils/viewers/*.js` files via `/api/viewers` and `/jsutils/viewers/<file>`, so no backend changes are required.)*

---

## 3. Agreed `*.wf.json` File Format

Note that `*.wf.json` will **not** accidentally match `*.wf.run.json` sidecars (because `endsWith('.wf.json')` is false for `.wf.run.json`), so sidecar files open normally as plain JSON in Monaco.

### Workflow Schema (v1)

```json
{
  "version": 1,
  "title": "Spec Reviewer",
  "description": "Checks a design spec against constraints and drafts an action plan.",
  "defaults": {
    "model": "active",
    "params": {
      "temperature": 0.4,
      "max_completion_tokens": 4096
    }
  },
  "inputs": [
    {
      "id": "spec",
      "label": "Design Spec",
      "type": "file",
      "accept": [".md", ".txt"],
      "required": true,
      "description": "Workspace file to review"
    },
    {
      "id": "focus",
      "label": "Review Focus",
      "type": "select",
      "options": ["Architecture", "Security", "UX", "Performance"],
      "default": "Architecture"
    },
    {
      "id": "strict",
      "label": "Strict Mode",
      "type": "boolean",
      "default": false
    },
    {
      "id": "notes",
      "label": "Extra Constraints",
      "type": "textarea",
      "placeholder": "Optional context or constraints..."
    }
  ],
  "steps": [
    {
      "id": "critique",
      "name": "1. Identify Gaps",
      "model": "active",
      "system": "You are a candid, concise software architect. Do not pad responses.",
      "prompt": "Focus: {{inputs.focus}} (strict={{inputs.strict}})\n\n--- Document ({{inputs.spec}}) ---\n{{file:inputs.spec}}\n\n--- Extra Constraints ---\n{{inputs.notes}}",
      "params": {
        "temperature": 0.3
      },
      "pauseAfter": true
    },
    {
      "id": "plan",
      "name": "2. Action Checklist",
      "model": "active",
      "prompt": "Convert this critique into a prioritized markdown checklist:\n\n{{steps.critique.output}}",
      "output": {
        "format": "markdown",
        "saveTo": "docs/{{inputs.focus}}-review.md",
        "autoSave": false
      }
    }
  ]
}

```

### Field Reference

* **Top-level:**
* `version`: `1` (required).
* `title` (`string`), `description` (`string`, optional).
* `defaults`: Optional `{ model?: string, params?: Object }` inherited by every step unless overridden.


* **`inputs[]`** (optional; workflow may have zero inputs):
* `id` (`string`, required): Identifier used in `{{inputs.<id>}}`.
* `label` (`string`), `description` (`string`, optional), `required` (`boolean`, default `false`).
* `type`: `"text"` | `"textarea"` | `"number"` | `"boolean"` | `"select"` | `"file"`.
* Type-specific fields: `default`, `placeholder`, `options` (for `select`), `min`/`max`/`step` (for `number`), `accept` (array of extensions like `[".md", ".csv"]` for `file`).


* **`steps[]`** (required, ≥ 1):
* `id` (`string`, required, unique): Referenced by later steps via `{{steps.<id>.output}}`.
* `name` (`string`, optional): Display label for the step card.
* `model` (`string`, optional, default `"active"`): `"active"`, a model UUID, `"provider/model"`, or a model name string (resolved host-side with fallback warning if not found).
* `system` (`string`, optional): System prompt. **Omitted from `messages` completely if empty/unset.**
* `prompt` (`string`, optional): User prompt text.
* `messages` (`Array<{ role: "system" | "user" | "assistant", content: string }>`, optional): Advanced alternative to `system` + `prompt` for few-shot or multi-turn prompts; template interpolation runs on every `content` field. If both `system`/`prompt` and `messages` exist, `messages` takes precedence (or prepend `system` if `messages` has no leading system message).
* `params` (`object`, optional): Merged over `defaults.params`. Supported standard keys: `temperature`, `top_p`, `max_completion_tokens`, `max_tokens`, `reasoning_effort`, `stop`, `response_format`, plus `extra` (object spread onto the wire body for local backends). **Only explicitly defined keys are sent on the wire.**
* `pauseAfter` (`boolean`, default `false`): When running "Run All", pauses after this step finishes so the user can inspect/edit its output before clicking **Continue**.
* `output` (`object`, optional):
* `format`: `"markdown"` | `"text"` | `"json"` (controls rendering in the step card; `"json"` pretty-prints/validates).
* `saveTo` (`string`, optional): Workspace-relative path (supports `{{inputs.<id>}}` interpolation; sanitized against `..` traversal).
* `autoSave` (`boolean`, default `false`): Tier 2 automated write to `saveTo` upon step completion (only when `saveTo` is non-empty and workspace is not read-only).





### Template Interpolation Syntax

Evaluated in the viewer right before each step executes (and for **Inspect Prompt**):

* `{{inputs.<id>}}` — Stringified value of input `<id>` (for `file` inputs, the workspace-relative path).
* `{{file:inputs.<id>}}` — Reads and inlines the text content of the file selected in input `<id>` via `api.readRelatedText()`.
* `{{file:<relative/or/root/path>}}` — Reads and inlines a fixed workspace file path via `api.readRelatedText()`.
* `{{steps.<id>.output}}` — Current output text of a prior step (uses the user's edited text if modified after the step ran).
* Missing/unresolvable file references fail the step cleanly with a clear error message before calling the LLM.

---

## 4. Run State Sidecar Format (`runs/`)

### Storage Location

For a workflow at `<dir>/<stem>.wf.json` (e.g. `workflows/spec-review.wf.json`, where `<dir>` is `workflows` and `<stem>` is `spec-review`; or `<dir>` is `""` at workspace root):

* **Per-run mode (default):** `<dir>/runs/<stem>/<YYYYMMDD-HHMMSS>-<shortId>.wf.run.json`
* **Overwrite-latest mode:** `<dir>/runs/<stem>/latest.wf.run.json`
* **Ephemeral mode:** In-memory only (writes nothing to disk).

*(Implementation note: `writeRelatedFile` should support an internal/optional flag or use `rawWrite` + explorer refresh for sidecars vs. `writeDisk` for user `saveTo` outputs, OR use `writeDisk` consistently—decide based on `fs_core.js` so sidecars don't noisily clutter session diffs unless desired. Always ensure parent directories are created and `isWorkspaceReadOnly()` is respected; if read-only, gracefully fall back to Ephemeral mode with a subtle UI indicator.)*

### Sidecar JSON Shape

```json
{
  "format": "ion-workflow-run",
  "version": 1,
  "runId": "20261202-094512-a3f9",
  "workflowPath": "workflows/spec-review.wf.json",
  "startedAt": 1796233512000,
  "finishedAt": 1796233528400,
  "status": "completed",
  "inputs": {
    "spec": "docs/api.md",
    "focus": "Architecture",
    "strict": false,
    "notes": ""
  },
  "steps": {
    "critique": {
      "status": "done",
      "model": { "id": "...", "provider": "OpenAI", "name": "gpt-4.1" },
      "params": { "temperature": 0.3 },
      "messages": [
        { "role": "system", "content": "..." },
        { "role": "user", "content": "..." }
      ],
      "reasoning": "...",
      "output": "...",
      "edited": false,
      "usage": { "prompt_tokens": 1240, "completion_tokens": 412, "total_tokens": 1652 },
      "elapsedMs": 4210,
      "savedTo": null,
      "error": null
    }
  }
}

```

---

## 5. Host-Side Changes (Phase 1 of Implementation)

Keep host changes minimal, clean, and strictly capability-gated.

### A. `unpacked/js/modules/viewers_registry.js`

1. Expand `VALID_VIEWER_CAPABILITIES`:
```javascript
const VALID_VIEWER_CAPABILITIES = new Set(['read', 'write', 'relatedFiles', 'writeRelated', 'listFiles', 'model']);

```



### B. `unpacked/js/modules/viewer_host.js`

1. **Track per-view active streams:** Add `activeStreams: new Map()` (`streamId -> AbortController`) to each view entry `vs`. Inside `destroyView(vs)`, abort and clear all controllers in `vs.activeStreams` so closing a tab or switching workspaces immediately terminates in-flight LLM requests.
2. **Add iframe bridge methods** in `buildBootstrapSrcdoc`:
* `api.listFiles(opts)` → RPC `'listFiles'`
* `api.writeRelatedFile(relPath, content, opts)` → RPC `'writeRelatedFile'`
* `api.listModels()` → RPC `'listModels'`
* `api.getActiveModel()` → RPC `'getActiveModel'`
* `api.chatStream(req, callbacks)` → generates `streamId`, registers `{ onChunk, onDone, onError }` inside the iframe, calls RPC `'chatStream'`, and returns `{ streamId, abort: () => callHost('abortChat', [streamId]) }` (plus a `promise` that resolves on `chatDone` / rejects on `chatError`).
* Add `chatChunk`, `chatDone`, `chatError` event handlers in the iframe message listener.


3. **Implement host RPC handlers** in `handleRpc(vs, method, args)`:
* **`listFiles`** (requires `"listFiles"`):
* Returns sorted workspace file paths filtered with the exact same guards as `TOOL_API_METHODS.listFiles` (`kind === 'file'`, not `isSecurityProtectedPath`, not `isSensitiveUserFile`, not `isAgentPath`).
* Optional `opts`: `{ prefix?: string, extensions?: string[] }` (note: `prefix` is normalized relative to workspace root, or relative to `vs.fp` if `opts.relative` is true).


* **`writeRelatedFile`** (requires `"writeRelated"`):
* Reject if `window.isWorkspaceReadOnly?.()`.
* Resolve `relPath` via `normalizeRelPath(vs.fp, relPath)` (handles both relative paths and `/root`-relative paths, blocks `..` escape).
* Reject if `checkPathGuard(resolvedPath)` returns an error (blocks protected paths, `.git`, `.env`, `.agent/`, etc.).
* If `opts.sidecar === true`: write via `window.rawWrite(resolvedPath, content)` (ensures parent dirs, updates `registry.meta`, avoids polluting Session Changes/Diffs) and trigger lightweight explorer refresh; otherwise write via `window.writeDisk(resolvedPath, content)` so Tier 2 workflow outputs are recorded in Session Checkpoints and revertible.


* **`listModels`** (requires `"model"`):
* Returns `window.getAllModelEntries().map(e => ({ id: e.uuid, provider: e.providerName, name: e.name, vision: !!e.vision }))`. No URLs or API keys.


* **`getActiveModel`** (requires `"model"`):
* Resolves via `window.getCurrentModelInfo?.()` and returns `{ id: entry.uuid, provider: entry.providerName, name: entry.name, vision: !!entry.vision }` or `null`.


* **`chatStream`** (requires `"model"`):
* Resolve model entry:
* If `!req.model || req.model === 'active'` → active model from `getCurrentModelInfo()`.
* Else try `findModelEntryById(req.model)`, then `findModelEntryFlexible(...)` (supporting `"provider/model"` and bare `"model"`).


* Build the request body cleanly: `{ model: entry.name, messages: sanitizedMessages, stream: true, ...allowedParams, ...(params.extra || {}) }` (include `stream_options: { include_usage: true }` only if matching Ion's `task_runner.js` convention).
* **Proxy & Auth Parity:** Mirror `task_runner.js` verbatim:
* Normalize endpoint URL to `/chat/completions` (respecting existing `/v1` or full endpoint suffixes).
* If the provider/model uses Ion's proxy (`entry.useProxy` / `provider.useProxy`), POST to `/proxy` with header `x-proxy-target: <targetUrl>`, else POST directly to `<targetUrl>`.
* Attach `Authorization: Bearer <entry.key>` if `entry.key` is set.
* Redact `entry.key` from any error text before forwarding to the iframe.


* Stream SSE lines with `TextDecoder({ stream: true })`, forwarding:
* `postEvent(vs, 'chatChunk', { streamId, delta, reasoningDelta })`
* `postEvent(vs, 'chatDone', { streamId, text, reasoning, usage, elapsedMs, model: { id, provider, name }, aborted })`
* `postEvent(vs, 'chatError', { streamId, error, status, elapsedMs })`


* Also handle non-SSE JSON responses gracefully (in case a local server ignores `stream: true`).


* **`abortChat`** (requires `"model"`):
* Looks up `vs.activeStreams.get(streamId)`, calls `ctrl.abort()`, deletes it.





### C. `unpacked/js/modules/viewers_ui.js` (Small Enhancement)

* Display subtle capability badges (`model`, `write`) on installed viewer rows (or in the tooltip/browse preview) so users can see at a glance when a viewer can invoke LLMs or write workspace files.

### D. `docs/VIEWER_SPECS.md`

* Document `mode: "any"`, the new capabilities (`"model"`, `"listFiles"`, `"writeRelated"`), and the new `api.*` methods (`listModels`, `getActiveModel`, `chatStream`, `abortChat`, `listFiles`, `writeRelatedFile`).

---

## 6. Workflow Viewer Plugin (`jsutils/viewers/workflow_viewer.js`)

### Metadata

```javascript
const VIEWER_META = {
    id: "workflow_viewer",
    name: "Workflow",
    description: "Clean-room multi-step LLM workflow runner for *.wf.json files with inputs, live streaming, human-in-the-loop editing, and run sidecars.",
    icon: "account_tree",
    color: "var(--magenta)",
    extensions: [".wf.json"],
    mode: "text",
    defaultView: "viewer",
    capabilities: ["read", "write", "relatedFiles", "writeRelated", "listFiles", "model"],
    settings: [
        {
            key: "defaultRunStorage",
            label: "Default Run Storage",
            type: "select",
            options: ["per-run", "latest", "ephemeral"],
            default: "per-run",
            description: "Where to persist workflow run sidecars by default (can be changed per session in the UI)."
        },
        {
            key: "autoLoadLatestRun",
            label: "Load latest run on open",
            type: "boolean",
            default: true,
            description: "Hydrate inputs and outputs from the most recent sidecar in runs/ when opening a workflow."
        }
    ]
};

```

### UI Layout & Features (Inside Sandboxed Iframe)

1. **Empty / Invalid JSON Handling:**
* If the file is empty/whitespace: show a friendly empty state with a **"Create Starter Workflow"** button that writes a clean 2-step template via `api.updateContent(starterJson)` (and reminds the user they can switch to **Edit** in the doc bar to customize in Monaco).
* If JSON fails to parse or fails schema validation: show a clear, specific validation error card (with line/field hints) without crashing the iframe.


2. **Top Control Bar:**
* Workflow `title` & `description`.
* **Model selector:** Defaulting to `Active (<current model name>)`, with all configured models from `api.listModels()`.
* **Run Storage selector:** `Sidecar (per run)` | `Sidecar (latest)` | `Ephemeral` (disabled/forced to Ephemeral if `api.file.readOnly`).
* **Run History dropdown:** Lists existing `*.wf.run.json` sidecars under `<dir>/runs/<stem>/` via `api.listFiles()`; selecting one loads its inputs, rendered prompts, outputs, and stats into the UI.
* **Primary buttons:** **Run All** / **Continue** (when paused) / **Stop** (while streaming) / **Reset Outputs**.


3. **Inputs Panel (Left column on wide panes, collapsible top section on narrow panes):**
* Renders all `inputs[]` controls (`text`, `textarea`, `number`, `boolean`, `select`, and `file`).
* **`file` input control:** Text input + searchable workspace file dropdown filtered by `accept` extensions (via `api.listFiles()`), plus an **"Open"** icon button (`api.openFile(path)`) to inspect the input file in a tab.
* Validates `required` inputs before starting a run.


4. **Steps Pipeline (Main column):**
* One card per step showing:
* Header: step name, status pill (`Idle` / `Running` / `Paused` / `Done` / `Error`), per-step model badge (with optional override dropdown), `autoSave` target badge (`→ path/to/file.md`), elapsed time & token usage pill.
* Action buttons: **Run Step**, **Run From Here**, **Inspect Prompt** (toggles resolved `system` + `messages` + `params` preview), **Copy Output**, **Save Output** (writes to `output.saveTo` or opens an inline path input).
* Collapsible **Thinking / Reasoning** drawer (shown only if the model emitted reasoning tokens).
* **Output body:** Clean formatted Markdown/JSON/Text preview with an **Edit** toggle (textarea) so users can tweak any step's output before downstream steps consume `{{steps.<id>.output}}`.
* When `pauseAfter: true` triggers during **Run All**, highlight the **Continue** button on the card and in the header bar.




5. **Doc-Bar Actions (`api.setActions`):**
* Register compact shortcuts in Ion's `#doc-control-bar`: **Run** (or **Stop** while running) and **Reload Runs**.


6. **Live Reload & Theme Sync:**
* `api.onFileChanged` re-parses the `.wf.json` definition when edited/saved in Monaco (preserving existing input values where input IDs still match).
* `api.onReadOnlyChanged` updates save/sidecar controls automatically.
* `api.onThemeChanged` keeps dark/light theme styling native via Ion CSS variables.



---

## 7. Implementation Order (Suggested Batches)

1. **Batch 1 — Host Capabilities & Streaming Bridge:**
* `unpacked/js/modules/viewers_registry.js` (add `'model'`, `'listFiles'`, `'writeRelated'`)
* `unpacked/js/modules/viewer_host.js` (implement RPCs, proxy-aware SSE streaming, and stream abort cleanup)
* `unpacked/js/modules/viewers_ui.js` (optional capability badges)


2. **Batch 2 — Workflow Viewer Plugin & Docs:**
* `jsutils/viewers/workflow_viewer.js` (complete `*.wf.json` runner UI, template interpolation, sidecar persistence, starter template)
* `docs/VIEWER_SPECS.md` (document new capabilities & RPCs)


3. **Batch 3 — Sample Workflow & Verification:**
* Create a small sample `sample.wf.json` in a test workspace to validate every path.



---

## 8. Verification Checklist

* **Install & Discovery:** Settings → File Viewers → Browse Viewers shows `workflow_viewer.js`; installs into `.agent/viewers/workflow_viewer.js`.
* **Empty Starter:** Create an empty `test.wf.json` → opens in Workflow viewer with "Create Starter Workflow" → creates valid JSON, marks tab dirty, saves with `Ctrl+S`.
* **Pure LLM & Proxy Parity:** Run a workflow using both a direct provider and a proxy-enabled provider → verify in Network tab that `/proxy` + `x-proxy-target` is used when configured, and that **only** the workflow's declared messages/params are sent (no Ion system prompt or tool definitions).
* **Streaming & Abort:** Confirm tokens stream live, reasoning tokens populate the collapsible thinking block, clicking **Stop** aborts the HTTP request, and closing the tab mid-stream also aborts cleanly.
* **Human-in-the-Loop:** Run a 2-step workflow with `pauseAfter: true` on step 1 → edit step 1's output → click **Continue** → verify step 2 receives the edited text via `{{steps.<id>.output}}`.
* **Tier 1 & Tier 2 File I/O:** Pick a workspace file via `file` input (`{{file:inputs.doc}}`), verify protected paths (`.env`, `.agent/models.json`) are blocked, manually save an output, and test `autoSave: true` (verify it appears in Session Checkpoints and can be reverted).
* **Sidecar Modes:** Run in `per-run` mode → verify `<dir>/runs/<stem>/<timestamp>.wf.run.json` is created and selectable in **Run History** (and opens as plain JSON in Monaco, not as a workflow). Test `latest` and `ephemeral` modes.
* **Read-Only Lease:** When workspace is read-only, confirm `autoSave` and sidecar writes are blocked/disabled cleanly without crashing.

---

## 9. Future Enhancements (Post-v1)

* **Visual Workflow Builder:** Add an in-viewer "Edit Steps / Inputs" visual form editor (dragging/reordering steps, adding inputs) that writes back to the `.wf.json` buffer via `api.updateContent()`.
* **Parallel & Fan-Out / Compare Steps:** Run multiple models side-by-side on the same prompt (model eval / bake-off) or map a step across rows of a `.csv` file or a glob of workspace files.
* **Structured Output & JSON Extraction:** Parse JSON outputs from Step N so downstream steps can reference individual fields (`{{steps.extract.json.summary}}`) or drive conditional branching (`when: "{{steps.classify.json.severity}} == 'high'"`).
* **Iterative / Loop Steps:** Support stateful turn loops (e.g., draft → critique → revise up to N rounds, or interactive turn-based simulations/games).
* **Multimodal Inputs:** Allow `image` / `pdf` input types leveraging Ion's existing `readImage` / `pdfText` / `pdfRenderPage` host helpers when the selected model supports vision.
* **Tier 3 Agentic Steps (Optional):** Opt-in step mode that allows a specific step to invoke an allowlisted subset of Ion's workspace tools (`read`, `grep`, `find`, `map`) while keeping other steps pure LLM calls.
* **Workflow Templates & Sharing:** One-click "New Workflow from Template" in the Explorer or Command Palette, plus optional `.wf.json` export/import of prompt presets.
