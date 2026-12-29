Ion Tool Specification (specs.md)

This document outlines the architecture, constraints, API specifications, and
conventions for developing tools for Ion.

1. Overview & Architecture

Ion executes tools within a multi-tiered sandboxed environment:

┌────────────────────────────────────────────────────────┐
│  Ion Main Application (index.html)                     │
│  - File System Access API & IndexedDB                  │
│  - UI Rendering & Monaco Editors                       │
│  - Security Permission Guard & Protected Paths         │
│  - Model Endpoint Gateway (api.callModel / httpPost)   │
└──────────────────────────┬─────────────────────────────┘
                           │ postMessage (API RPC)
┌──────────────────────────▼─────────────────────────────┐
│  Sandboxed IFRAME (sandbox="allow-scripts")            │
│  - Opaque Origin (null origin)                         │
│  - Blocks access to localStorage / indexedDB / cookies │
└──────────────────────────┬─────────────────────────────┘
                           │ Web Worker
┌──────────────────────────▼─────────────────────────────┐
│  Tool Worker Context (TOOL_WORKER_SOURCE)              │
│  - Evaluates tool code via Function factory            │
│  - Isolated from DOM (No `window`, `document`)         │
│  - Communicates via `api` interface with host          │
└────────────────────────────────────────────────────────┘

Key Execution Characteristics

  - File Location: Tools reside in .agent/tools/<tool_name>.js. The filename
    without extension must match TOOL_META.name.
  - Execution Sandbox: Runs inside a nested Web Worker hosted by an
    opaque-origin sandbox iframe.
  - Worker Environment: There is no DOM access inside the tool handler (document
    and window are undefined). Visual interfaces must be emitted via
    string-based HTML passed to api.showUI.
  - Timeout: Configurable per user settings (default: 120s, bounds: 5s–3600s).
    Tools with interactive: true receive an extended 5-minute timeout window.

2. File Anatomy

Every tool file is a standalone ECMAScript file containing two required
top-level symbols:

1.  TOOL_META: Plain JavaScript object defining schema, permissions, settings,
    and behavior.
2.  handler(args, api): An asynchronous function executing the tool's business
    logic.

// .agent/tools/sample_tool.js

const TOOL_META = {
    name: "sample_tool",
    description: "Briefly explain what the tool does and when the model should call it.",
    parameters: {
        type: "object",
        properties: {
            target: { type: "string", description: "Target identifier." }
        },
        required: ["target"]
    },
    modes: ["plan", "ask", "code"],
    permission: "ask",
    toolBox: 1
};

async function handler(args, api) {
    const { target } = args;
    // Implementation logic here
    return `Processed ${target}`;
}

3. TOOL_META Specification

| Property         | Type       | Default                              | Description                                                                                 |
| :--------------- | :--------- | :----------------------------------- | :------------------------------------------------------------------------------------------ |
| `name`           | `string`   | **Required**                         | Tool identifier. Must match `^[a-zA-Z_][a-zA-Z0-9_]*$` and the file stem.                   |
| `description`    | `string`   | `""`                                 | The prompt instruction provided to the LLM detailing usage and rules.                       |
| `parameters`     | `object`   | `{ type: "object", properties: {} }` | JSON Schema definition of parameters accepted by `handler`.                                 |
| `modes`          | `string[]` | `["plan", "ask", "code"]`            | Subset of modes where the tool is active: `"plan"`, `"ask"`, `"code"`.                      |
| `permission`     | `string`   | `"ask"`                              | Default permission: `"always"` (silent run), `"ask"` (prompts user), `"never"` (disabled).  |
| `toolBox`        | `number`   | `1`                                  | `1`: Output rendered in a collapsible tool card. `0`: Output injected raw into chat stream. |
| `expanded`       | `boolean`  | `false`                              | When `true`, the finished tool card defaults to expanded in the chat UI.                    |
| `autoExpand`     | `boolean`  | (not declared)                       | Optional per-tool setting (via `settings`) that overrides `expanded` for the early/final auto-expand checks. Defaults to the `expanded` value. |
| `interactive`    | `boolean`  | `false`                              | Marks the tool as waiting for user interactions; extends timeout to 5 minutes.              |
| `require_vision` | `boolean`  | `false`                              | Restricts tool visibility to models with `vision: true`.                                    |
| `settings`       | `object[]` | `[]`                                 | List of user-configurable settings rendered in Ion's Settings UI.                           |

