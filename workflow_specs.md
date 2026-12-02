# Ion Workflow Authoring Guide for LLMs (`*.wf.json`)

This guide is a complete specification for authoring valid, reliable **`*.wf.json`** files for Ion / Workbench's **Workflow** viewer plugin (`workflow_viewer.js`).

---

## 1. Execution Model & Core Rules

Before writing a workflow, keep these runtime guarantees in mind:

- **File extension:** Save workflows as `*.wf.json` (e.g., `workflows/spec-review.wf.json`). Do **not** use `*.wf.run.json` (reserved for run-history sidecars).
- **Strict JSON:** Workflows must be valid JSON (no comments, no trailing commas).
- **Pure LLM execution:** Every step makes a direct, clean-room chat-completion request with **only** the messages and parameters defined by the workflow. There is **no hidden chat history, no Ion system prompt, and no agent tool calling**.
- **Explicit file context:** Because steps cannot call workspace tools (`read`, `grep`, etc.), any file the model needs must be injected via `{{file:inputs.<id>}}` or `{{file:<path>}}`.
- **User-initiated:** Opening a `.wf.json` file never runs it automatically; the user clicks **Run All** or **Run Step**.
- **Model defaults:** Always use `"model": "active"` unless the user explicitly asks for a specific model name. The UI lets the user override the workflow default or any individual step's model at runtime.
- **Security boundaries:** Host path guards block reading or writing protected paths (`.git`, `.env`, keys, credentials) and `.agent/`. Path traversal (`..`) outside the workspace root is rejected.

---

## 2. Top-Level Schema (`version: 1`)

```json
{
  "version": 1,
  "title": "Human-Readable Workflow Name",
  "description": "One-sentence summary of what this workflow does.",
  "defaults": {
    "model": "active",
    "autoProceed": false,
    "params": {
      "temperature": 0.4,
      "max_completion_tokens": 4096
    }
  },
  "inputs": [ ... ],
  "steps": [ ... ]
}
```

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `version` | `1` | **Yes** | Must be the exact number `1`. |
| `title` | `string` | No | Displayed in the workflow header (defaults to filename stem). |
| `description` | `string` | No | Displayed below the title. |
| `defaults.model` | `string` | No | Default model for steps (`"active"`, UUID, `"provider/model"`, `"provider::model"`, or model name). |
| `defaults.autoProceed` | `boolean` | No | If `true`, skips `pauseAfter` checkpoints by default (user can still toggle **Auto-proceed** in the header). |
| `defaults.params` | `object` | No | Default wire parameters inherited by every step (overridden per step). |
| `inputs` | `object[]` | No | Form controls shown in the left panel. May be omitted or empty. |
| `steps` | `object[]` | **Yes** | Non-empty ordered list of static steps and/or dynamic step groups. |

---

## 3. Inputs (`inputs[]`)

Each input object requires a unique `id` matching `^[a-zA-Z_][a-zA-Z0-9_-]*$`.

| `type` | Extra Fields | Description |
| --- | --- | --- |
| `"text"` *(default)* | `default`, `placeholder` | Single-line text input. |
| `"textarea"` | `default`, `placeholder` | Multi-line text box for notes, premises, or pasted snippets. |
| `"number"` | `default`, `min`, `max`, `step`, `placeholder` | Numeric input (stored as a JS number). |
| `"boolean"` | `default` | Checkbox (`true` / `false`). |
| `"select"` | `options` (**required**, non-empty `string[]`), `default` | Dropdown menu. |
| `"file"` | `accept` (`string[]`, e.g. `[".md", ".py"]`), `default`, `placeholder` | Searchable workspace file picker. Stores the workspace-relative file path. |

Common optional fields on all input types: `label` (`string`), `description` (`string`), `required` (`boolean`, default `false`).

---

## 4. Standard Steps (`steps[]`)

A standard step makes one LLM call (plus optional JSON repair retries).

```json
{
  "id": "critique",
  "name": "1. Identify Gaps",
  "model": "active",
  "system": "You are a candid senior software architect.",
  "prompt": "Review {{inputs.doc}}:\n\n{{file:inputs.doc}}",
  "params": {
    "temperature": 0.2,
    "max_completion_tokens": 4096
  },
  "pauseAfter": true,
  "output": {
    "format": "markdown",
    "retryOnInvalidJson": 0,
    "saveTo": "reviews/{{inputs.focus}}-notes.md",
    "saveField": "",
    "autoSave": false
  }
}
```

