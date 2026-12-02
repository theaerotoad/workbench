# Implementation Plan: Tool Steps, Image Outputs & Run-Scoped Tool Approval for `*.wf.json` Workflows

## 1. Goal & Scope

Extend Ion/Workbench's sandboxed viewer bridge and `jsutils/viewers/workflow_viewer.js` so workflows can invoke any installed Ion tool—**built-ins** (`read`, `grep`, `find`, `map`, `view_pdf`, `changes`, `preview_image`, `contact_sheet`), **custom `jsutils**` (`duckduckgo_search`, `fetch_url`, `generate_image`, `py_run`, `bash_run`), and **MCP-bundled tools**—directly as deterministic workflow steps.

Core design principles:

* **Deterministic tool orchestration:** Workflow JSON specifies the exact `tool` name and templated `args` (with native JSON type preservation). Even small or local LLMs that struggle with native tool-calling can participate in deep-research, database-lookup, Python/code, or image-generation pipelines by handling only planning and synthesis.
* **Single execution engine:** All tool calls run through Ion's existing `worker.js` sandbox, `validateToolArgs()`, `TOOL_API_METHODS`, and tool settings—zero duplicate tool execution paths.
* **Data-first (ignore `displayHtml`):** Most Ion tools emit rich user-facing `displayHtml` cards designed for the chat log. Workflow runs **intentionally ignore `displayHtml` and live HTML frames**, capturing only the clean text/JSON `output`, lightweight progress status (`setHeaderMsg`), and structured image outputs (`__imageDataUrl` / `__imagesDataUrls`).
* **First-class image handoff (file-based & in-memory):** Ion tools return images in two different ways:
1. **In-memory data URLs** (`__imageDataUrl` or `__imagesDataUrls: [{ url, label }]`) without writing files—e.g. `preview_image`, `contact_sheet`, `view_pdf`, and `py_run` (matplotlib plots).
2. **Workspace files written to disk**—e.g. `generate_image` (writes to `args.filepath`) or `py_run` saving `.png`/`.jpg` outputs.
Workflows handle both cleanly: in-memory returned images are captured on the step (with optional auto-save to disk via `saveImagesDir`), shown as compact thumbnails in the step card, and passable into downstream vision LLM steps alongside workspace image files.


* **Transparent "Allow for This Run" permissions:**
* The workflow header immediately calls out every tool referenced by the workflow (with its installed status, IO kind, and Settings → Security permission: `always`, `ask`, `never`, or `missing`).
* Tools set to **`never`** are hard-blocked.
* Tools set to **`always`** run without extra prompts.
* Tools set to **`ask`** trigger a single host-owned **"Allow for This Run"** confirmation dialog before execution starts (scoped to that run only and revoked when the run finishes, stops, or the tab closes).
* Read-only workspace leases hard-block write/mixed tools host-side.


* **Composable with `forEach` and `dynamicSteps`:** Tool steps work standalone (pre/post-processing), inside `forEach` loops (with bounded parallel concurrency for read-only tools), and inside `dynamicSteps` (guarded by an explicit `allowedTools` allowlist).

---

## 2. Files to Inspect First

Read these files before making edits to match exact signatures and invariants:

| File | What to Inspect |
| --- | --- |
| `unpacked/js/modules/viewers_registry.js` | Add `"tools"` to `VALID_VIEWER_CAPABILITIES`. |
| `unpacked/js/worker.js` | Inspect `runToolInWorker(toolName, toolMeta, args, sessionId, runningBox)`, `toolWorkerPending`, and `handleToolWorkerMessage()` to add a headless execution mode (`opts.headless`, `onHeaderMsg`, external `signal`). |
| `unpacked/js/constants.js` | Inspect `TOOL_API_METHODS.showUI` and `TOOL_API_METHODS.setHeaderMsg` (around lines 1380–1470) so headless runs route `setHeaderMsg` to a callback, ignore non-interactive `showUI` HTML, and fail fast on interactive `data-choice` prompts. |
| `unpacked/js/modules/task_runner.js` | Reference lines 706–722 for how Ion normalizes tool image returns (`resObj.__imagesDataUrls` vs. `resObj.__imageDataUrl`) and builds OpenAI multimodal `image_url` message parts. |
| `unpacked/js/modules/chat_tool_boxes.js` | Reference `executeTool()`, `getToolTimeoutMs()`, and `describeToolAction()` for timeout handling, arg validation, and error formatting parity. |
| `unpacked/js/modules/tools_registry.js` | Inspect `toolRegistry`, `getAllTools()`, `validateToolArgs(name, args, rawArgsStr, parseError)`, and `getToolIOKind(name)`. |
| `unpacked/js/modules/tools_permissions.js` | Inspect `loadToolPermState()` / how effective per-tool permission (`always` / `ask` / `never`) is resolved. |
| `unpacked/js/modules/ui_dialogs.js` | Inspect `confirmDialog(message, opts)` for the host-side "Allow for This Run" modal. |
| `unpacked/js/modules/viewer_host.js` | Add `"tools"` RPCs (`listTools`, `requestToolApproval`, `revokeToolApproval`, `runTool`, `abortTool`), multimodal `chatStream` content-array support + `entry.vision` check, optional `readRelatedImageDataUrl` helper, `activeToolRuns` / `toolGrants` tracking, busy-state integration, and cleanup in `destroyView()`. |
| `unpacked/js/modules/viewers_ui.js` | Add subtle `tools` capability badge alongside `model` and `write`. |
| `jsutils/viewers/workflow_viewer.js` | Add tool step schema validation, typed arg interpolation, top-of-workflow tool callout bar, run-scoped approval flow, tool step execution, `forEach` read-only concurrency, image capture/saving/vision-forwarding, optional `vars`/`setVars`, and lean sidecar serialization. |
| `viewer_specs.md` & `workflow_specs.md` | Document `"tools"` capability, multimodal `chatStream`, host RPCs, and `*.wf.json` tool & image step syntax. |

---

## 3. `*.wf.json` Schema Extensions (Backward-Compatible, `version: 1`)

### A. Static Tool Step

A step is treated as a **tool step** when it defines `"tool"` (mutually exclusive with `"prompt"` / `"messages"`):

```json
{
  "id": "fetch_cover",
  "name": "4. Generate Cover Art",
  "tool": "generate_image",
  "args": {
    "prompt": "{{steps.report.json.image_prompt}}",
    "filepath": "research/{{inputs.slug}}-cover.png",
    "width": "{{inputs.width}}",
    "height": 768
  },
  "timeoutSec": 180,
  "onError": "fail",
  "pauseAfter": false,
  "output": {
    "format": "auto",
    "saveTo": "",
    "saveField": "",
    "saveImagesDir": "",
    "autoSave": false
  }
}

```

#### New Step Fields

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `tool` | `string` | — | Registered Ion tool name (built-in, `jsutils`, or MCP tool name). Mutually exclusive with `prompt` / `messages`. |
| `args` | `object` | `{}` | Argument object passed to the tool. Supports recursive template interpolation with type preservation. |
| `timeoutSec` | `number` | Ion's `tool-timeout` setting | Optional per-step timeout override (clamped to `5`–`600` seconds). |
| `onError` | `"fail" | "continue"` | `"fail"` | `"fail"` stops the workflow on tool error; `"continue"` stores the error text in `steps.<id>.output`, marks the step `warn`/`error`, and lets downstream steps continue (useful for web fetches where 1 of 5 URLs 404s). |
| `output.format` | `"auto" | "markdown" | "text" | "json"` | `"auto"` | `"auto"` pretty-prints valid JSON if parseable, otherwise renders text/markdown. Any returned in-memory images are always shown as a compact thumbnail strip above the text output. (`displayHtml` is ignored.) |
| `output.saveImagesDir` | `string` | `""` | Optional workspace subfolder (e.g., `"research/figures"`). When a tool returns in-memory images (`__imageDataUrl` / `__imagesDataUrls`), automatically decodes and writes them to disk as numbered image files (recorded in Session Checkpoints) and exposes their workspace paths in `steps.<id>.savedImages`. |

### B. `forEach` Tool Loop (With Optional Read-Only Concurrency)

```json
{
  "id": "search",
  "name": "2. Run Web Searches",
  "forEach": {
    "from": "steps.plan.json.queries",
    "maxSteps": 12,
    "concurrency": 3,
    "itemName": "Search {{index}}/{{count}}: {{item}}"
  },
  "tool": "duckduckgo_search",
  "args": {
    "query": "{{item}}",
    "max_results": "{{inputs.results_per_query}}"
  },
  "onError": "continue"
}

```

* **`forEach.concurrency`** (`number`, default `1`, max `5`):
* Only honored for **read-only tools** (`ioKind === 'read'`).
* Write/mixed tools (and LLM steps) always run sequentially (`concurrency = 1`) to preserve file/checkpoint ordering and `{{prev.*}}` semantics.
* Note: When `concurrency > 1`, `{{prev.*}}` is unavailable and resolves to `""`.