4. Parameter Validation & Custom Extensions

Ion validates tool arguments against TOOL_META.parameters before invoking
handler.

Custom Schema Extension: allowEmpty

By default, required string parameters in Ion reject blank strings ("" or
whitespace only). To permit empty strings (e.g. for creating empty files or code
deletions), declare "allowEmpty": true:

parameters: {
    type: "object",
    properties: {
        filepath: { type: "string" },
        content: {
            type: "string",
            description: "Full content or empty string.",
            allowEmpty: true // Prevents validation failure on ""
        }
    },
    required: ["filepath", "content"]
}

Note: Ion strips allowEmpty before sending the tool schema to external LLM APIs.

5. Tool Settings System (TOOL_META.settings)

Tools can define customizable configuration fields displayed in Settings →
Tools:

settings: [
    {
        key: "maxItems",
        label: "Maximum Items",
        type: "number",
        default: 50,
        min: 1,
        max: 500,
        description: "Ceiling for extracted items."
    },
    {
        key: "enableCache",
        label: "Enable Cache",
        type: "boolean",
        default: true,
        description: "Store intermediate results."
    },
    {
        key: "outputFormat",
        label: "Output Format",
        type: "select",
        options: ["json", "csv", "text"],
        default: "json",
        description: "Data export format."
    },
    {
        key: "modelHelper",
        label: "Evaluation Model",
        type: "model",
        default: "",
        description: "Assigned model for helper tasks."
    }
]

Supported Setting Types

| Type        | Options / Properties              | Return Type via `api.getSetting(key)`    |
| :---------- | :-------------------------------- | :--------------------------------------- |
| `"text"`    | `default`                         | `string`                                 |
| `"number"`  | `default`, `min`, `max`           | `number`                                 |
| `"boolean"` | `default`                         | `boolean`                                |
| `"select"`  | `options` (`string[]`), `default` | `string`                                 |
| `"model"`   | `default`                         | `string` (Model UUID from `models.json`) |