### Step Fields

- **`id`** *(required)*: Unique identifier matching `^[a-zA-Z_][a-zA-Z0-9_-]*$`. Referenced downstream via `{{steps.<id>.output}}` or `{{steps.<id>.json.<path>}}`.
- **`name`** *(optional)*: Card header title.
- **`model`** *(optional, default `"active"`)*: Model hint. Falls back to the workflow's default model with a UI warning if not found.
- **`system`** *(optional)*: System message. **Omitted completely from wire `messages` if empty/whitespace.**
- **`prompt`** *(optional)*: User prompt string. Required unless `messages`, `forEach`, or `dynamicSteps` is provided.
- **`messages`** *(optional)*: Array of `{ "role": "system" | "user" | "assistant", "content": "..." }` for few-shot or multi-turn prompts. Takes precedence over `prompt`. If `system` is also provided and `messages[0].role !== "system"`, `system` is prepended automatically.
- **`params`** *(optional)*: Merged over `defaults.params`. Only explicitly set keys are sent on the wire. Supported keys:
  - `temperature`, `top_p`, `max_completion_tokens`, `max_tokens`, `reasoning_effort` (`"off"|"minimal"|"low"|"medium"|"high"|"max"`), `stop` (`string | string[]`), `response_format` (`object`), `presence_penalty`, `frequency_penalty`, `seed`.
  - `extra` (`object`): Arbitrary extra keys spread onto the wire body (e.g., local llama.cpp options).
- **`pauseAfter`** *(optional, default `false`)*: Pauses **Run All** after this step finishes so the user can inspect or edit its output before clicking **Continue**. Bypassed when **Auto-proceed** is enabled.
- **`output`** *(optional)*:
  - `format`: `"markdown"` *(default)* | `"text"` | `"json"`.
  - `retryOnInvalidJson`: Integer `0`–`3` (default `0`). If the response fails JSON parsing, automatically sends up to N follow-up repair turns with the exact parse error.
  - `saveTo`: Workspace-root-relative path (supports `{{...}}` interpolation; interpolated values are sanitized so they cannot introduce `/` or `..`).
  - `saveField`: Optional JSON dot/bracket path (e.g., `"prose"`). When saving a JSON step to disk, writes only that extracted field instead of the full JSON envelope.
  - `autoSave`: Boolean (default `false`). Automatically writes to `saveTo` upon step completion (recorded in Ion Session Checkpoints so the user can diff/revert).

---

## 5. Template Interpolation Syntax

Templates are evaluated immediately before each step executes (and when the user clicks **Inspect Prompt**):

