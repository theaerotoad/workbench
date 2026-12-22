# Subagents Implementation Plan (Repo Exploration & Deep Research)

This document specifies the architecture, UX, settings, prerequisite concurrency and message-sanitization fixes, and phased implementation plan for adding **isolated, read-only subagents** (`explore` and `research`) to Ion.

---

## 1. Goals & Product Decisions

1. **Unified Tool Interface:** Expose a single built-in `subagent` tool with a `profile` field (`"explore"` | `"research"`) and lifecycle `action` (`"run"` | `"status"` | `"wait"` | `"cancel"`).
2. **User-Controlled Execution Settings:** Add a **Subagents** settings section allowing the user to configure:
   - **Subagent Model** (defaults to a user-selected model, falling back to the active chat model when unset or deleted).
   - **Allow Async (Background) Subagents** (toggle; when off, subagents run synchronously and async fields/actions are stripped from the schema).
   - **Allow Multiple Concurrent Subagents** (toggle) + **Max Concurrent Subagents** limit.
   - **Max Turns per Subagent** and **Max Runtime (Wall-Clock Timeout)** guardrails.
3. **Async Wait, Check & Auto-Wake:** When async is enabled, the parent agent can continue working, poll via `status`, block via `wait`, or finish its turn—automatically waking the parent session once pending background subagents finish.
4. **Read-Only Permissions (`ask` Mode + `load_skill`):** Subagents inherit the tool set and permissions configured for Ion's `"ask"` mode, strictly filtered to read-only non-interactive tools, while explicitly permitting `load_skill`.
5. **Live Read-Only Thread Tabs:** Each subagent gets a dedicated read-only tab (`subagent:<id>`) in `#tabs-bar`, rendered inside `#editor-view` so it works seamlessly side-by-side in Split View with zero CSS grid changes.
6. **In-Memory Only (v1) — superseded for run logs:** Subagent transcripts and tabs are ephemeral (not persisted to IndexedDB); only the compressed summary and token stats returned to the parent persist inside the parent chat's tool result card. Finished runs are additionally written as workspace files under `.agent/subagent/runs/` (`.md` report, plus an optional `.json` trace when enabled) by `modules/subagents_persist.js` — see `.agent_plan.md` (Subagent Trace Persistence, v2).

---

## 2. Architectural Constraints Found in Codebase

Design choices below directly account for nine verified structural properties of Ion:

| Constraint | Location | Design Resolution |
| :--- | :--- | :--- |
| Sandboxed tool worker has no `api.runTool` bridge and `api.callModel` is non-streaming. | `unpacked/js/worker.js`, `constants.js:686-750` | Register `subagent` as a built-in tool for permissions/modes/UI, but intercept it in `executeTool()` (`chat_tool_boxes.js:148`) and run orchestration on the host in `subagents_core.js`. |
| Single shared tool worker iframe; `abortToolRunsForSession()` terminates it for *all* active runs, and `state_manager.js` snapshot-exports `toolWorker`/`toolWorkerOutbox`. | `worker.js:153-228`, `chat_tool_boxes.js:12-36`, `state_manager.js:186-191` | Generalize `worker.js` to keyed worker pools (`poolKey`), audit direct `toolWorker` references across `state_manager.js` / `constants.js` / `chat_input.js`, and isolate each subagent in its own `subagent:<id>` pool torn down on completion/abort. |
| `permQueue` mismatch (`refreshPermBanner()` uses `find()`, `closePerm()` uses `shift()`) and invisible background-session prompts. | `tools_permissions.js:159-168, 280` | Switch `permQueue` resolution to identity-based removal (`reqId`), cancel *all* session requests on abort, badge subagent prompts in `#perm-banner`, add a single prioritized `#statusbar` pill for cross-session approval alerts, and auto-deny timed-out subagent prompts as a recoverable tool error. |
| `sanitizeMessages()` shallow-clones all keys (`{ ...m }` at `:830`, `...tc` at `:842`) and does **not** merge consecutive `user` messages outside tool blocks. | `chat_input.js:813-855` | Allowlist outgoing message/tool-call keys (stripping `id`, `synthetic`, `syntheticKind`) and add consecutive-`user` message merging using `repairToolBlocks`'s mixed string/parts-array logic (`:791-801`) so strict chat templates (e.g. Mistral/Devstral) never receive back-to-back `user` roles. |
| `reconcileWorkspaceTools()` inherits new built-in permissions/locks from `toolsDefaults()`, not `BUILTIN_TOOL_NAMES`. | `tools_registry.js:113-114`, `constants.js:44-79` | Add `subagent: 'always'` to `toolsDefaults().permissions` and `subagent: false` to `toolsDefaults().locks` so existing workspaces migrate automatically with zero noisy prompts. |
| `serializeMessagesForCompression()` truncates `tool` results to 800 chars, and `countConversationMessages()` counts all `user`/`assistant` messages. | `prompt_compression.js:455`, `sessions_storage.js:2-10` | Preserve subagent findings up to `4000` chars during compression serialization (matching `[SUBAGENT REPORT]` / `subagent` tool calls) and exclude `m.synthetic` in `countConversationMessages()`. |
| `headless: true` in `runToolInWorker` discards static `displayHtml`, while `opts.live` calls `#chat`-bound `liveRenderToolBody`. | `constants.js:1398-1412`, `worker.js:144` | Add `captureDisplayHtml: true` + `onLiveHtml` callback to `runToolInWorker`: interactive `data-choice` still fails fast, static HTML is captured on `entry.displayHtml`, and `opts.live` routes strictly to `entry.onLiveHtml` without touching `#chat`. |
| Some `jsutils/` tools (`bash_run`, `py_run`, `generate_image`) declare `"ask"` in `modes` despite mutating disk or requiring interactive UI, and `getToolIOKind` defaults unknown tools to `'read'`. | `jsutils/*.js`, `tools_registry.js:517-558` | Enforce `getToolIOKind(name) === 'read'`, exclude `interactive: true` and `subagent`, apply an explicit mutating/exec denylist, and use an explicit local-tool allowlist for `explore`. |
| `chat_render.js:print()` and `chat_terminal.js` are hardcoded to `#chat` (`term`), while `formatMarkdownSnippet`, `patchMarkdownStream`, `renderToolCallBox`, and `liveRenderToolBody` are container-friendly. | `chat_render.js`, `chat_tool_boxes.js` | Render each subagent's live read-only thread in its own detached DOM root mounted inside `#editor-view > #subagent-view-container`, reusing the container-agnostic helpers directly. |

---

## 3. File Inventory (New & Modified)

Following `docs/SETTINGS_MODAL_PLAN.md` and `docs/TOOLS_PLAN.md` conventions (dedicated modules under ~600 lines, one stylesheet per feature, `AST_EXPORTS` `window.*` + ES `export` pattern):

### New Files
1. `unpacked/tools/subagent.js` — Built-in tool manifest (`TOOL_META`) and stub handler (host-intercepted).
2. `unpacked/js/modules/llm_client.js` — Stateless OpenAI Chat Completions + `/proxy` SSE streaming helper with idle timeout, retry, and abort handling.
3. `unpacked/js/modules/subagents_core.js` — Subagent registry, concurrency semaphore, wall-clock timeout enforcement, profile prompts, tool filtering, execution loop, and two-phase async wake coordinator.
4. `unpacked/js/modules/subagents_ui.js` — Read-only subagent tab surface (`#subagent-view-container`), live streaming transcript renderer (including rich tool cards and inline image thumbnails), parent chat card markup helpers, and `#statusbar-subagents-pill`.
5. `unpacked/styles/subagents.css` — Styling for `#subagent-view-container`, subagent header bar, status pills, tab indicators, `#statusbar-subagents-pill`, `.subagent-wake-notice`, and parent chat subagent summary cards.