Generated MCP bundles: when a bundle is created from a server advertised by `server.py`
(`Settings → Tools & MCP → Connect MCP`, sourced from `--stdio-mcp-cfg`), every variable in
that server's YAML `env:` map is emitted as a setting so the env can be edited per workspace in
`Settings → Security & Tools` — `type: "text"` (`default: ""`) for string values, and a
tri-state `type: "select"` with options `["(server default)", "true", "false"]` for booleans (a
plain `"boolean"` setting would normalise its default to `false` and silently override a YAML
`True`). The handler reads them with `api.getSetting(key)` and forwards only the overridden ones
to the server as `?env.KEY=value` on the MCP SSE connection, where `mcp_proxy.py` merges them
into the subprocess environment (allow-listed to the declared keys; blank / `(server default)`
values are never sent, so the server's YAML default applies). Bundles created from a hand-typed
URL declare no `settings` at all. Values persist in `localStorage` and `.agent/tools.json` — do
not use this for secrets.

6. The api Context Object

The api argument passed to handler(args, api) exposes the following methods:

File System Operations

All paths are workspace-relative (e.g., src/index.js):

  - api.readFile(filepath) -> Promise<string> Reads text file. Returns string
    content, or "ERROR: ..." if inaccessible or binary.
  - api.readFileBytes(filepath) -> Promise<Uint8Array | string> Reads binary
    data (up to 64MB). Returns Uint8Array or "ERROR: ..." string.
  - api.readImage(filepath, crop?, opts?) -> Promise<Object> Reads and crops an
      image file. crop accepts normalized coordinates: { x: 0.0-1.0, y: 0.0-1.0,
      width: 0.0-1.0, height: 0.0-1.0 }. opts: { maxMegapixels?: number } — an
      additional per-image size budget in megapixels, applied after the standard
      1568px long-side cap (i.e. it only shrinks the image further). Returns {
      dataUrl, width, height, sourceWidth, sourceHeight, crop } or { error }. A
      tool may call readImage multiple times to aggregate several images (e.g. PDF
      pages) into one `images` response (see section 7).
  - api.pdfInfo(filepath, opts?) -> Promise<Object> Loads a workspace or attached
      PDF host-side via PDF.js (path-safety checked, LRU-cached) and returns
      `{ numPages, fileSize, title, author, subject, creator, producer, encrypted,
      outline: [{ title, page, level }], outlineTruncated }` or `{ error }`.
      opts: `{ password?: string }`.
  - api.pdfText(filepath, opts?) -> Promise<Object> Extracts layout-preserved
      text per page via PDF.js without requiring canvas or vision. opts:
      `{ pages?: number[] | "all", password?: string, maxChars?: number }`.
      Returns `{ numPages, pages: [{ page, text, charCount, lowText }],
      totalChars, truncatedByChars }` or `{ error }`.
  - api.pdfRenderPage(filepath, pageNum, opts?) -> Promise<Object> Renders a
      single 1-based PDF page onto a white-background host canvas (JPEG, capped
      to 1568px long side and optional `maxMegapixels`). opts:
      `{ password?: string, maxMegapixels?: number, crop?: { x?, y?, width?,
      height? } }` (normalized 0.0–1.0 coordinates). Returns `{ page, numPages,
      dataUrl, width, height, sourceWidth, sourceHeight, crop }` or `{ error }`.
  - api.writeFile(filepath, content) -> Promise<string | null> Writes string or
    Uint8Array to workspace. Returns null on success or an error string.
  - api.renameFile(oldPath, newPath) -> Promise<string | null> Renames or moves
      a file. If `newPath` is a bare filename (no `/`), the file stays in its
      current directory. If `newPath` contains `/` (e.g. `src/utils/foo.js`, or
      `./foo.js` for workspace root), it is treated as a workspace-relative target
      path and missing parent directories are created automatically. Returns null
      on success or an error string.
  - api.deleteFile(filepath, opts?) -> Promise<string | null> Deletes a file from
      the workspace (recorded in session checkpoints so it can be reverted).
      Refuses directories unless `{ recursive: true }` is passed, and blocks
      protected, sensitive, and `.agent/` paths. Returns null on success or an
      error string.
  - api.listFiles() -> Promise<string[]> Returns array of relative paths of all
    accessible files in the workspace.
  - api.fileExists(filepath) -> Promise<boolean> Checks if a file exists and is
      accessible.
  - api.statFile(filepath) -> Promise<{ size: number, mtime: number | null,
        isBinary: boolean } | null> Returns byte size, modification timestamp
        (Unix seconds, or null if unavailable), and binary flag for an accessible
        workspace file, or null if not found or inaccessible.
  - api.getSessionChanges(path?, opts?) -> Promise<{ files: Array<Object>,
        totalFiles: number, totalAdded: number, totalRemoved: number,
        allModifiedCount: number } | { error: string }> Returns files modified in
        the active session (reusing session checkpoint baselines and dirty editor
        state), optionally filtered to a file path or directory prefix. Pass
        `{ includeContent: true, maxContentBytes? }` to include `before`/`after`
        text snapshots for diffing.
  - api.isBinary(filepath) -> Promise<boolean> Checks whether a file contains
        binary bytes.

Context & Configuration

- api.mode string Active execution mode: "plan", "ask", or "code".
- api.planFile string Path to implementation plan file (".agent_plan.md").
- api.wsKey string Stable identifier for the currently open workspace (useful
    for isolating per-workspace state or respawning nested workers across
    workspace switches).
- api.hasVision boolean True when the session's active model supports vision
    (useful for tools with `require_vision: false` that optionally emit images).
- api.getSetting(key) -> Promise<any> Retrieves setting value defined in
    TOOL_META.settings.
  - api.cleanupText(text) -> string Helper that truncates lines exceeding 2000
    chars and caps string to 100k characters.

Dynamic UI & Status

  - api.setHeaderMsg(msg) -> Promise<null> Updates the tool execution status
    line in real-time in the UI header.
  - api.showUI(html, opts?) -> Promise<Object> The single way to render UI in
    the tool box (never sent to the model). State is tracked per run, so
    parallel calls of the same tool do not overwrite each other:
      - Static UI (default): Sets the final card for this run. The last static
        call wins and is what remains in the chat once the tool finishes.
      - Live Stream: If opts.live: true, streams a transient HTML frame into the
        active running box. Live frames are never stored; the final static
        showUI call replaces them. If the tool never makes a static call, no
        card is left behind.
      - Interactive Wait: If html contains an element with a data-choice="value"
        attribute, halts execution until the user clicks it, resolving to {
        choice: "value", cancelled: boolean }. Only a real attribute counts;
        the text "data-choice" in content or CSS does not.
      - opts.autoResolve: true forces display-only even if the html contains
        data-choice attributes (use it for a "completed" card that keeps the
        same markup). opts.autoResolve: false forces an interactive wait.
  - api.validateDisplayHtml(html, opts?) -> Promise<{ ok: boolean, error?:
    string }> Pre-flights HTML in an offscreen sandbox to test for uncaught
    exceptions or rendering failures before showing it to the user.

Networking & Model Delegation

  - api.httpPost(url, opts?) -> Promise<{ ok: boolean, status: number, text:
    string } | { error: string }> Performs HTTP POST from the host origin to
    bypass local network / CORS limitations of the worker. opts: { headers?:
    object, body?: string, timeoutMs?: number }.
  - api.listModels() -> Promise<Array<{ id: string, provider: string, name:
    string, type: string, displayName: string, contextWindow: number,
    vision: boolean }>> Returns all configured models with sanitized IDs (UUIDs)
    and public metadata only (no URL, key, headers, or extraBody). Never
    exposes credentials.
  - api.getDefaultModel(role: string) -> Promise<{ id, uuid, provider, name, type } | null>
    Returns the current default model for a role (`primary`, `title`,
    `compression`, `subagent`, `type1`, `image_gen`, `image_edit`, `tts`, `stt`).
  - api.getModelParams(modelId) -> Promise<{ context_window, vision, timeoutMs,
    maxRetries, params, type, ... } | null> Host-side resolved (inherited)
    parameters for a model. Never exposes URL/key/customHeaders/extraBody.
  - api.callModel(modelId, opts) -> Promise<{ ok: boolean, status: number, text:
    string } | { error: string }> Executes a model call via host authorization
    for a model assigned via a "model" setting, or (when the setting is unset)
    the default for that setting's `defaultRole`. opts: { path: string, body:
    string, timeoutMs?: number }. Timeout precedence: call arg > tool setting >
    model param > provider default > 15s (max 600s). Type/endpoint compatibility
    is enforced host-side (e.g. image paths require an `image_gen` model).