| Expression | Resolves To |
| --- | --- |
| `{{inputs.<id>}}` | Value of input `<id>` (for `file` inputs, the workspace-relative path string). |
| `{{file:inputs.<id>}}` | Full text content of the workspace file selected in input `<id>`. Fails cleanly if missing. |
| `{{file:<path>}}` | Full text content of a fixed workspace file (workspace-root-relative unless prefixed with `./` or `../`). |
| `{{steps.<id>.output}}` | Raw output text of step `<id>` (uses the user's edited output if modified). |
| `{{steps.<id>.json}}` | Pretty-printed parsed JSON of step `<id>`'s output. |
| `{{steps.<id>.json.<path>}}` | Specific field extracted from step `<id>`'s JSON output. Supports dot notation and bracket indexing (e.g. `{{steps.outline.json.chapters[0].title}}`). Strings are inserted unquoted; objects/arrays are pretty-printed JSON. **Throws an error if the step output is not valid JSON or the path does not exist.** |
| `{{steps.<groupId>.output}}` | All child outputs of a `forEach` or `dynamicSteps` group joined by `\n\n---\n\n`. |
| `{{steps.<groupId>.outputs}}` | JSON array of all child output strings in a dynamic group. |
| `{{steps.<groupId>.json}}` | JSON array of all parsed child JSON objects in a dynamic group (also supports indexing like `{{steps.chapters.json[0].summary}}`). |

*Note on JSON parsing:* The runner automatically extracts JSON even if the model wraps it in ```` ```json ... ``` ```` fences or adds brief surrounding prose. Still, always instruct models to return raw JSON only and set `"retryOnInvalidJson": 1` or `2` on critical JSON steps.

---

## 6. Dynamic Step Spawning (`forEach` & `dynamicSteps`)

Instead of hardcoding a fixed number of steps, a workflow can include a **dynamic group step** that expands a JSON array produced by an earlier step into live step cards at runtime.

A step may declare **either** `forEach` **or** `dynamicSteps` (never both). Both enforce a `maxSteps` guardrail (default `20`, hard cap `50`).

### Mode A: `forEach` — Fixed Prompt Template Over a Dynamic Array

Use `forEach` when **you (the workflow author)** want full control over the prompt template, and the upstream LLM only determines the list of items (count and item fields).

```json
{
  "id": "draft_sections",
  "name": "2. Draft Sections",
  "forEach": {
    "from": "steps.outline.json.sections",
    "maxSteps": 12,
    "idPrefix": "sec",
    "itemName": "Section {{index}}/{{count}}: {{item.title}}"
  },
  "system": "Write clear technical documentation.",
  "prompt": "Overall Spec:\n{{steps.outline.json.overview}}\n\nPrevious Section Summary:\n{{prev.json.summary}}\n\nNow write section {{index}} of {{count}}: {{item.title}}\nGoals: {{item.goals}}",
  "output": {
    "format": "json",
    "retryOnInvalidJson": 1,
    "saveTo": "docs/{{index}}-{{item.slug}}.md",
    "saveField": "content",
    "autoSave": true
  }
}
```

Extra template variables available inside every `forEach` iteration (including `itemName`, `system`, `prompt`, `messages`, and `output.saveTo`):

- `{{item}}` / `{{item.<path>}}` — Current element of the array.
- `{{index}}` — 1-based iteration number (`1`, `2`, ..., `N`).
- `{{count}}` — Total number of items in the loop.
- `{{prev.output}}` — Output of the immediately preceding iteration (empty string on iteration 1).
- `{{prev.json}}` / `{{prev.json.<path>}}` — Parsed JSON (or field) of the immediately preceding iteration (empty string on iteration 1).

### Mode B: `dynamicSteps` — LLM-Spawned Tasks With Explicit Context Reuse

Use `dynamicSteps` when **the planner LLM itself** should decide the tasks, their writing prompts, their output filenames, and **which earlier outputs each task should reuse**.

```json
{
  "id": "chapters",
  "name": "2. Write Chapters",
  "dynamicSteps": {
    "from": "steps.outline.json.tasks",
    "maxSteps": 15,
    "system": "Write vivid prose. Return raw JSON ONLY: {\"prose\": \"...\", \"summary\": \"3-sentence continuity summary\"}.",
    "promptPrefix": "",
    "promptSuffix": "Write 700–1000 words and return JSON with keys \"prose\" and \"summary\".",
    "saveDir": "book",
    "saveField": "prose",
    "autoSave": true,
    "pauseAfter": false,
    "params": {
      "temperature": 0.8
    }
  },
  "output": {
    "format": "json",
    "retryOnInvalidJson": 1
  }
}
```

#### `dynamicSteps` Configuration Fields

| Field | Type | Description |
| --- | --- | --- |
| `from` | `string` (**required**) | Reference to a JSON array of task objects (e.g., `"steps.outline.json.tasks"`). |
| `maxSteps` | `number` | Cap on spawned steps (default `20`, hard cap `50`). Extra items are truncated with a warning. |
| `system` | `string` | Default system prompt for spawned steps (also supports `{{inputs.*}}` / `{{steps.*}}`). |
| `model` | `string` | Default model for spawned steps (default `"active"`). |
| `promptPrefix` / `promptSuffix` | `string` | Optional text prepended/appended to each spawned task's `prompt`. |
| `params` | `object` | Default parameters for spawned steps. |
| `saveDir` | `string` | Confines all LLM-provided filenames strictly inside this workspace subfolder (e.g., `"book"` → `"book/ch-01.md"`). Strips traversal attempts and duplicate prefixes. |
| `saveField` | `string` | JSON key extracted when saving each spawned step's output to disk (e.g., `"prose"`). |
| `format` | `string` | `"markdown"` \| `"text"` \| `"json"`. |
| `autoSave` | `boolean` | Auto-save each spawned step on completion. |
| `pauseAfter` | `boolean` | Pause after each spawned step (unless Auto-proceed is on). |
| `retryOnInvalidJson` | `number` | `0`–`3` automatic JSON repair retries for each spawned step. |

#### Schema the Planner LLM Should Emit in `tasks[]`

Instruct your planner step to return an array of objects with these keys:

| Key | Required | Description |
| --- | --- | --- |
| `id` | Recommended | Unique step ID (e.g. `"ch_1"`, `"ch_2"`). Sanitized & deduplicated automatically. Allows later tasks to reference this task in `reuse[]`! |
| `name` (or `title`) | Recommended | Human-readable card title (e.g. `"Chapter 1: The Signal"`). |
| `prompt` | **Yes** | The specific instruction/brief for this task (aliases `instruction`, `instructions`, `description` also accepted). |
| `reuse` | Optional | Array of context keys resolved right before this task runs and injected inside a `--- Reused Context ---` block above `prompt`. Accepts:<br>• `"outline.json.story_arc"` or `"steps.outline.json.story_arc"`<br>• `"ch_1.json.summary"` (a field from an earlier spawned task)<br>• `"ch_1"` (full output of an earlier task)<br>• `"inputs.<id>"`, `"file:<path>"`, `"file:inputs.<id>"` |
| `filename` (or `saveTo`) | Optional | Relative filename (confined inside `saveDir` when `saveDir` is set, e.g. `"ch-01.md"`). |
| `system`, `model`, `params`, `pauseAfter`, `format`, `saveField` | Optional | Per-task overrides if the planner needs to vary them. |

*Resilience note:* Unlike `{{steps.x.json.y}}` in a prompt string (which fails fast if missing), an unresolved reference inside a task's `reuse[]` array degrades gracefully to `(unavailable)` so a minor planner typo does not abort the entire run.

---

## 7. Design Patterns & Best Practices

1. **Use the "Envelope + Summary" pattern for long multi-step generations:**
   Have each dynamic step return JSON `{"prose": "...", "summary": "3-sentence continuity summary"}` with `"format": "json"`, `"saveField": "prose"`, and `"retryOnInvalidJson": 1`.
   - Disk files get clean Markdown (`prose` only).
   - Later steps reuse `ch_1.json.summary`, `ch_2.json.summary` instead of full chapter text, preventing context-window bloat while keeping continuity tight.

2. **Pause after planners, auto-proceed when ready:**
   Put `"pauseAfter": true` on the planner step (`outline`), and `"pauseAfter": false` on the spawned execution steps. When the planner finishes, the viewer immediately preview-expands the dynamic group below it—so the user can inspect or edit the JSON plan before burning tokens on all spawned steps, or enable **Auto-proceed** in the header for hands-off runs.

3. **Write unambiguous JSON instructions for planner steps:**
   - Put `"Reply with valid raw JSON ONLY—no markdown fences or commentary."` in `system`.
   - List every required key, its exact type, and an explicit example of the `id` naming convention (`"ch_1"`, `"ch_2"`) so the planner's `reuse[]` arrays reference the exact IDs it emits!
   - Always include `"output": { "format": "json", "retryOnInvalidJson": 2 }` on planner steps.

4. **Confine LLM-chosen filenames with `saveDir`:**
   Whenever `dynamicSteps` has `"autoSave": true`, set `"saveDir"` (e.g., `"book"` or `"outputs/report"`) so generated files never clutter the workspace root.

5. **Set realistic token limits and temperatures:**
   - Planner / JSON extraction steps: lower `temperature` (`0.2`–`0.5`).
   - Creative drafting steps: higher `temperature` (`0.7`–`0.85`).
   - Set `max_completion_tokens` high enough to avoid truncated JSON (e.g., `4096` for outlines or long chapters).

6. **Always end with a synthesis step when appropriate:**
   After a `forEach` or `dynamicSteps` group, a final static step can aggregate everything using `{{steps.<groupId>.json}}` or `{{steps.<groupId>.output}}` to produce a table of contents, editorial check, or executive summary.

---

## 8. Complete Reference Example (Dynamic Multi-Step Workflow)

```json
{
  "version": 1,
  "title": "Dynamic Multi-Chapter Book Writer",
  "description": "Generates a story arc and LLM-defined chapter tasks with explicit context reuse, writes each chapter to book/, and runs a final continuity check.",
  "defaults": {
    "model": "active",
    "autoProceed": false,
    "params": {
      "temperature": 0.7,
      "max_completion_tokens": 4096
    }
  },
  "inputs": [
    {
      "id": "premise",
      "label": "Story Premise",
      "type": "textarea",
      "required": true,
      "placeholder": "Describe the concept, tone, and protagonist..."
    },
    {
      "id": "chapters",
      "label": "Number of Chapters",
      "type": "number",
      "default": 5,
      "min": 2,
      "max": 12,
      "step": 1
    },
    {
      "id": "style",
      "label": "Writing Style",
      "type": "select",
      "options": ["Cinematic Sci-Fi", "Literary & Atmospheric", "Fast-Paced Thriller"],
      "default": "Cinematic Sci-Fi"
    }
  ],
  "steps": [
    {
      "id": "outline",
      "name": "1. Story Arc & Dynamic Chapter Plan",
      "model": "active",
      "system": "You are a fiction architect. Reply with valid raw JSON ONLY—no markdown fences or commentary.",
      "prompt": "Plan a {{inputs.chapters}}-chapter novella in a {{inputs.style}} style for this premise:\n{{inputs.premise}}\n\nReturn a single JSON object with:\n- \"title\": string\n- \"story_arc\": string (3-act arc, themes, ending)\n- \"characters\": string (concise character dossier)\n- \"tasks\": array of exactly {{inputs.chapters}} objects, each with:\n  - \"id\": \"ch_1\", \"ch_2\", ...\n  - \"name\": \"Chapter N: <Title>\"\n  - \"filename\": \"ch-01.md\", \"ch-02.md\", ...\n  - \"reuse\": array of context keys (always include \"outline.json.story_arc\", \"outline.json.characters\", and relevant earlier \"ch_N.json.summary\" keys)\n  - \"prompt\": detailed 3–5 sentence writing brief for the chapter",
      "params": {
        "temperature": 0.4
      },
      "pauseAfter": true,
      "output": {
        "format": "json",
        "retryOnInvalidJson": 2
      }
    },
    {
      "id": "chapters",
      "name": "2. Write Chapters",
      "dynamicSteps": {
        "from": "steps.outline.json.tasks",
        "maxSteps": 15,
        "system": "You are a novelist writing in a {{inputs.style}} style. Maintain strict continuity with the Reused Context. Reply with valid raw JSON ONLY: {\"prose\": \"full chapter in Markdown\", \"summary\": \"3-sentence continuity summary\"}.",
        "promptSuffix": "Write 600–900 words of rich prose and return JSON with keys \"prose\" and \"summary\".",
        "saveDir": "book",
        "saveField": "prose",
        "autoSave": true,
        "pauseAfter": false,
        "params": {
          "temperature": 0.8
        }
      },
      "output": {
        "format": "json",
        "retryOnInvalidJson": 1
      }
    },
    {
      "id": "editorial",
      "name": "3. Blurb & Continuity Check",
      "model": "active",
      "system": "You are a sharp book editor.",
      "prompt": "Write a 150-word back-cover blurb for \"{{steps.outline.json.title}}\" and verify continuity against the arc.\n\n--- Story Arc ---\n{{steps.outline.json.story_arc}}\n\n--- Chapter Summaries & Outputs ---\n{{steps.chapters.json}}",
      "params": {
        "temperature": 0.5
      },
      "output": {
        "format": "markdown",
        "saveTo": "book/00-editorial.md",
        "autoSave": true
      }
    }
  ]
}
```

---

## 9. Authoring Checklist (Verify Before Outputting a `.wf.json`)

- [ ] Valid strict JSON (no comments, no trailing commas) with `"version": 1`.
- [ ] Every input `id` and step `id` matches `^[a-zA-Z_][a-zA-Z0-9_-]*\$` and is unique.
- [ ] Every `select` input defines a non-empty `options` array.
- [ ] Every step uses `"model": "active"` unless a specific model was requested.
- [ ] Every step that reads a workspace file references it via `{{file:inputs.<id>}}` or `{{file:<path>}}` (never assumes tool access).
- [ ] Every JSON planner step sets `"output": { "format": "json", "retryOnInvalidJson": 1 or 2 }` and explicitly specifies exact key names and task `id` conventions so `reuse[]` references match.
- [ ] Every `dynamicSteps` group specifies `maxSteps` and (when `autoSave: true`) `saveDir`.
- [ ] No step combines both `forEach` and `dynamicSteps`.