### Modified Files
1. `unpacked/index.template.html` — Add `<link>` for `subagents.css`, `<script type="text/plain" id="builtin-tool-src-subagent">`, Subagents settings panel group inside `#settings-pane-workspace`, `#statusbar-subagents-pill` in `#statusbar`, and `#subagent-view-container` inside `#editor-view`.
2. `unpacked/js/constants.js` — Add `'subagent'` to `BUILTIN_TOOL_NAMES` and `TOOL_IO_READ_ONLY`; add `subagent: 'always'` to `toolsDefaults().permissions` and `subagent: false` to `toolsDefaults().locks`; add `subagent-*` keys to `CONFIG_DEFAULTS`; update `TOOL_API_METHODS.showUI` (`constants.js:1394-1476`) for `captureDisplayHtml` and `onLiveHtml` routing.
3. `unpacked/js/state_manager.js` — Replace snapshot-exported single-worker globals (`toolWorker`, `toolWorkerOutbox`) with `toolWorkerPools` (`Map`) while auditing every direct reference.
4. `unpacked/js/worker.js` — Keyed worker pools (`poolKey`), `terminateWorkerPool(poolKey)`, `message` listener cleanup on terminate, and `captureDisplayHtml` + `onLiveHtml` options.
5. `unpacked/js/modules/tools_permissions.js` — Identity-based `permQueue` (`reqId`), `subagentLabel` badge rendering in `#perm-banner`, global pending-permission state accessor for `#statusbar-subagents-pill`, optional `timeoutMs` auto-deny for subagent requests, `cancelPendingPermissionsForSession/Subagent`, and `"Active chat model (default)"` clear option in `openToolModelPicker`.
6. `unpacked/js/modules/tools_registry.js` — Dynamic `subagent` schema tailoring in `getToolsForMode()` based on `subagent-allow-async`.
7. `unpacked/js/modules/chat_tool_boxes.js` — Host-tool interception for `subagent` in `executeTool()`; scoped worker cancellation in `abortToolRunsForSession()`; allow `renderRunningToolBox` / `renderToolCallBox` when an explicit `forceContainer: true` container is provided regardless of `activeSessionId`.
8. `unpacked/js/modules/chat_render.js` — Display aggregate subagent token usage in `renderGenStats()` (subtle pill/tooltip when subagents contributed tokens to the turn).
9. `unpacked/js/modules/prompt_compression.js` — Raise truncation cap from 800 to `4000` chars in `serializeMessagesForCompression()` (`:455`) for subagent tool results / `[SUBAGENT REPORT]` blocks; notify `subagentsCore.onSessionIdleChanged(sessionId)` when `compressionInFlight` clears so deferred wakes can fire.
10. `unpacked/js/modules/task_runner.js` — Optional 5th arg `opts = { isSyntheticWake, onSyntheticCommitted }` in `runTask()`; peek-and-commit pending async subagent completions before exiting the turn loop (`task_runner.js:793`); notify `subagentsCore.onSessionIdleChanged(runSessionId)` in teardown.
11. `unpacked/js/modules/chat_input.js` — Update `sanitizeMessages()` (`:813-855`) to allowlist outgoing message & `tool_calls` keys and merge consecutive `user` messages (string + parts-array safe); audit `toolWorkerPending` reference (`:533`); cancel all session permission requests + abort session subagents in `abortGeneration()`; prepend undelivered completed async subagent summaries when the user submits a new prompt.
12. `unpacked/js/modules/ui_layout.js` — Support `subagent:<id>` tabs in `isSubagentTab`, `hideSubagentSurface`, `describeTabEntry`, `renderTabs`, `isTabBusy`, `switchTab`, `closeTab`, `closeTabNoConfirm`, and exclude `subagent:*` from `persistTabState()`.
13. `unpacked/js/modules/sessions_storage.js` & `sessions_core.js` — Skip `m.synthetic` in `countConversationMessages()` (`sessions_storage.js:2-10`); filter `subagent:*` tabs out of `saveSession()`; clean up subagents on `deleteSession()` / `clearAllSessions()`; refresh `#statusbar-subagents-pill` on `switchSession()`.
14. `unpacked/js/modules/workspace_core.js` — Clean up all active subagents and close `subagent:*` tabs on `closeWorkspace()` / `setWorkspace()`.
15. `unpacked/js/modules/remote_store.js` — Include active subagents in `_computeBusy()` and explicitly call `window.subagentsCore?.abortAllSubagents('Workspace lease revoked')` inside `_handleLeaseRevoked()` (`remote_store.js:2621-2651`).
16. `unpacked/js/modules/ui_dialogs.js` — Bind new `subagent-*` controls inside `applyConfigToUI()` (including the Subagent Model picker button and missing-model label).
17. `unpacked/js/modules/prompt_modes.js` — Add concise subagent delegation guidance in `seedDefaultModePrompts()` and dynamic async/concurrency hints in `buildDynamicSystemPrompt()`.
18. `unpacked/js/ui_chat.js`, `unpacked/js/ui_editor.js`, `unpacked/js/ui_explorer.js` — Import `llm_client.js`, `subagents_core.js`, and `subagents_ui.js` in proper module order; wire delegated click handlers on `#chat` for `"View thread"` buttons inside subagent tool cards.

---

## 4. Settings Schema & UI

### `CONFIG_DEFAULTS` (`unpacked/js/constants.js`)
All values follow Ion's string-typed `AppConfig` convention and automatically sync via the existing `app_config_` prefix in `SYNC_LS_KEYS`:

```js
'subagent-model': '',               // Model UUID from models.js; '' = inherit active chat model
'subagent-allow-async': 'false',    // 'true' | 'false' — allow background non-blocking runs
'subagent-allow-parallel': 'false', // 'true' | 'false' — allow >1 concurrent subagent
'subagent-max-concurrent': '3',     // '2'..'8' — effective cap when allow-parallel is 'true'
'subagent-max-turns': '15',         // '3'..'50' — max LLM iterations per subagent
'subagent-timeout-sec': '600',      // '60'..'1800' — overall wall-clock cap per subagent (default 10 min)
```

### Workspace Tool Defaults (`constants.js:toolsDefaults`)
```js
permissions: {
  ...,
  subagent: 'always'
},
locks: {
  ...,
  subagent: false
}
```
Because `reconcileWorkspaceTools()` (`tools_registry.js:113-114`) merges `{ ...defaults.permissions, ...(manifest.permissions || {}) }` and `{ ...defaults.locks, ...(manifest.locks || {}) }`, existing workspaces automatically pick up `subagent: 'always'` and unlocked without breaking any saved user overrides.

### Settings Modal Placement (`index.template.html` → `#settings-pane-subagents`)
The Subagents controls live in their own dedicated settings tab (`data-tab="subagents"` / `#settings-pane-subagents`), positioned in the nav immediately after **Model Providers** (`models`). The tab is registered in `settings_modal.js` (`validTabs`) and calls `window.applyConfigToUI()` on activation. It contains a `.settings-panel-group` titled **Subagents** with:
1. **Subagent Model** — `.ct-model-btn#settings-subagent-model-btn` opening `openToolModelPicker` with a top `"Active chat model (default)"` entry (`id: ""`). Uses `setToolModelBtnLabel` so a deleted UUID visibly shows `"Missing model"` in Settings.
2. **Allow async background subagents** — `.tri-switch.duo-switch#settings-subagent-allow-async` (`off` / `on`) with hint: *"Let the agent launch subagents in the background and continue working."*
3. **Allow multiple concurrent subagents** — `.tri-switch.duo-switch#settings-subagent-allow-parallel` (`off` / `on`).
4. **Max concurrent subagents** — `input[type="number"]#settings-subagent-max-concurrent` (`min="2"`, `max="8"`), visually disabled when `allow-parallel` is `off`.
5. **Max turns per subagent** — `input[type="number"]#settings-subagent-max-turns` (`min="3"`, `max="50"`).
6. **Subagent timeout (seconds)** — `input[type="number"]#settings-subagent-timeout-sec` (`min="60"`, `max="1800"`).