Restricted Internal Host APIs

- api.gitStore(op, params?) -> Promise<Object> Restricted internal host bridge
    reserved exclusively for `bash_run` and `bash_git` (all other tools are
    rejected host-side). Mediates local `.git/` access (`probe`, `manifest`,
    `readBytes`, `writeBatch`, `deleteBatch`) and IndexedDB virtual Git
    snapshots (`virtualLoad`, `virtualSave`, `virtualClear`) while enforcing
    `.git/hooks/**` blocks, `.git/config` sanitization and write protection,
    read-only lease checks, and crash-safe Git flush ordering.

7. Handler Return Values

The handler function can return either a plain string or a structured response
object:

1. Primitive String

return "Task completed successfully.";

2. Structured Output Object (Recommended)

await api.showUI("<div style='color: var(--green);'>Rich visual card for user UI</div>");

return {
    output: "Clean text data sent to the LLM context window.",
    summary: "Optional label overriding the tool card header",
    image: "data:image/png;base64,..." // Optional visual input for vision models (single image),
    // images: [                                  // Preferred multi-image field
    //     "data:image/png;base64,..."            //   a data-URL string, or
    //     { url: "data:image/jpeg;base64,...",   //   an object; label becomes
    //       label: "page 3 of report.pdf" }      //   the caption shown to the model
    // ]
};

  - Separation of Concerns: output is returned to the model context. UI passed
    to api.showUI is only shown in the frontend. Always keep large HTML/SVG
    trees in api.showUI to prevent context pollution.
  - Deprecated: returning { displayHtml } still works so existing tools keep
    running (it takes precedence over the last api.showUI call), but new tools
    should call api.showUI instead.
  - Header Summary: summary overrides the default arg-based header in the UI
    card.
  - Multimodal Feedback: If image is set (data URL) and the current model
    supports vision, Ion feeds the image back into the conversation context as a
    user message turn. For multiple images, prefer the images array: a list of
    data-URL strings or { url, label? } objects. images takes precedence over
    image (if both are set, only images is used; image remains supported for
    backward compatibility). All entries are fed back as image_url parts of a
    single user message turn (along with one text part captioning the batch, or
    the entry's label when there is exactly one image, e.g. "page 3 of
    report.pdf").

8. Interactive Tools & Live UI

A. Waiting for User Choice (show_options pattern)

Mark tool as interactive: true in TOOL_META. Embed data-choice attributes in
clickable buttons:

const html = `
<div style="display: flex; gap: 8px;">
    <button type="button" data-choice="accept" style="padding: 6px 12px; cursor: pointer;">Accept</button>
    <button type="button" data-choice="reject" style="padding: 6px 12px; cursor: pointer;">Reject</button>
</div>
`;

const res = await api.showUI(html);
if (res.cancelled) {
    return "User dismissed the action.";
}

// Optional: show the resolved state. If this card keeps data-choice attributes
// (e.g. disabled-looking buttons), pass autoResolve: true so it does not wait
// for another click.
await api.showUI(resolvedHtml, { autoResolve: true });
return `User clicked: ${res.choice}`;

B. Live Terminal / Progress Streaming (py_run pattern)

Stream transient updates without cluttering final history:

for (let i = 0; i <= 100; i += 25) {
    await api.setHeaderMsg(`Processing ${i}%...`);
    await api.showUI(`
        <div data-live-scroll style="padding: 8px; font-family: var(--font-mono);">
            Progress: ${i}%
        </div>
    `, { live: true });
    await new Promise(r => setTimeout(r, 200));
}

// Replace the transient frames with the final card (static call, last one wins).
await api.showUI(finalHtml);

9. Security, Paths & Sandboxing Rules

Path Isolation & Protection

Tools must never bypass path checks. The following boundaries are enforced by
host APIs:

  - Protected Files: .git, .env, id_rsa, *.pem, *.key, *.sqlite, and files
    matched by .gitignore are blocked from tool reads and writes.
  - Internal .agent/ Workspace:
      - .agent/models.json and .agent/config.json are user-owned private files.
        Tools cannot read or edit them.
      - .agent/prompts/ files are read-only to tools. `.agent/prompts/system.md` is a meta prompt
        prepended to every mode prompt. Supported variables in prompt bodies: `{{modeName}}`,
        `{{modes}}`, `{{tools}}`, `{{planFile}}` and `{{mode}}`.
      - .agent/attachments/ files are virtual read-only session resources.
      - .agent/tools/ scripts can only be modified by the edit/write tools if
        the tool is explicitly unlocked by the user in the UI.

Theme & Styling Conventions

When building HTML for api.showUI, always inherit Ion theme CSS variables:

  - Backgrounds: var(--bg-main), var(--bg-panel), var(--bg-input)
  - Borders: var(--border), var(--border-highlight)
  - Typography: var(--fg), var(--dim), var(--font-mono)
  - Accent & Status: var(--primary), var(--accent), var(--green), var(--red),
    var(--yellow), var(--blue)

10. Reference Tool Implementations

Example 1: Pure Computation Tool

// .agent/tools/hash_check.js
const TOOL_META = {
    name: "hash_check",
    description: "Computes SHA-256 hash of a file in the workspace.",
    parameters: {
        type: "object",
        properties: {
            filepath: { type: "string", description: "Target file." }
        },
        required: ["filepath"]
    },
    modes: ["plan", "ask", "code"],
    permission: "always",
    toolBox: 1
};

async function handler(args, api) {
    const bytes = await api.readFileBytes(args.filepath);
    if (typeof bytes === "string") return bytes; // Passes through "ERROR: ..."

    const digestBuffer = await crypto.subtle.digest("SHA-256", bytes);
    const hash = Array.from(new Uint8Array(digestBuffer))
        .map(b => b.toString(16).padStart(2, "0"))
        .join("");

    await api.showUI(`
        <div style="font-family: var(--font-mono); padding: 8px; background: var(--bg-input); border-radius: 6px;">
            <div style="color: var(--dim); font-size: 11px;">${args.filepath}</div>
            <div style="color: var(--primary); font-weight: 600; font-size: 12px; margin-top: 4px;">${hash}</div>
        </div>
    `);

    return {
        output: `${args.filepath} SHA-256: ${hash}`,
        summary: `SHA-256: ${args.filepath}`
    };
}

Example 2: Interactive Configuration Tool

// .agent/tools/prompt_confirm.js
const TOOL_META = {
    name: "prompt_confirm",
    description: "Ask the user to confirm an action before proceeding.",
    interactive: true,
    toolBox: 1,
    parameters: {
        type: "object",
        properties: {
            message: { type: "string", description: "Confirmation question." }
        },
        required: ["message"]
    },
    modes: ["code"]
};

async function handler(args, api) {
    await api.setHeaderMsg("Awaiting confirmation...");

    const card = `
        <div style="padding: 10px; background: var(--bg-panel); border: 1px solid var(--border); border-radius: 6px;">
            <div style="font-size: 12px; color: var(--fg); margin-bottom: 8px;">${args.message}</div>
            <div style="display: flex; gap: 6px;">
                <button type="button" data-choice="yes" style="padding: 4px 10px; background: var(--primary); color: #000; font-weight: 600; border: none; border-radius: 4px; cursor: pointer;">Confirm</button>
                <button type="button" data-choice="no" style="padding: 4px 10px; background: var(--bg-input); color: var(--fg); border: 1px solid var(--border); border-radius: 4px; cursor: pointer;">Cancel</button>
            </div>
        </div>
    `;

    const res = await api.showUI(card);
    const confirmed = !res.cancelled && res.choice === "yes";

    // No data-choice in the resolved card, so this is a plain display-only call.
    await api.showUI(`<div style="font-size: 11px; color: ${confirmed ? 'var(--green)' : 'var(--red)'}; padding: 4px;">${confirmed ? '✓ Action approved' : '✗ Action rejected'}</div>`);

    return {
        output: confirmed ? "User confirmed the action." : "User cancelled the action.",
        summary: confirmed ? "Confirmed" : "Cancelled"
    };
}

11. Authoring Checklist

Before deploying a tool:

- [ ] Does TOOL_META.name exactly match the file stem (<name>.js)?
- [ ] Are all required parameters listed in TOOL_META.parameters.required?
- [ ] If a string parameter can accept "", is "allowEmpty": true set on that property?
- [ ] Does handler handle binary files using api.isBinary or api.readFileBytes?
- [ ] Is heavy visualization markup rendered via api.showUI rather than embedded in output (and not returned as the deprecated displayHtml)?
- [ ] Are all user-visible strings sanitized against XSS when generating HTML for api.showUI?
- [ ] Does interactive UI use data-choice attributes and set interactive: true in metadata?
- [ ] If a resolved card keeps data-choice attributes, is it shown with { autoResolve: true }?
- [ ] Are transient progress frames sent with { live: true } and followed by a final static showUI call?
- [ ] Are theme colors using CSS variables (var(--fg), var(--primary), etc.)?