### C. `dynamicSteps` With Tool Allowlist (`allowedTools`)

```json
{
  "id": "research_tasks",
  "name": "2. Execute Planned Research",
  "dynamicSteps": {
    "from": "steps.plan.json.tasks",
    "maxSteps": 15,
    "allowedTools": ["duckduckgo_search", "fetch_url"],
    "onError": "continue"
  }
}

```

* **Strict allowlist:** An LLM-emitted task in `tasks[]` may specify `"tool"` + `"args"` **only** if `tool` is explicitly listed in `dynamicSteps.allowedTools`.
* If a planner emits a tool not in `allowedTools` (or `allowedTools` is omitted/empty), expansion marks that task with a clear security error before execution.
* Because `allowedTools` is static in the `.wf.json`, the top-of-workflow banner can list every tool the workflow may invoke upfront—including dynamically spawned ones.

### D. Typed Argument Interpolation (`interpolateArgs`)

Unlike LLM prompts (which are always strings), tool arguments are validated against JSON Schema. Implement a recursive `interpolateArgs(val, fileCache, runtimeCtx)` helper:

1. **Arrays:** Map each element recursively.
2. **Plain objects:** Recursively interpolate every property value.
3. **Strings:**
* If the entire string matches a single template expression `/^\{\{\s*([^}]+?)\s*\}\}$/` and does **not** start with `file:`:
* Resolve via `resolveExpression(expr, runtimeCtx, { strict: true })`.
* Return the **native JS value** (`number`, `boolean`, `array`, `object`, `string`, `null`) without stringifying—so `"max_results": "{{inputs.limit}}"` becomes `5`, and `"files": "{{steps.find.json.paths}}"` becomes `["a.js", "b.js"]`.


* Otherwise (mixed text or `{{file:...}}`), run `interpolateTemplate()` and return the resulting string.


4. **Primitives (`number`, `boolean`, `null`):** Return as-is.

### E. Multimodal Image Outputs & Downstream Vision Steps

Because some tools return images **in memory** (`preview_image`, `contact_sheet`, `view_pdf`, `py_run` plots) while others write **image files to disk** (`generate_image`, `py_run` file writes), workflows support both uniformly:

1. **Capturing in-memory tool images:**
* Normalized on the step state as `st.images: Array<{ url: string, label?: string }>` (matching Ion's `__imagesDataUrls` / `__imageDataUrl`).
* Optionally persisted to workspace files when `output.saveImagesDir` is set (populating `st.savedImages: string[]`), or saved on-demand via a compact **"Save Images"** button on the step card.


2. **Passing images to downstream LLM steps (`images[]`):**
* Any LLM step may declare an optional `images: string[]` array (never inlining raw base64 into `prompt` text):



```json
{
  "id": "analyze_visuals",
  "name": "3. Inspect Rendered Charts & Cover",
  "images": [
    "steps.render_plots.images",
    "steps.pdf_pages.images[0]",
    "file:research/{{inputs.slug}}-cover.png",
    "file:inputs.reference_img"
  ],
  "prompt": "Review the attached figures and verify visual consistency with the report."
}

```

* Supported `images[]` entries:
* `steps.<id>.images` or `steps.<id>.images[N]` (or `<groupId>.images` across a `forEach`/`dynamicSteps` group) → pulls in-memory `{ url, label }` entries directly.
* `file:inputs.<id>` or `file:<workspace-path>` (with template interpolation) → loads the workspace image file as a data URL via host RPC (path-guarded).


* **Vision guard:** If an LLM step resolves ≥ 1 image and the selected model has `vision: false`, fail the step clearly before calling the endpoint (*"Step attaches N image(s), but `<model>` does not have vision enabled in Settings → Models."*).
* **Inspect Prompt:** Shows image count, labels, and compact thumbnail previews instead of dumping raw base64 strings.

### F. Storing Tool Outputs (Files & Internal Variables)

* **To workspace files:**
* Text/JSON tool outputs reuse the exact same `output: { saveTo, saveField, autoSave }` block as LLM steps (writing via `writeDisk` so outputs are recorded and revertible in Session Checkpoints).
* In-memory tool images can be written to disk via `output.saveImagesDir` (using `api.writeRelatedFile` with `Uint8Array` decoded from the data URL).


* **To internal runtime variables (optional lightweight addition):**
* Every step already exposes `{{steps.<id>.output}}`, `{{steps.<id>.json.<path>}}`, `{{steps.<id>.savedTo}}`, `{{steps.<id>.savedImages}}`, and `steps.<id>.images`.
* Optionally support top-level `"vars": { ... }` and per-step `"setVars": { "<name>": "<template>" | { "append": "<template>" } }` so loops or multi-step pipelines can accumulate named values referenced via `{{vars.<name>}}` (stored in runtime state and `.wf.run.json`, never mutating `.wf.json`).



---

## 4. Permission & Safety Model ("Allow for This Run")

All permission checks are **enforced on the host** (`viewer_host.js`), never trusted from the iframe.

### Effective Tool Status Resolution

For every tool name referenced in the workflow (collected statically from all `step.tool` entries and all `step.dynamicSteps.allowedTools` arrays):

| Tool State | Badge in Workflow Header | Behavior on Run |
| --- | --- | --- |
| Not in `toolRegistry` (or `tool.error`) | `missing` (red) | Blocks run before starting; tells user which tool to install in Settings → Tools / MCP. |
| Permission === `"never"` | `blocked` (red) | Blocks run before starting; tells user tool is disabled in Settings → Security. |
| Write/mixed tool while `isWorkspaceReadOnly()` | `read-only` (yellow) | Blocks run before starting (or rejects host-side). |
| Permission === `"ask"` | `ask` (yellow) | Prompts once via host `confirmDialog` when user clicks **Run**. |
| Permission === `"always"` | `always` (green/dim) | Runs automatically when user clicks **Run**; no prompt needed. |

### Host-Enforced Run-Scoped Grant Flow

1. When the user clicks **Run All**, **Run Group**, **Run Step**, or **Run From Here**:
* The viewer collects the deduplicated list of tools required for that execution slice.
* If the slice uses at least one tool, the viewer calls `api.requestToolApproval(toolNames, { title: workflow.title, scopeLabel })`.


2. Host `handleRpc('requestToolApproval')`:
* Validates every tool name against `toolRegistry`, `loadToolPermState()`, `getToolIOKind()`, and `isWorkspaceReadOnly()`.
* Rejects immediately with structured error info if any tool is missing, broken, `never`, or a write/mixed tool in read-only mode.
* Filters to tools whose effective permission is `"ask"`.
* If zero `"ask"` tools: generates a `grantId`, stores `vs.toolGrants.set(grantId, new Set(toolNames))`, and returns `{ approved: true, grantId, grantedTools: toolNames }`.
* If ≥ 1 `"ask"` tools: opens `window.confirmDialog(...)` with a clear summary:
> **Allow tools for this workflow run?**
> Workflow: `workflows/deep-research.wf.json`
> Tools requesting permission:
> • `generate_image` (write)
> • `mcp_sqlite_query` (mixed)
> Approval applies only to this run and is revoked automatically when it finishes or stops.
> `[ Cancel ]` `[ Allow for This Run ]`


* If confirmed: stores `vs.toolGrants.set(grantId, new Set(toolNames))` and returns `{ approved: true, grantId, grantedTools: toolNames }`.
* If cancelled: returns `{ approved: false, cancelled: true }`.


3. When each tool step calls `api.runTool({ tool, args, grantId, timeoutSec })`:
* Host re-verifies tool existence, `never` status, read-only guard, and `validateToolArgs(tool, args)`.
* If effective permission is `"ask"`, host requires `vs.toolGrants.get(grantId)?.has(tool)`. (If missing—e.g. a fallback edge case—host rejects cleanly.)


4. In the workflow's `finally` block (completion, error, or stop), the viewer calls `api.revokeToolApproval(grantId)`. `destroyView(vs)` also clears `vs.toolGrants` and aborts all `vs.activeToolRuns`.

*(Note on `pauseAfter` + **Continue**: Keeping the same `grantId` active while paused—and revoking it on Reset Outputs, Stop, completion, or tab close—avoids re-prompting mid-run when the user clicks **Continue**.)*

---

## 5. Phase 1 — Host-Side Changes

### A. `unpacked/js/modules/viewers_registry.js`

Add `'tools'` to `VALID_VIEWER_CAPABILITIES`:

```javascript
const VALID_VIEWER_CAPABILITIES = new Set([
    'read', 'write', 'relatedFiles', 'writeRelated', 'listFiles', 'model', 'tools'
]);

```

### B. `unpacked/js/worker.js` & `unpacked/js/constants.js` (Headless Tool Execution)

Decouple `runToolInWorker()` from `#chat` DOM boxes without breaking existing chat tool execution:

1. **`unpacked/js/worker.js`:**
* Extend `runToolInWorker(toolName, toolMeta, args, sessionId, runningBox, opts = {})`:
* Store `headless: !!opts.headless` and `onHeaderMsg: opts.onHeaderMsg || null` on the `toolWorkerPending` entry.
* Allow `opts.timeoutMs` override (clamped to `5000..600000`, defaulting to `getToolTimeoutMs()`).
* If `opts.signal` (`AbortSignal`) is provided, listen for `'abort'` to abort the entry's internal `abortCtrl`, clear its timer, resolve with `{ output: 'ERROR: Aborted by user', aborted: true }`, and clean up `toolWorkerPending` (recycling the worker if needed, matching `abortToolRunsForSession`).
* Ensure `handleToolWorkerMessage()` returns `{ output, summary, __imageDataUrl, __imagesDataUrls, aborted }` cleanly when `runningBox` is `null`.




2. **`unpacked/js/constants.js`:**
* In `TOOL_API_METHODS.setHeaderMsg`:
* If `liveEntry?.headless`: call `liveEntry.onHeaderMsg?.(text)` and return `null` (do not touch `box.querySelector('.tool-summary')`).


* In `TOOL_API_METHODS.showUI`:
* If `entry?.headless`:
* For interactive choices (`isInteractive === true`): immediately resolve `{ choice: null, cancelled: true, error: 'Interactive choice prompts are not supported in headless workflow runs.' }` instead of queuing into `pendingUIQueue`.
* For non-interactive calls (both live and final): return `{ choice: null, autoResolved: true }` immediately without touching the chat DOM or storing `displayHtml`.







### C. `unpacked/js/modules/viewer_host.js`

1. **Per-view state:** Add `activeToolRuns: new Map()` (`runId -> { ctrl, toolName }`) and `toolGrants: new Map()` (`grantId -> Set<string>`) to each `vs`.
2. **Update `isViewBusy(vs)`:**
```javascript
function isViewBusy(vs) {
    return !!(vs && !vs.closed && (
        vs.busy ||
        (vs.activeStreams && vs.activeStreams.size > 0) ||
        (vs.activeToolRuns && vs.activeToolRuns.size > 0)
    ));
}

```


3. **Update `destroyView(vs)`:** Abort all controllers in `vs.activeToolRuns`, clear `vs.activeToolRuns`, and clear `vs.toolGrants`.
4. **Multimodal `chatStream` support:**
* Update `sanitizeChatMessages(rawMessages)` to accept `m.content` as either a `string` or an array of parts:
* `{ type: "text", text: string }`
* `{ type: "image_url", image_url: { url: string } }` (validate `url` starts with `data:image/`).


* In `startViewerChatStream(vs, req)`: if any message includes an `image_url` part and `!entry.vision`, throw a clear error telling the user to select a vision-enabled model or enable Vision in Settings → Models.


5. **Workspace image helper (`readRelatedImageDataUrl`):**
* Requires `"relatedFiles"`. Resolves path via `normalizeRelPath(vs.fp, relPath, opts)`, enforces `checkPathGuard(path)`, and delegates to `window.readImageDataUrl(path)` (returning `{ dataUrl, path }`, rejecting if unreadable/not an image). Allows `images: ["file:research/cover.png"]` on downstream LLM steps without needing manual MIME/base64 conversion in the iframe.


6. **Iframe bridge (`buildBootstrapSrcdoc`):**
* Add `activeToolRuns` map in the iframe + event handlers for `toolStatus`, `toolDone`, `toolError`.
* Expose on `api`:
* `api.readRelatedImageDataUrl(relPath, opts)` → RPC `'readRelatedImageDataUrl'`
* `api.listTools()` → RPC `'listTools'`
* `api.requestToolApproval(toolNames, opts)` → RPC `'requestToolApproval'`
* `api.revokeToolApproval(grantId)` → RPC `'revokeToolApproval'`
* `api.runTool(req, callbacks)` → registers `{ onStatus, onDone, onError }`, calls RPC `'runTool'`, returns `{ runId, abort: () => callHost('abortTool', [runId]), promise }`.
* `api.abortTool(runId)` → RPC `'abortTool'`




7. **Host RPC handlers (`handleRpc`):**
* **`listTools`** (requires `"tools"`):
* Reads `window.getAllTools()` (or `window.toolRegistry`) + `window.loadToolPermState()`.
* Returns sanitized metadata for each tool: `{ name, description, ioKind, permission, builtin, error, parameters }`. (No source code, API keys, or internal URLs.)


* **`requestToolApproval`** (requires `"tools"`):
* Implements the run-scoped validation & `confirmDialog` flow described in Section 4.


* **`revokeToolApproval`** (requires `"tools"`):
* Deletes `grantId` from `vs.toolGrants`.


* **`runTool`** (requires `"tools"`):
* Enforces tool existence, non-`never` permission, read-only check for `write`/`mixed` tools, run-scoped grant check for `ask` tools, and `window.validateToolArgs(toolName, args)`.
* Starts headless execution via `window.runToolInWorker(toolName, toolMeta, args, activeSid, null, { headless: true, signal: ctrl.signal, timeoutMs, onHeaderMsg })`.
* Streams `postEvent(vs, 'toolStatus', { runId, message })`.
* On completion, normalizes images identically to `task_runner.js`:





```javascript
const images = (Array.isArray(resObj?.__imagesDataUrls) && resObj.__imagesDataUrls.length)
    ? resObj.__imagesDataUrls.map(im => ({ url: im.url, label: im.label || '' }))
    : (resObj?.__imageDataUrl ? [{ url: resObj.__imageDataUrl, label: '' }] : []);

```

```
 - Determines `ok = !resStr.startsWith('ERROR:')`, omits `displayHtml`, and sends `postEvent(vs, 'toolDone', { runId, ok, output, summary, images, elapsedMs, aborted })` (or `toolError` on fatal throw).
 - Calls `notifyBusyChanged()` on start and in `finally`.

```

* **`abortTool`** (requires `"tools"`):
* Aborts `vs.activeToolRuns.get(runId)?.ctrl`, removes it, calls `notifyBusyChanged()`.



### D. `unpacked/js/modules/viewers_ui.js`

* In `buildViewerRow`: render a subtle `tools` badge (`title="Can invoke installed workspace tools"`) when `caps.includes('tools')`.

---

## 6. Phase 2 — Workflow Viewer Plugin (`jsutils/viewers/workflow_viewer.js`)

### A. Metadata & Capabilities

* Add `"tools"` to `VIEWER_META.capabilities`:
```javascript
capabilities: ["read", "write", "relatedFiles", "writeRelated", "listFiles", "model", "tools"]

```



### B. Schema Validation (`validateWorkflowSchema`)

* Allow a step to define `"tool"` (non-empty string) + optional `"args"` (plain object).
* Reject steps that mix `"tool"` with `"prompt"` or `"messages"`.
* For `forEach`: allow either `prompt`/`messages` **or** `tool` (+ optional `args`). Validate optional `forEach.concurrency` (integer `1..5`).
* For `dynamicSteps`: allow optional `allowedTools` (`string[]`).
* Validate optional `images` (`string[]` on LLM steps), `onError` (`"fail" | "continue"`), `timeoutSec` (positive number), and optional `vars` / `setVars`.

### C. Top-of-Workflow Tool Callout Banner

* Add `toolsCatalog` state populated on mount via `api.listTools()` (plus refreshed on demand via a small `↻` button or when `onFileChanged` fires).
* Implement `collectWorkflowTools(workflow)`: gathers all unique tool names from static `step.tool`, `forEach` `step.tool`, and `dynamicSteps.allowedTools`.
* When `referencedTools.length > 0`, render a compact **Tools Used** strip inside `.wf-header`:
* Shows a chip per tool:
* Tool name + IO tag (`read` / `write` / `mixed`) + permission pill (`always`, `ask`, `never`, or `not installed`).
* Red warning banner if any referenced tool is missing or set to `never`, explaining what to install/enable in Settings.
* Subtle note when `ask` tools are present: *"Tools marked `ask` will prompt once for run approval when you click Run."*





### D. Execution Engine Updates

1. **Run-level tool approval:**
* Before executing a run (`runSequence`), collect all tool names reachable from the starting cursor (or just the single step for `singleStep`).
* If non-empty and not already covered by `activeToolGrantId`, call `api.requestToolApproval(neededTools, { title: workflow.title || wfParts.stem })`.
* If cancelled or blocked, abort cleanly without running any steps.
* Revoke `activeToolGrantId` on completion, error, Stop, Reset Outputs, or unmount (keep active while paused at `pauseAfter` so **Continue** doesn't re-prompt).


2. **`executeToolStep(step)`:**
* Interpolates `step.args` using typed `interpolateArgs()`.
* Calls `api.runTool({ tool: step.tool, args, grantId: activeToolGrantId, timeoutSec: step.timeoutSec }, { onStatus })`.
* Live-updates the step card's status line (`onStatus`) without full DOM re-renders.
* On completion:
* Stores `st.output`, `st.toolSummary`, `st.images`, `st.resolvedArgs`, `st.elapsedMs`.
* If `step.output?.saveImagesDir` is set and `st.images.length > 0` and `!api.file.readOnly`: decodes each image data URL to `Uint8Array`, infers extension from MIME (`png`/`jpg`/`webp`), writes each file via `api.writeRelatedFile(path, bytes, { rootRelative: true, sidecar: false })`, and stores the saved paths in `st.savedImages`.
* If `!done.ok` and `step.onError === 'continue'`, marks `st.error` as a warning and returns `{ ok: true, aborted: false }` so the pipeline continues; otherwise returns `{ ok: false }`.
* Supports `output.saveTo` / `output.saveField` / `output.autoSave` identically to LLM steps, plus optional `setVars`.




3. **Multimodal LLM step payload (`resolveStepPayload`):**
* If `step.images` is non-empty, resolves every entry (`steps.<id>.images`, `steps.<id>.images[N]`, `file:inputs.<id>`, `file:<path>`) into `{ url, label }` items.
* Builds the final user message as an OpenAI content-part array: `[{ type: "text", text }, ...images.map(im => ({ type: "image_url", image_url: { url: im.url } }))]`.
* For sidecar serialization (`redactedMessages`), replaces image data URLs with compact placeholders (`[image: <label or path>]`).


4. **Bounded `forEach` concurrency:**
* When executing a `forEach` group whose step is a tool step with `concurrency > 1` and tool `ioKind === 'read'`:
* Run child steps through a small worker pool (`Math.min(concurrency, 5)`), tracking all active handles in an array so clicking **Stop** aborts every in-flight tool call simultaneously.
* Persist sidecar once per batch/completion to avoid hammering disk writes.




5. **`dynamicSteps` tool task materialization:**
* Inside `expandDynamicGroup()`, if a task object in `tasks[]` specifies `taskObj.tool`:
* Verify `Array.isArray(cfg.allowedTools) && cfg.allowedTools.includes(taskObj.tool)`.
* Materialize a dynamic tool step with `tool`, `args`, `onError`, and `output`.





### E. Step Card UI for Tool Steps

* Header badges: `TOOL` pill (`tool: duckduckgo_search`), IO pill (`read`/`write`/`mixed`), status pill (`Idle` / `Running` / `Done` / `Error`).
* Subbar: hides the Model dropdown (not applicable to tool steps); shows live status text (`onStatus`), `Pause after` checkbox, `Auto-save` checkbox (if `saveTo` declared), image count pill (if `st.images.length > 0`), and elapsed time.
* Action buttons: **Run Step**, **Run From Here**, **Inspect Args** (displays resolved JSON `args` instead of "Inspect Prompt"), **Expand / Collapse**, **Edit**, **Copy**, **Save** (plus **Save Images** when in-memory images exist and haven't been saved yet).
* Output area (no `displayHtml`):
* While running: displays live `toolStatus` text line.
* When done:
* If `st.images.length > 0`, renders a compact scrollable thumbnail strip (`<img>` with label + click-to-open-file if saved, or lightbox preview) above the output text.
* Below that, renders clean pretty JSON / Markdown / raw text `st.output`.




* Sidecar serialization:
* Persist `tool`, `resolvedArgs`, `output`, `toolSummary`, `elapsedMs`, `savedTo`, `savedImages`, `imageMeta: st.images.map(im => ({ label: im.label }))`, `error` (and `vars` if enabled).
* Never write raw base64 image data URLs into `.wf.run.json` so sidecars stay small; if `savedImages` exist, reload thumbnails lazily from disk via `readRelatedImageDataUrl` when inspecting run history.



---

## 7. Phase 3 — Docs & Sample Workflow

1. **`viewer_specs.md`:** Document `"tools"` capability, multimodal `chatStream` content parts, `api.readRelatedImageDataUrl()`, `api.listTools()`, `api.requestToolApproval()`, `api.revokeToolApproval()`, `api.runTool()`, `api.abortTool()`, and host security guarantees (tool permission enforcement, read-only blocking, no interactive `show_options` hangs, `displayHtml` omitted in headless runs).
2. **`workflow_specs.md`:** Add a **Tool Steps & Multimodal Image Outputs** section documenting `tool`, `args` (with typed interpolation rules), `onError`, `forEach.concurrency`, `dynamicSteps.allowedTools`, `output.saveImagesDir`, LLM `images[]` references, optional `vars`/`setVars`, and the "Allow for This Run" permission model.
3. **Sample workflow (`workflows/deep-research.wf.json`):**
* Step 1 (LLM): Plan 4 search queries from `{{inputs.topic}}` → JSON `{ "queries": [...] }` (`pauseAfter: true`).
* Step 2 (`forEach` tool, `concurrency: 3`): `duckduckgo_search` over `steps.plan.json.queries` (`onError: "continue"`).
* Step 3 (LLM): Synthesize a cited Markdown research brief + cover illustration prompt (`saveTo: "research/{{inputs.slug}}.md"`, `autoSave: true`).
* Step 4 (tool, `generate_image`): Generates `research/{{inputs.slug}}-cover.png` as a workspace file.
* Optional Step 5 (multimodal LLM, `images: ["file:research/{{inputs.slug}}-cover.png"]`): Demonstrates inspecting a tool-generated image with a vision model.



---

## 8. Suggested Implementation Batches

1. **Batch 1 — Host Tool Bridge, Headless Worker & Multimodal `chatStream`:**
* `unpacked/js/modules/viewers_registry.js`
* `unpacked/js/worker.js`
* `unpacked/js/constants.js`
* `unpacked/js/modules/viewer_host.js`
* `unpacked/js/modules/viewers_ui.js`


2. **Batch 2 — Workflow Viewer Tool Steps, Image Handling & Approval UI:**
* `jsutils/viewers/workflow_viewer.js`


3. **Batch 3 — Docs & Sample Workflow:**
* `viewer_specs.md`
* `workflow_specs.md`
* `workflows/deep-research.wf.json`



---

## 9. Verification Checklist

* **Tool Callout Banner:** Open a workflow referencing an `always` tool (`duckduckgo_search`), an `ask` tool (`generate_image`), and an uninstalled tool → verify all three show accurate badges in the header.
* **`never` & Missing Guards:** Attempt to run with a missing or `never` tool → verify host rejects immediately with a clear toast/error before any step executes.
* **"Allow for This Run" Flow:**
* Click **Run All** on a workflow with an `ask` tool → verify Ion's `confirmDialog` appears once listing the `ask` tool(s).
* Click **Cancel** → nothing runs.
* Click **Allow for This Run** → tool steps execute cleanly without re-prompting mid-run (including after clicking **Continue** from a `pauseAfter` pause).
* Click **Run All** a second time → verify the previous grant was revoked and the approval dialog appears again.


* **Typed Args & Validation:** Pass numeric (`{{inputs.max_results}}`) and array (`{{steps.plan.json.queries}}`) values in `args` → verify `validateToolArgs()` passes with native JS types rather than stringified values.
* **MCP Tool Compatibility:** Add an MCP-bundled tool (e.g., SQLite / Wikipedia) in a workflow step → verify it appears in `api.listTools()`, runs through `worker.js`, and its output flows into downstream LLM steps via `{{steps.<id>.output}}` / `{{steps.<id>.json.*}}`.
* **No `displayHtml` Noise:** Run tools that normally emit large `displayHtml` cards (`duckduckgo_search`, `generate_image`, `bash_run`) → verify no redundant chat-box HTML is rendered or stored in the workflow step card or sidecar.
* **Image Outputs (Both Patterns):**
* **In-memory images:** Run `view_pdf` (thumbnails) or `py_run` (matplotlib plot) → verify thumbnails render in the step card, `output.saveImagesDir` writes image files to the workspace (revertible in Session Checkpoints), and a downstream LLM step with `images: ["steps.<id>.images"]` sends `image_url` parts when using a vision model (and fails cleanly on a non-vision model).
* **File-based images:** Run `generate_image` writing `research/cover.png` → verify a downstream LLM step with `images: ["file:research/cover.png"]` loads and sends the image cleanly.
* Verify `.wf.run.json` contains **no** embedded base64 blobs.


* **Concurrency & Abort:** Run a `forEach` `duckduckgo_search` step with `concurrency: 3` → click **Stop** mid-flight (and also test closing the tab mid-flight) → verify all in-flight tool runs abort cleanly and the pulsing tab/header busy indicator clears immediately.
* **Read-Only Lease:** In read-only mode, verify read-only tool steps (`duckduckgo_search`, `read`, `view_pdf`) still work while write/mixed tool steps (`write`, `generate_image`) and `saveImagesDir` writes are blocked host-side.