Binding lives exclusively in `applyConfigToUI()` (`ui_dialogs.js`) using the idempotent `el._hasConfigListener` guard (never the legacy `ui_chat.js` block).

---

## 5. Unified `subagent` Tool Specification

### Built-in Tool Manifest (`unpacked/tools/subagent.js`)
- `name`: `"subagent"`
- `modes`: `["plan", "ask", "code"]`
- `permission`: `"always"` (subagents are strictly read-only and still honor individual `ask`/`never` permissions for every tool they call internally)
- `toolBox`: `1`
- Classified in `TOOL_IO_READ_ONLY` (`constants.js:1751`) so `task_runner.js:729-766` automatically runs consecutive `subagent` calls concurrently via `Promise.all` (gated by `subagents_core.js`'s semaphore).

### Parameters Schema
Full schema (when `subagent-allow-async === 'true'`):

```json
{
  "type": "object",
  "properties": {
    "action": {
      "type": "string",
      "enum": ["run", "status", "wait", "cancel"],
      "description": "Lifecycle action. Defaults to 'run'. Use 'status' to check running/finished subagents, 'wait' to block until background subagents complete, or 'cancel' to stop one."
    },
    "profile": {
      "type": "string",
      "enum": ["explore", "research"],
      "description": "Required for action='run'. 'explore' inspects repository files/symbols/PDFs/images/changes; 'research' adds installed read-only web search and URL fetching tools."
    },
    "task": {
      "type": "string",
      "description": "Self-contained brief for the subagent (it has no access to the parent chat history). Include specific questions, file paths, or hypotheses."
    },
    "rationale": {
      "type": "string",
      "description": "One-sentence explanation of why this task is being delegated (displayed in UI and process logs)."
    },
    "scope": {
      "type": "string",
      "description": "Optional directory prefix or source boundary hint (e.g. 'unpacked/js/modules/')."
    },
    "async": {
      "type": "boolean",
      "description": "If true, launch in the background and return a subagent_id handle immediately. Requires async subagents enabled in Settings."
    },
    "subagent_id": {
      "type": "string",
      "description": "Target subagent ID for 'status' (optional; omit to list all) or 'cancel' (required)."
    },
    "subagent_ids": {
      "type": "array",
      "items": { "type": "string" },
      "description": "Target subagent IDs for 'wait'. Omit to wait on all running async subagents in this session."
    },
    "wait_for": {
      "type": "string",
      "enum": ["all", "any"],
      "description": "For action='wait': wait until 'all' (default) or 'any' targeted subagent completes."
    },
    "timeout_sec": {
      "type": "number",
      "description": "Optional wait timeout in seconds (default 180, max 600)."
    }
  },
  "required": ["profile", "task"]
}
```

`profile` and `task` are required at runtime only for `run` (including an omitted `action`). `status`, `wait`, and `cancel` are dispatched before run-field validation and do not require those fields.

### Dynamic Schema Tailoring (`tools_registry.js:getToolsForMode`)
- When `AppConfig.get('subagent-allow-async', 'false') !== 'true'`, `getToolsForMode()` clones the `subagent` schema and strips `action`, `async`, `subagent_id`, `subagent_ids`, `wait_for`, and `timeout_sec`, preserving or adding `required: ["profile", "task"]` for synchronous runs.
- With async enabled, the base schema already carries the run requirements; no configuration-dependent removal occurs.
- Runtime enforcement still validates settings in `subagents_core.js` in case the user toggles a setting mid-session. Generic argument validation skips run-only requirements for lifecycle actions.

---

## 6. Subagent Engine Design (`subagents_core.js` & `llm_client.js`)

### 6.1 Stateless Streaming Client (`unpacked/js/modules/llm_client.js`)
Provide `streamChatCompletion(opts)`:
- Inputs: `{ entry, messages, tools, effort, signal, idleTimeoutMs = 90000, onReasoningDelta, onContentDelta, onToolCallsDelta, onUsage, onRetry }`.
- Uses Ion's exact wire conventions: `${entry.apiUrl}/chat/completions`, `/proxy` with `x-proxy-target` when `entry.useProxy`, `Authorization: Bearer <key>`, `stream: true`, `stream_options: { include_usage: true }`.
- Runs `sanitizeMessages()` on the outgoing messages copy, respects `getRequestCharLimit(entry.provider, entry.name)`, and uses `closestSupportedEffort`.
- Reads `delta.reasoning_content || delta.thinking || delta.reasoning`, `delta.content`, `delta.tool_calls`, and `json.usage || json.timings`.
- **Stream idle timeout:** Resets an `idleTimeoutMs` timer on every received SSE chunk; if no bytes arrive for 90 s, aborts the request and surfaces a retryable timeout error so a hung socket cannot stall a subagent indefinitely.
- Retries only on `[408, 425, 429, 502, 503, 504]`, `x-proxy-error: unreachable`, or initial idle timeout when no assistant text has streamed yet (up to 3 retries with backoff), checking `signal.aborted` before every `reader.read()` and calling `reader.cancel()` on abort.
- Redacts `entry.apiKey` from any surfaced error string.

### 6.2 Model Resolution & Missing-Model Fallback
At subagent launch:
1. Read `configuredId = AppConfig.get('subagent-model', '')`.
2. If `configuredId` is non-empty, look up via `findModelEntryById(configuredId)`.
3. If the UUID is missing from `models.json` (user deleted the provider/model), fall back cleanly to `getCurrentModelInfo(parentSessionId)` and show a single non-blocking warning toast (`"Configured subagent model was not found; falling back to active chat model"`).
4. If `configuredId` is empty, use `getCurrentModelInfo(parentSessionId)`.

### 6.3 Subagent State Record (In-Memory)
```js
{
  id: 'sa_1',                    // Monotonic per-page ID
  seq: 1,                        // Display number (explore #1)
  parentSessionId: string,
  profile: 'explore' | 'research',
  task: string,
  rationale: string,
  scope: string,
  isAsync: boolean,
  status: 'queued' | 'running' | 'done' | 'error' | 'cancelled' | 'timeout',
  modelEntry: { id, provider, name, hasVision, ... },
  turn: 0,
  maxTurns: number,
  toolCallCount: 0,
  startedAt: number,
  deadlineAt: number,            // startedAt + wallClockTimeoutMs
  wallClockTimerId: number | null,
  endedAt: number | null,
  usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  messages: [],                  // Isolated OpenAI messages array
  summary: '',                   // Final synthesized report (or partial findings on timeout)
  error: null,
  abortCtrl: AbortController,
  deliveredToParent: false,      // Committed only after parent message push succeeds
  completionPromise: Promise,    // Resolves when terminal state reached
  resolveCompletion: Function,
  uiRoot: HTMLElement | null     // Detached DOM root owned by subagents_ui.js
}
```

### 6.4 Wall-Clock Budget & Concurrency Enforcement
- **Wall-clock timeout:** Read `subagent-timeout-sec` (clamped `[60, 1800]`, default `600`). Start `wallClockTimerId` when the subagent transitions from `queued` → `running`. On expiry, abort `sa.abortCtrl`, mark `status = 'timeout'`, preserve the latest assistant synthesis (or compact tool-log fallback) in `sa.summary` prefixed with `[Timed out after Xs — partial findings]`, and release the semaphore slot.
- **Concurrency semaphore:**
  - `getEffectiveConcurrency()` returns `1` if `subagent-allow-parallel !== 'true'`, else clamped `parseInt(AppConfig.get('subagent-max-concurrent', '3'))` in `[2, 8]`.
  - **Synchronous batches:** If the parent emits multiple `subagent` calls in one turn while `allow-parallel` is `false`, `task_runner.js` passes them into `Promise.all`, and the semaphore serializes them cleanly (`queued` → `running` FIFO) rather than failing.
  - **Async launches:** If `allow-parallel === false` and a subagent is already running/queued, return `"ERROR: Multiple concurrent subagents are disabled in Settings. Wait for sa_1 to finish or cancel it first."` When `allow-parallel === true`, allow up to `maxConcurrent` active+queued async subagents (rejecting excess launches with a clear limit message so the LLM waits instead of queuing unbounded background jobs).

### 6.5 Tool Filtering & Profiles (`ask` Mode Inheritance)

> **Superseded for tool selection — see "Subagent tool grants" below.** The hardcoded
> `explore` allowlist in step 3 is gone: selection is now core tools + the user's curated
> per-profile grants from `.agent/tools.json` + a per-run `tools` argument. Steps 1-2
> (ask-mode inheritance and the hard safety exclusions) still hold and are now enforced by
> `isEligibleForSubagent()`. The text below is kept as the original design record.

Build each subagent's tool list via `getToolsForSubagent(profile, hasVision, extraTools)`:
1. Start from `getToolsForMode('ask', hasVision)` — inherits workspace deletions, broken-tool filtering, `permission !== 'never'`, and vision gating.
2. **Hard safety exclusions (always blocked):**
   - `subagent` (prevents recursive spawning).
   - Any tool with `tool.interactive === true` (e.g., `show_options`, `py_run`).
   - Any tool where `getToolIOKind(name) !== 'read'`.
   - Explicit mutating/exec denylist: `Set(['edit', 'write', 'rename', 'delete', 'bash_run', 'bash_fs', 'bash_git', 'py_run', 'generate_image'])` (guards against `jsutils` tools that list `"ask"` in `modes`).
3. **Profile filtering:**
   - **`explore` profile (explicit local allowlist):** `read`, `grep`, `find`, `map`, `changes`, `view_pdf`, `preview_image`, `contact_sheet`, `load_skill`, plus local read-only `jsutils` when installed (`diff`, `hexdump`, `audio_meta`).
   - **`research` profile:** All `explore` tools **plus** all remaining eligible read-classified tools enabled in `ask` mode (notably `duckduckgo_search`, `fetch_url`, `get_weather`, `get_time`, `calculator`, `crypto_utils`, and any installed custom/MCP tools enabled in `ask` mode). *Security note:* because `getToolIOKind` defaults unknown tools to `'read'`, custom/MCP tools in `research` rely on the user's explicit workspace permission configuration (`ask` / `always` / `never`) as the trust boundary.
4. **Skills support:** Include `formatSkillsSystemPromptSection()` in the subagent's system prompt so it discovers workspace skills and can call `load_skill` on demand without inheriting parent chat skill bloat.
5. **Web-tool availability hint:** For `research`, check whether `duckduckgo_search` / `fetch_url` are installed and enabled; if neither is available, note in the subagent's system prompt that only local workspace tools are available so it does not hallucinate web searches.

### 6.6 Subagent System Prompts, Turn Loop & Findings Format
- **`explore` prompt:** Isolated read-only repository explorer with no parent conversation history; use `map`/`find`/`grep`/`changes` first to orient, `read` targeted slices, stay focused on `scope` when given (expanding only to follow direct imports/callers), and conclude with a concise, high-signal report citing exact file paths and line numbers.
- **`research` prompt:** Isolated read-only research analyst; break the inquiry into targeted queries/reads, cross-check sources, distinguish verified facts from gaps, and conclude with a structured synthesis containing exact file paths or source URLs.
- **Max-turn wrap-up:** If the subagent reaches `maxTurns - 1` and is still issuing tool calls, inject a final user message (`"You have reached your turn budget. Do not call any more tools; synthesize everything you have learned so far into your final report."`) and make one final call with `tools: []` so the parent receives a coherent summary.
- **Findings transport marker:** Prefix completed subagent outputs returned to the parent (both sync tool results and async `wait`/wake payloads) with `[SUBAGENT REPORT: <id> (<profile>)]` so `prompt_compression.js:serializeMessagesForCompression()` recognizes them and preserves up to `4000` chars instead of truncating at the default `800`-char tool-result cap.
- **Subagent tool execution:**
  - Execute all tool calls in a turn concurrently via `Promise.all` (all eligible tools are read-only).
  - For each call:
    1. `validateToolArgs(toolName, args, rawArgs, parseErr)`.
    2. `await checkPermission(toolName, describeToolAction(toolName, args), sa.parentSessionId, { subagentId: sa.id, subagentLabel: `${sa.profile} #${sa.seq}`, timeoutMs: 90000 })`.
    3. `await runToolInWorker(toolName, toolMeta, args, sa.parentSessionId, null, { headless: true, captureDisplayHtml: true, mode: 'ask', hasVision: sa.modelEntry.hasVision, poolKey: `subagent:${sa.id}`, signal: sa.abortCtrl.signal, onHeaderMsg: ..., onLiveHtml: ... })`.
    4. Render running/completed tool boxes (with captured `displayHtml`, live frames via `onLiveHtml`, and inline image thumbnails if `__imagesDataUrls` is present) into `sa.uiRoot` via `subagents_ui.js`.
    5. **Multimodal image cap:** If `__imagesDataUrls` was returned and `sa.modelEntry.hasVision` is true, slice to at most **4 images per tool call**, append a follow-up `user` message with `image_url` parts, and apply `limitImagesInMessages(sa.messages, 6)` before the next LLM request so concurrent vision subagents cannot bloat context windows.
  - On any terminal state (`done` / `error` / `cancelled` / `timeout`), clear `wallClockTimerId`, immediately call `terminateWorkerPool('subagent:' + sa.id)`, cancel any pending permission requests for `sa.id`, and record `sa.usage` into the parent session's in-memory subagent usage counter.

---

## 7. Async Execution, `wait`/`status` & Auto-Wake Protocol

### 7.1 `status`, `wait`, and `cancel` Semantics
- **`status`:** Returns a compact snapshot of the requested `subagent_id` (or all subagents for `parentSessionId`): `id`, `profile`, `status`, `turn/maxTurns`, `elapsed`, `usage.total_tokens`, `lastActivity`, and—if finished—its `[SUBAGENT REPORT: ...]` summary (marking `deliveredToParent = true`).
- **`wait`:** Awaits `Promise.all` (`wait_for: 'all'`, default) or `Promise.race` (`wait_for: 'any'`) over the target running subagents' `completionPromise`s, raced against `timeout_sec` (default 180 s) and the parent's `runGen.activeController.signal`. Marks returned completed subagents `deliveredToParent = true` and returns their synthesized reports.
- **`cancel`:** Aborts `sa.abortCtrl`, cancels any pending permission request, terminates its worker pool, sets `status = 'cancelled'`, marks `deliveredToParent = true`, and returns confirmation.

### 7.2 Two-Phase Delivery, Double-Wake Guard & Auto-Wake State Machine
To prevent dropped completions, stacked wakes, or consecutive-user API errors, delivery uses **peek → push → commit** with a per-session `wakeInFlight` lock:

1. When an async subagent reaches a terminal state (`done`, `error`, or `timeout`) and `!sa.deliveredToParent`, push `sa.id` into `pendingCompletionsBySession.get(parentSessionId)`.
2. **If the parent session is currently busy (`isSessionRunning(parentSessionId)` — covers both `gen.isRunning` and `gen.compressionInFlight`):**
   - Do **not** interrupt `runTask` or fire a parallel wake.
   - If `gen.isRunning` is true: in `task_runner.js` right before `isDone = true` (`task_runner.js:793`), call `const items = subagentsCore.peekPendingCompletions(runSessionId)`. If non-empty, push `{ role: "user", content: formatSubagentCompletions(items), synthetic: true, syntheticKind: 'subagent_wake' }` into `runCtx.messages`, synchronously call `subagentsCore.commitPendingCompletions(runSessionId, items.map(i => i.id))`, print a compact `.subagent-wake-notice` divider, and `continue` the loop.
   - If `gen.compressionInFlight` is true (or `runTask` exits while new completions arrived): `prompt_compression.js` and `task_runner.js` teardown call `window.subagentsCore?.onSessionIdleChanged(sessionId)`, which re-evaluates step 3 cleanly once idle.
3. **If the parent session is idle (`!isSessionRunning(parentSessionId)`):**
   - Guard against double-wakes: check `if (wakeInFlightBySession.has(parentSessionId)) return;`.
   - Check if sibling async subagents owned by `parentSessionId` are still `queued` or `running`.
   - **If siblings are still running:** Wait for the remaining active async subagents in that session to settle (avoids N redundant wake-up LLM turns) while updating `#statusbar-subagents-pill` (e.g., `"Subagents: 1/2 done"`).
   - **Once all active async subagents for `parentSessionId` have settled:**
     - Guard: bail (leaving items uncommitted in the queue) if `window.isWorkspaceReadOnly()`, `state.workspaceReloading`, `!state.sessions[parentSessionId]`, or `isSessionRunning(parentSessionId)`.
     - Call `const items = subagentsCore.peekPendingCompletions(parentSessionId)`. If empty, return.
     - Acquire `wakeInFlightBySession.add(parentSessionId)` (released in `finally`).
     - Invoke `await runTask(formatSubagentCompletions(items), null, [], parentSessionId, { isSyntheticWake: true, onSyntheticCommitted: () => subagentsCore.commitPendingCompletions(parentSessionId, items.map(i => i.id)) })`.
     - Inside `runTask`, `onSyntheticCommitted()` fires **immediately after** all early-return guards pass and the synthetic message is pushed into `runCtx.messages`. If `runTask` bails early, items remain pending for the next prompt or retry; if a user prompt supersedes the wake run *after* the push, the summaries are already durably inside `runCtx.messages` (and `sanitizeMessages()` safely merges consecutive `user` messages).
4. **If the user manually submits a prompt while async subagents are running or finished:**
   - In `submitPrompt` / `runTask`, peek any *already-completed* undelivered subagents, prepend their summaries as a `[Completed Background Subagents]` context block to that turn, and commit them immediately upon pushing the user message. Still-running subagents continue and deliver at turn end or idle wake.
5. **Cancellation & Lifecycle Cleanup:**
   - `abortGeneration(sid)` calls `subagentsCore.abortSubagentsForSession(sid)` so hitting Stop halts runaway background spend.
   - `deleteSession(sid)`, `clearAllSessions()`, `closeWorkspace()`, and `setWorkspace()` abort and dispose matching subagents and close their `subagent:*` tabs.
   - **`remote_store.js` lease integration:**
     - `_computeBusy()` returns `true` if `isSessionRunning(id)` OR `window.subagentsCore?.hasActiveSubagents(id)` (while `isSessionRunning(id)` remains tied only to the parent's `runTask`/compression so the user can still submit prompts while background subagents run).
     - `_handleLeaseRevoked()` (`remote_store.js:2621-2651`) explicitly calls `window.subagentsCore?.abortAllSubagents('Workspace lease revoked')` so idle parent sessions with running background subagents are cleanly halted on lease takeover.

### 7.3 `runTask` Synthetic Wake Extension, Persistence & Reload Behavior (`task_runner.js`, `sessions_storage.js`, `prompt_compression.js`)
Extend signature to `runTask(task, msgId, imageUrls, sessionId, opts = {})`:
- When `opts.isSyntheticWake === true`:
  - Tag the pushed message with `{ id: resolvedMsgId, role: "user", content: userContent, synthetic: true, syntheticKind: 'subagent_wake' }`.
  - Invoke `opts.onSyntheticCommitted?.()` synchronously right after `runCtx.messages.push(...)`.
  - Render a compact, muted system divider (`.subagent-wake-notice`, **not** a `.chat-prompt-wrap` user bubble) into `#chat` / background `chatHTML`.
  - Skip `maybeUpdateSessionTitleFromPrompt(task, runSessionId)` and skip `buildWorkspaceChangeNoticeForTurn`.
- **Session reload behavior:** Because `restoreActiveSessionContent()` (`sessions_storage.js:533-628`) restores `current.chatHTML` directly into `#chat` rather than re-rendering bubbles from `runCtx.messages`, `.subagent-wake-notice` persists cleanly as a muted divider and synthetic messages never re-appear as fake user bubbles.
- **Message counting:** Update `countConversationMessages()` (`sessions_storage.js:2-10`) to ignore `m.synthetic` so synthetic wake messages do not inflate session turn counts.
- **Compression preservation:** In `prompt_compression.js:serializeMessagesForCompression()` (`:455`), raise the tool-output truncation limit from `800` to `4000` chars when the content starts with `[SUBAGENT REPORT:` (and keep `USER:` serialization intact for synthetic wake messages).

---

## 8. Prerequisite Concurrency & Sanitization Fixes

### 8.1 `sanitizeMessages()` Key Allowlisting & Consecutive-User Merging (`chat_input.js:813-855`)
1. **Outgoing key allowlist:** Replace `let safeM = { ...m }` (`:830`) with an explicit allowlist:
   ```js
   const safeM = { role: m.role, content: m.content };
   if (m.name !== undefined) safeM.name = m.name;
   if (m.tool_call_id !== undefined) safeM.tool_call_id = m.tool_call_id;
   if (Array.isArray(m.tool_calls)) {
     safeM.tool_calls = m.tool_calls.map(tc => ({
       id: tc.id,
       type: tc.type || 'function',
       function: { name: tc.function?.name, arguments: safeArgs(tc.function?.arguments) }
     }));
   }
   ```
   This guarantees `id`, `synthetic`, `syntheticKind`, and any internal metadata never leak into third-party API requests.
2. **Consecutive `user` message merging:** Add a merge branch symmetric to the existing consecutive-`assistant` merge (`:819-828`). When `prev.role === 'user' && m.role === 'user'`, merge using the exact content-shape handling already proven in `repairToolBlocks()` (`:791-801`):
   - Both strings → join with `'\n\n'`.
   - Either side is a multimodal parts array → normalize strings to `{ type: 'text', text }` and concatenate arrays (never stringifying part arrays).

### 8.2 Keyed Worker Pools & `captureDisplayHtml` / `onLiveHtml` (`state_manager.js`, `worker.js`, `constants.js`, `chat_tool_boxes.js`)
Replace the single module-global `toolWorker` / `toolWorkerOutbox` with a pool map:
```js
const toolWorkerPools = new Map(); // poolKey -> { iframe, ready, outbox, onMessage, proxy }
```
- Audit and update all direct global references found in codebase:
  - `state_manager.js:186-191` (`toolWorker`, `toolWorkerOutbox`, `toolWorkerPending`)
  - `worker.js:153-228, 310, 322`
  - `chat_tool_boxes.js:12-36`
  - `constants.js:1476`
  - `chat_input.js:533`
- Default `poolKey = 'main'` (keeps Pyodide / `just-bash` warm for normal chat tools and preserves existing `'main'` cross-session abort semantics).
- Subagents pass `opts.poolKey = 'subagent:' + sa.id`.
- `getToolWorker(poolKey = 'main')` creates an isolated sandboxed iframe per pool and stores its `onMessage` listener reference so `terminateWorkerPool(poolKey)` removes the listener from `window` (fixing the listener accumulation at `worker.js:181-183`), removes the iframe from DOM, clears its outbox, and fails only `toolWorkerPending` entries belonging to that `poolKey`.
- `abortToolRunsForSession(sid, reason)` only touches `poolKey === 'main'` entries and never terminates `'subagent:*'` pools.
- **Required `captureDisplayHtml` + `onLiveHtml` handling (`constants.js:1394-1415` & `worker.js`):**
  - Store `captureDisplayHtml: !!opts.captureDisplayHtml` and `onLiveHtml: opts.onLiveHtml || null` on the `toolWorkerPending` entry.
  - Inside `TOOL_API_METHODS.showUI`:
    - When `entry.headless && opts.live`: if `entry.captureDisplayHtml && entry.onLiveHtml`, invoke `entry.onLiveHtml(html)` and return `{ choice: null, autoResolved: true, live: true }` **early** (never falling through to `liveRenderToolBody` at `constants.js:1411`, which mutates `#chat` / `smartScroll()`).
    - When `entry.headless` and non-interactive static HTML: if `entry.captureDisplayHtml`, assign `entry.displayHtml = html` before returning `{ choice: null, autoResolved: true }`.
    - Interactive `data-choice` calls in headless mode continue to fail fast at `constants.js:1399-1404`.

### 8.3 Identity-Based Permission Queue & Background Prompt Recovery (`tools_permissions.js`)
- Assign each queued request an incrementing `reqId`, plus optional `subagentId`, `subagentLabel`, and `timeoutMs`.
- Track `let activePermReqId = null;` inside `refreshPermBanner()`.
- When `refreshPermBanner()` finds the first request for `state.activeSessionId`, set `activePermReqId = req.reqId` and prefix `#perm-message` with a styled pill when `req.subagentLabel` is present (e.g., `[Subagent: research #1] Allow duckduckgo_search: ...`).
- In `closePerm(val, reason)`:
  - Locate the request by `permQueue.findIndex(r => r.reqId === activePermReqId)` (falling back to index 0 only if unset), `splice` that exact entry, clear its timeout timer, reset `activePermReqId = null`, resolve it, and call `refreshPermBanner()` + `window.subagentsUI?.updateStatusBarPill()`.
- **Background-session permission deadlock prevention & single pill precedence:**
  - `#statusbar-subagents-pill` is a single element with strict priority: **pending permission alert (any session) > active subagents count (current session) > hidden**.
  - Whenever `permQueue` has pending requests belonging to a session **other than** `state.activeSessionId`, the pill shows a highlighted alert (e.g., `"Approval needed (1) · Switch session"`); clicking it calls `switchSession(req.sessionId)`, which automatically invokes `refreshPermBanner()` to display that exact prompt.
  - Subagent permission requests carry `timeoutMs: 90000`; if unanswered before expiry, the entry is spliced by `reqId`, `refreshPermBanner()` + `#statusbar-subagents-pill` update, and `checkPermission` resolves as denied so the subagent receives a **normal tool-result error** (`"ERROR: Permission prompt timed out (no user response)"`) and can adapt rather than killing the subagent run.
- Add `cancelPendingPermissionsForSession(sid)` (drains *all* matching requests, fixing `chat_input.js:14-20` which only cancelled one) and `cancelPendingPermissionsForSubagent(subagentId)`.

---

## 9. Read-Only Subagent Tab UI (`subagents_ui.js` & `ui_layout.js`)

### 9.1 Tab Integration (`unpacked/js/modules/ui_layout.js`)
- Tab ID format: `subagent:<id>` (e.g., `subagent:sa_1`).
- Helpers: `isSubagentTab(tabId)`, `subagentIdFromTab(tabId)`, and `hideSubagentSurface()`.
- **`#subagent-view-container` placement:** Placed inside `#editor-view` alongside `#pdf-viewer-container`, `#media-viewer-container`, and `#filetype-viewer-container`. Because `styles/editor.css:38` already assigns `#editor-view` to `grid-column: 2; grid-row: 3/5` in `body.split-view-active`, Split View displays the main chat on the left and the live subagent thread on the right with **zero CSS grid changes**.
- **`switchTab(tabId, opts)`:** Add an `if (isSubagentTab(tabId))` branch:
  - Show `#editor-view`, hide `#chat-view` (unless split view), `#diff-view`, `#doc-control-bar`, Monaco, and all other editor surfaces.
  - Show `#subagent-view-container` and call `window.subagentsUI.mountSubagentView(subagentIdFromTab(tabId))`.
- **`describeTabEntry(tabId)` & `renderTabs()`:**
  - Icon: `travel_explore` (`research`) or `account_tree` (`explore`).
  - Label: e.g., `explore #1` or `research #2` (with truncated task tooltip).
  - `closable: true`, class `.subagent-tab`.
- **`isTabBusy(tabId)`:** Return `!!window.subagentsCore?.isSubagentRunning(subagentIdFromTab(tabId))` so running subagent tabs automatically show Ion's `.is-busy` pulsing indicator and overflow busy badge.
- **`closeTab` / `closeTabNoConfirm`:** Detach view only (never aborts a running subagent; never disposes Monaco models).
- **Non-persistence guards:** Filter `!isSubagentTab(t)` in `persistTabState()` (`ui_layout.js:1046`) and `saveSession()` (`sessions_storage.js:682`), and fall back to `'chat'` if `activeTab` is a subagent tab.

### 9.2 Read-Only Thread View (`unpacked/js/modules/subagents_ui.js`)
Each subagent lazily creates a detached `<div class="subagent-thread-root">` containing:
1. **Sticky Header Bar:**
   - Profile badge (`EXPLORE` / `RESEARCH`), live status pill (`Queued` / `Running` / `Done` / `Error` / `Timeout` / `Cancelled`), model name badge, turn progress (`Turn 4/15`), elapsed timer, and live token count (`in / out`).
   - Actions: **Copy Summary** (once complete) and **Stop** button (when `queued`/`running`).
2. **Task & Rationale Banner:** Collapsible card displaying the delegated `task`, optional `scope`, and `rationale`.
3. **Scrollable Read-Only Transcript Body:**
   - Per-turn thought boxes (`.thought-box`, collapsible, streaming live).
   - Tool call boxes rendered directly into this container via `renderRunningToolBox(name, args, turnGroupEl, sa.parentSessionId, { forceContainer: true })` and `renderToolCallBox(..., { forceContainer: true })`, displaying static `displayHtml` captured via `captureDisplayHtml: true` and live updates via `onLiveHtml` / `onHeaderMsg`. Interactive UI tools are excluded; tools that do not emit `displayHtml` render formatted plain output.
   - Inline image strip whenever a subagent tool returns `__imagesDataUrls` (`preview_image`, `contact_sheet`, `view_pdf`).
   - Assistant reasoning/final synthesis rendered via `patchMarkdownStream(el, formatMarkdownSnippet(text))`.
   - Auto-scrolls to bottom while user is near the bottom (respects manual scroll-up).

### 9.3 Parent Chat & Statusbar Integration
- The parent chat's `subagent` tool card (`displayHtml`) renders a compact, scannable card showing:
  - Profile badge (`explore` / `research`), `rationale` (or truncated `task`), model used, status, turn/tool counts, elapsed duration, and **subagent token usage** (`e.g., 14.2k tok`).
  - A **"View thread"** button (`data-open-subagent-id="sa_1"`) handled via delegated click listener in `ui_chat.js` that calls `window.subagentsUI.openSubagentTab(id)`.
  - Expandable final summary preview.
  - When a saved session is restored after a reload (so `subagentsCore.getSubagent(id)` is `null`), clicking **"View thread"** shows a non-destructive toast (`"Subagent transcript is only kept in memory for the current session"`) while the persisted summary remains readable in the card.
- **Aggregate token visibility:** `renderGenStats()` (`chat_render.js`) appends a compact `+Subagents: Xk tok` pill when one or more subagents ran during the turn so API spend stays visible.
- **Single `#statusbar-subagents-pill`:** Driven by `subagentsUI.updateStatusBarPill()` with strict precedence:
  1. **Cross-session permission alert** (`Approval needed (N) · Switch session`) → click switches to the owning session and surfaces `#perm-banner`.
  2. **Active subagents count** (`Subagents: 2 running` or `Subagents: 1/2 done`) → click opens/focuses the active subagent tab.
  3. **Hidden** when neither applies.

---

## 10. Known Limitations & Future Work

- **No `py_run` in subagents (v1):** `py_run` declares `interactive: true`, syncs workspace file mutations/deletions, and loads Pyodide per isolated worker. It is intentionally excluded from v1 `research` subagents. A future phase can introduce a read-only, headless `py_run` mode (or dedicated compute worker) for data analysis inside `research` subagents.
- **Per-subagent worker overhead:** Each active subagent spawns its own sandboxed iframe + Blob Worker (capped at `subagent-max-concurrent`, max 8). Base worker startup is lightweight compared to Pyodide/just-bash, and pools are torn down immediately on completion so idle subagents hold zero workers.
- **Ephemeral transcripts (v1):** Subagent transcripts and `subagent:*` tabs live in memory only and disappear on page reload. Finished runs are written as workspace files under `.agent/subagent/runs/` (`.md` report; `.json` trace only when `subagent-persist-traces` is on) — see `.agent_plan.md` (Subagent Trace Persistence, v2). No IndexedDB log store.

---

## 11. Phased Implementation Plan

### Phase 1 — Concurrency & Message-Sanitization Prerequisites (Standalone Refactor)
1. Refactor `worker.js` and `state_manager.js` to keyed worker pools (`poolKey`), audit all direct `toolWorker` / `toolWorkerOutbox` / `toolWorkerPending` references (`constants.js:1476`, `chat_input.js:533`, `worker.js`, `chat_tool_boxes.js:33`), add `terminateWorkerPool(poolKey)`, remove `window` message listeners on terminate, and implement `captureDisplayHtml` + `onLiveHtml` routing in `constants.js:1394-1415`.
2. Update `chat_tool_boxes.js:abortToolRunsForSession` to respect `poolKey`, and add `forceContainer` support to `renderRunningToolBox` / `renderToolCallBox` so non-`#chat` containers render cleanly.
3. Fix `tools_permissions.js` `permQueue` (`reqId` identity matching in `closePerm`, `cancelPendingPermissionsForSession`, `cancelPendingPermissionsForSubagent`, optional `subagentLabel` badge, `timeoutMs` recoverable auto-deny, and cross-session pending-permission getter). Update `chat_input.js:abortGeneration` to use `cancelPendingPermissionsForSession`.
4. Harden `chat_input.js:sanitizeMessages()` (`:813-855`) with an explicit outgoing key allowlist (messages + `tool_calls`) and consecutive-`user` message merging (plain text + multimodal parts-array safe).
5. Add an optional `"Active chat model (default)"` clear row to `openToolModelPicker`.
6. **Phase 1 Exit Criterion (Regression Test):** Run a manual multi-session abort test—start long tools in Session A and Session B on `'main'`, abort Session A and verify existing `'main'` restart behavior works cleanly without hung promises; verify terminating a separate `poolKey` leaves `'main'` untouched; verify `sanitizeMessages()` strips extra keys and merges consecutive `user` messages cleanly.

### Phase 2 — Settings & Built-in Tool Registration
1. Add `subagent-*` defaults (`subagent-model`, `subagent-allow-async`, `subagent-allow-parallel`, `subagent-max-concurrent`, `subagent-max-turns`, `subagent-timeout-sec`) to `CONFIG_DEFAULTS`; add `'subagent'` to `BUILTIN_TOOL_NAMES` and `TOOL_IO_READ_ONLY`; add `subagent: 'always'` to `toolsDefaults().permissions` and `subagent: false` to `toolsDefaults().locks` in `constants.js`.
2. Create `unpacked/tools/subagent.js` with full `TOOL_META` and register `<script type="text/plain" id="builtin-tool-src-subagent">` in `index.template.html`.
3. Add the **Subagents** `.settings-panel-group` to `#settings-pane-workspace` in `index.template.html` and bind all controls in `ui_dialogs.js:applyConfigToUI()`.
4. Update `tools_registry.js:getToolsForMode()` to strip async fields from `subagent`'s schema when `subagent-allow-async !== 'true'`.

### Subagent tool grants (current design)

Subagent toolsets are configurable per workspace, restricted to tools that are provably
read-only. Stored in `.agent/tools.json`:

```json
{
  "subagents": {
    "profiles": {
      "explore":  { "grantTools": ["view_office", "diff", "hexdump", "audio_meta"] },
      "research": { "grantTools": ["view_office", "diff", "hexdump", "audio_meta", "duckduckgo_search", "fetch_url"] }
    }
  }
}
```

- **UI:** Settings → Subagents → *Subagent tool access*
  (`unpacked/js/modules/subagent_grants_ui.js`). Rows are derived from
  `subagentsCore.resolveSubagentToolset()`, which calls the same `getToolsForSubagent()` the
  execution loop uses, so the checkboxes cannot drift from runtime behaviour. Core tools
  render locked-on; Reset restores the shipped defaults; installed-but-uncurated read-only
  tools appear badged `extra`.
- **Three tiers:** core read-only (`SUBAGENT_BASELINE_TOOLS`, always on, not revocable) →
  curated grants (`SUBAGENT_TOOL_CATALOG`, what Settings offers) → per-run `tools: [...]` on
  the `subagent` call, for a read-only tool you do not want enabled in other sessions. Per-run
  grants are never persisted, and a request containing any ineligible name is refused whole
  rather than partially applied.
- **Eligibility** (`isEligibleForSubagent()` in `subagents_core.js`): installed and not broken,
  not `interactive`, `getToolIOKind() === 'read'`, not in `SUBAGENT_TOOL_DENYLIST`, and no
  `api.writeFile|renameFile|deleteFile|mkdir|gitStore|callModel|planFile` in the handler source
  (stricter than `getToolIOKind`, which inspects none of those).
- **Prompt mode:** `subagent-perm-mode` config — `ask` (default; prompts per call through the
  existing subagent approval banner) or `auto` (granted read-only calls run unprompted).
  Enforced in `tools_permissions.js:checkPermission()` *after* the `never` check, so a globally
  disabled tool stays blocked either way.
- Tests: `tests/test_subagent_tool_grants.py`.
- **Tool bundles:** a bundle (`mcp_to_ion.py`, or Settings → MCP → generate) exposes N server
  capabilities behind one Ion tool name — `zim` calling `zim_search`, `zim_wiki_article`, …
  The subagent prompt previously listed only `zim`, which is why a model would fall back to
  `grep`/`read` instead of the purpose-built capability. `getToolBundleCapabilities()`
  (`tools_registry.js`) reads the `tool_name.enum` and the `--- Tool: name ---` blocks the
  generators already emit, and `buildSubagentSystemPrompt()` renders them as a
  *Tool bundles* section that names every capability and states the
  `tool_name="…"` call form. Listings are capped (`SUBAGENT_MAX_BUNDLES_LISTED`,
  `SUBAGENT_MAX_BUNDLE_CAPS_LISTED`, `_clipCapDesc`) so a large server cannot dominate the
  context; the matrix shows an "N functions" badge. Non-bundle tools return `null` and are
  unaffected. Tests: `tests/test_tool_bundle_subagent_prompt.py` (imports the real Python
  generator, so the producer/consumer format is a checked contract).
- **Rebuild required:** `unpacked/` is the source of truth, but the shipped single-file
  `index.html` is generated. Run `python3 build_esbuild.py` from `workbench/` after editing
  any file above, or the feature is absent from the built artifact (serving with
  `server.py --static-dir unpacked` works without a rebuild).

### Phase 3 — LLM Streaming Client & Subagent Core Engine (Synchronous First)
1. Implement `unpacked/js/modules/llm_client.js` (stateless OpenAI `/chat/completions` + `/proxy` SSE reader with 90 s idle timeout, `sanitizeMessages`, retry, usage/timings, secret redaction, and abort).
2. Implement `unpacked/js/modules/subagents_core.js`:
   - Registry, semaphore (`getEffectiveConcurrency`), wall-clock timeout enforcement, model resolution (`subagent-model` → active model fallback with missing-model toast).
   - `getToolsForSubagent(profile, hasVision, extraTools)` (`ask` mode + read-only IO + denylist + `load_skill` + skills prompt section; the original `explore` allowlist has since been replaced by curated per-profile grants — see "Subagent tool grants" above).
   - Subagent execution loop with max-turns wrap-up, parallel read tool calls in isolated `subagent:<id>` worker pool (`captureDisplayHtml: true`, `onLiveHtml`), multimodal image cap (max 4/call, `limitImagesInMessages(..., 6)`), and `[SUBAGENT REPORT: ...]` formatted summary return.
3. Wire host interception for `subagent` in `chat_tool_boxes.js:executeTool()`.
4. Wire module imports in `ui_chat.js`, `ui_editor.js`, and `ui_explorer.js`.

### Phase 4 — Read-Only Subagent Tab UI
1. Add `unpacked/styles/subagents.css`, `#subagent-view-container` inside `#editor-view`, and `#statusbar-subagents-pill` inside `#statusbar` in `index.template.html`.
2. Implement `unpacked/js/modules/subagents_ui.js` (detached per-subagent live DOM roots, sticky header with Stop/Copy/token stats, thought + rich tool box + live frame + inline image strip + markdown streaming, prioritized `#statusbar-subagents-pill`, and parent chat card HTML builder).
3. Wire `subagent:<id>` tabs in `ui_layout.js` (`isSubagentTab`, `hideSubagentSurface`, `describeTabEntry`, `renderTabs`, `isTabBusy`, `switchTab`, `closeTab`, `closeTabNoConfirm`, `persistTabState`) and filter out of `sessions_storage.js:saveSession`.
4. Add delegated `"View thread"` click listener in `ui_chat.js` and subagent token pill in `chat_render.js:renderGenStats()`.

### Phase 5 — Async Execution, `wait`/`status`/`cancel`, Auto-Wake, Compression & Prompts
1. Implement `async: true` launch path, `status`, `wait` (`all` / `any` + timeout), and `cancel` in `subagents_core.js`.
2. Extend `task_runner.js:runTask()` with `opts.isSyntheticWake` / `opts.onSyntheticCommitted`, `synthetic: true` / `syntheticKind: 'subagent_wake'` tagging, `.subagent-wake-notice` rendering, end-of-turn peek-and-commit completion drain before `isDone = true`, and teardown `onSessionIdleChanged` notification.
3. Implement idle auto-wake coordinator in `subagents_core.js` with `wakeInFlightBySession` lock and sibling batching.
4. Update `sessions_storage.js:countConversationMessages()` (`&& !m.synthetic`) and `prompt_compression.js:serializeMessagesForCompression()` (4000-char cap for `[SUBAGENT REPORT:` tool outputs + `onSessionIdleChanged` hook when `compressionInFlight` finishes).
5. Hook lifecycle cleanup into `abortGeneration`, `deleteSession`, `clearAllSessions`, `closeWorkspace`, `setWorkspace`, `remote_store.js:_computeBusy()`, and `remote_store.js:_handleLeaseRevoked()`.
6. Update `prompt_modes.js` (`seedDefaultModePrompts` and `buildDynamicSystemPrompt`) with concise guidance on using `subagent` for repo exploration and deep research.

---

## 12. Verification Checklist

- **Build:** `python3 build_esbuild.py --template unpacked/index.template.html --out index.html` succeeds cleanly with `subagent.js` inlined and `subagents.css` bundled.
- **Phase 1 Multi-Session Worker & Sanitization Regression:** Aborting a tool in Session A on `'main'` cleanly cancels without hanging promises; aborting a subagent pool never disrupts `'main'` or sibling subagents; outgoing payloads contain no leaked `synthetic`/`id` keys and merge consecutive `user` messages (both text and multimodal parts).
- **Existing Workspace Migration:** Open an existing workspace with a pre-existing `.agent/tools.json`; verify `subagent` automatically appears with permission `'always'` and unlocked without overwriting other tool permissions.
- **Sync Exploration:** With async off & parallel off, ask the agent to explore two subsystems; verify `subagent` calls serialize cleanly via the semaphore, `read`/`grep`/`find`/`map`/`changes`/`load_skill` work, write/exec tools (`edit`, `write`, `bash_run`, `py_run`) are never exposed, rich static/live tool cards + capped image thumbnails render in `subagent:sa_1`, and Split View shows chat + subagent side-by-side.
- **Subagent Model Override & Missing Fallback:** Set a fast/cheap model as Subagent Model in Settings; verify subagent requests hit that model and token counts appear in the parent card + gen stats; delete that model from `models.json` and verify graceful fallback to active chat model with a warning toast.
- **Parallel, Async, Wake Race & Reload:** Enable async + parallel (max 3); launch 2–3 concurrent `explore`/`research` subagents; verify parent continues working, `status`/`wait` work, idle parent auto-wakes once siblings settle (rendering `.subagent-wake-notice`, not a user bubble), submitting a manual prompt or running compression as a subagent finishes never drops summaries or triggers double-wakes, and reloading the woken session preserves the muted notice (not a fake user bubble) and excludes synthetic wakes from session message counts.
- **Compression Preservation:** Trigger context compression after a detailed `subagent` report; verify the `[SUBAGENT REPORT:` output is serialized up to 4000 chars instead of truncated at 800 chars.
- **Permission Concurrency & Background Deadlock:** With `duckduckgo_search` / `fetch_url` set to `ask`, launch 2 parallel `research` subagents; verify `[Subagent: research #N]` badges resolve exact `reqId`s. Switch to another session while a background subagent requests permission; verify `#statusbar-subagents-pill` prioritizes the approval alert, clicking jumps to the session and shows `#perm-banner`, and ignoring it auto-denies cleanly at 90 s as a recoverable tool error.
- **Wall-Clock Timeout & Lease Revocation:** Set `subagent-timeout-sec` to 60 and run a deep task; verify graceful timeout with partial findings. Trigger a workspace lease takeover while only async subagents are running on an idle parent; verify `_computeBusy()` reports busy and `_handleLeaseRevoked()` aborts all active subagents.
- **Non-Persistence & Cleanup:** Reload after running subagents; verify no stale `subagent:*` tabs remain in `openTabs`, persisted parent chat cards still render summaries + token counts, and closing/switching workspaces terminates active subagents cleanly.
