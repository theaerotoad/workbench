# Subagent Trace Persistence — Plan

**Note this is superseded by a plan that incorparted feedback from several other reviewers, left here for posterity only at this point.**

Their feedback is below.

**Status:** Proposal only. No code changed yet.
**Authored:** from exploration of `subagents_core.js` / `subagents_ui.js` / `fs_core.js` / `fs.js` / `sessions_storage.js` / `prompt_compression.js` plus three parallel subagent explorations (two completed; the storage one hit its turn cap, and its remaining claims were verified directly in source).
**Scope of the idea:** persist each subagent run's conversation trace (JSON) and final report (Markdown) as workspace files under `.agent/subagent/`, and tell the main agent where the report lives, so findings survive compaction, truncation, session switches, and reloads — instead of living only in an in-memory `Map` and one clipped tool message.

---

## 1. What exists today (verified)

### 1.1 Lifecycle

- Tool surface: `workbench/unpacked/tools/subagent.js:7-76` — `run | status | wait | cancel`, `profile: explore|research`. The handler is a stub; execution is intercepted on the host and delegated to `window.subagentsCore.executeSubagentTool(args, sessionId, runningBox)` (`subagents_core.js:2029-2191`).
- State is a single module-global in-memory registry: `_subagents` (`subagents_core.js:80`), plus `_pendingCompletionsBySession`, `_wakeInFlightBySession`, `_subagentSeq`, and the concurrency semaphore.
- `createSubagentRecord` (`:936-1012`) builds the record and inserts it into `_subagents`. Sync path awaits `_runSubagentLoop(sa, onProgress)` (`:2163`); async path fire-and-forgets it (`:2107-2113`) and queues completions for auto-wake (`_enqueuePendingCompletion`, `:698-711`).
- Terminal handling is in `_runSubagentLoop` (`:1615-1749`): timeout (`:1690-1694`), cancel (`:1695-1699`), budget exhaustion → `done` + `incomplete` (`:1700-1708`), exception → `error` with salvage (`:1726-1735`). `finally` sets `endedAt`, releases the slot, kills the worker pool, resolves `completionPromise` (`:1737-1748`).

### 1.2 Trace and output

| Thing | Where | Form |
|---|---|---|
| Trace | `sa.messages` (`:995`, pushed `:1659`, `:1497-1501`, `:1549-1555`, `:1579-1598`) | OpenAI-style message array — the live context sent each turn (`:1456-1458`) |
| Activity log | `sa.toolLog` (`:996`) | `{tool, desc, error, rejected, outChars}` per call (`:1035`, `:1136`, `:1166`); used only for salvage summaries |
| Final output | `sa.summary` (`:998`) | String; assembled in `_runSubagentTurn` `:1522-1540` (with `_reportParts` reassembly after `finish_reason='length'` cuts), or salvaged on terminal paths |
| Usage telemetry | `sa.usage`, `sa.usageSrc`, `readChars`, … (`:966-979`) | Numbers on the record; attributed to the parent gen at `:637-657` |

### 1.3 What the main LLM actually gets

- `formatSubagentReport(sa)` (`:659-687`) → `[SUBAGENT REPORT: sa_N (profile)]` + meta line (model, status, turns, tools, tokens, read chars, duration, run-granted/rejected tools, `INCOMPLETE:`, `TRUNCATED:`, elided-count, chars/4-estimate caveat) + `sa.summary`. **No cap on the report itself.**
- Sync: returned as `{output, displayHtml, summary}` (`:2182-2190`) and pushed into parent history uncapped (`task_runner.js:729` per exploration).
- Async: same text, injected as a synthetic user turn via `formatSubagentCompletions` (`:772-780`) / `_maybeTriggerAutoWake` (`:797-850`).
- Human-visible chat card preview only: `getReportPreviewChars()` (`:196-200`, Settings `subagent-report-preview-chars`, default 6000).

### 1.4 Nothing is persisted

- "Never persisted" is written into the record comment (`:951-952`); `SUBAGENTS_PLAN.md:18` declares "In-Memory Only (v1)".
- `sa.messages` / `sa.toolLog` / `sa.summary` live only in the `_subagents` Map. On reload, the "View thread" UI shows *"Subagent transcript is only kept in memory for the current session"* (`subagents_ui.js:519, 556`).
- The only durable trace today is the report text inside the parent conversation — and `compressContext` **destructively rewrites** `messages` (`prompt_compression.js:207-208`), keeping subagent reports only as head/tail clips (`SUBAGENT_REPORT_COMPRESSION_CAP = 12000`, `prompt_compression.js:444`). Truncation (`sessions_core.js:595-649`) can delete them entirely. Session switching restores from `chatHTML`/`messages` only (`sessions_storage.js:533-631`).

### 1.5 IDs and ordering today

- `id = sa_${seq}`, `seq = ++_subagentSeq` (`:83, :937-938`) — a page-lifetime monotonic counter. **Resets on reload**; not unique across sessions or page lifetimes. Human label: `${profile} #${seq}` (e.g. `explore #3`).
- `createdAt` / `startedAt` / `deadlineAt` / `endedAt` are `Date.now()` ms (`:960-964`, `:1635-1636`, `:1742`). No wall-clock encoding in the ID.
- `parentSessionId` scopes status/wait/cancel (`:1838`, `:1889`, `:2008`).

---

## 2. The `.agent` write/read problem (the real blocker)

`.agent/subagent/...` is not a directory the app currently knows about, and the generic write/read paths actively refuse it. This must be solved first; it is not a "just call `window.fs.write`" feature.

Verified guards:

1. **`isAgentPath` is an enumeration, not a prefix test** (`fs_utils.js:457-467`): only `CUSTOM_TOOLS_DIR`, `TOOLS_DIR`, viewers dir, prompts dir, attachments dir, skills dir, and `CUSTOM_TOOLS_DIR/*`. `.agent/subagent/` is **not** in it.
2. **`writeDisk` blocks `.agent` creation for non-virtual paths** (`fs_core.js:425-428`): `if (isAgentPath(filePath) && !isVirtualAgentFile(filePath) && !filePath.startsWith('.agent/background.')) → "[blocked] Creation of files/folders inside .agent is not allowed."` Since `.agent/subagent/...` is not an `isAgentPath` match today, it currently falls through to `fs.write` — but the moment we add it to `isAgentPath`, the generic path starts blocking it. (Today, a plain `write` to `.agent/subagent/x.md` via the LLM would actually reach `fs.write` and `rawWrite` — unguarded, untested, and not what we want to rely on.)
3. **Tool reads refuse `.agent` paths** (`fs.js:115-117`, `constants.js:931-932`, `1014-1015`): `isAgentPath(fp) && !isToolFilePath(fp) && !isVirtualAgentFile(fp)` → `ERROR: inside .agent and cannot be read by a tool call`. Skills and attachments are exempted via `isSkillPath` / `isAttachmentPath`; subagent logs would need the same treatment.
4. **`shouldHideFromTools`** (`fs_utils.js:765-772`) only hides `CUSTOM_TOOLS_DIR` when `hide-agent-files` is on; skills/attachments always readable. Subagent logs need a deliberate policy here (see §4.3).
5. **`fs.write`** (`fs_core.js:1323-1367`) only refuses `isSecurityProtectedPath` (hard-protected + gitignored). With `track !== false` (the default) it writes an opsLog/checkpoint entry via `record()` (`:1212-1280`) — meaning every log write would pollute the session's change tracking and checkpoint baseline. Host-written agent files should use `track: false` and go through `rawWrite` semantics, like `writeAgentFileToDisk` (`fs_core.js:~380`) does for agent files.
6. **Virtual (no-`rootHandle`) workspaces**: `rawWrite` without a root handle stores into `registry.files`/`registry.meta` in memory only (`fs.js:142-152`). Whether that registry is re-hydrated after reload depends on the workspace type — this is the one durability claim I could not fully verify (the storage exploration timed out here). The plan must test virtual workspaces explicitly, and the fallback (§5.3) must not depend on it.

**Precedents to follow** (all in `fs_utils.js`): `isSkillPath` (`:474-477`), `isAttachmentPath` (`:487-489`), and their special-casing in `isVirtualAgentFile` (`:638-641`), `shouldHideFromTools`, the read guards, and `fs_core.js:425`. A new `isSubagentLogPath` helper belongs in the same file, with the same `--- AST_EXPORTS_START/END ---` convention.

---

## 3. Proposed design

### 3.1 Layout

One directory per workspace, under the existing `.agent` umbrella:

```
.agent/subagent/
  index.json                          # registry of all runs (see 3.4)
  runs/
    2026-01-15T10-23-45Z__sa-0007__explore.md
    2026-01-15T10-23-45Z__sa-0007__explore.json
    2026-01-15T10-26-02Z__sa-0008__research.md
    2026-01-15T10-26-02Z__sa-0008__research.json
```

**Naming / ordering (the user's question):**

- **Timestamp first** — `YYYY-MM-DDTHH-MM-SSZ` (UTC, filesystem-safe; colons are illegal on Windows/NTFS and discouraged everywhere). Lexicographic sort = chronological order, so `find` / explorer / `ls` read in run order without parsing anything.
- **Then a durable sequence** — `sa-0007`. The current `sa_N` counter resets on reload and collides across sessions, so it cannot name files. Introduce a persisted counter (see 3.5) or derive the sequence from `index.json` (`max(seq)+1` on startup). Keep the human-facing `sa_N` / `profile #N` labels for UI and in-memory addressing; the file name carries the durable number.
- **Then profile** — `explore` / `research`, so a directory listing answers "what kind of run" at a glance.
- **Slug, optionally last** — a sanitized, truncated (≤ 40 chars) slug from `task` or `rationale` improves findability (`…__explore__subagent-improvements.md`). Keep it optional and last so the timestamp+seq prefix always sorts correctly. (Decide at implementation; default: include when task is non-empty after sanitizing.)
- **`.md` = final output** (`sa.summary`, plus the same meta line the parent sees, plus a provenance header — see 3.3). **`.json` = trace** (see 3.2). Same basename, so the pair is trivially discoverable.
- **No session id in the path.** Runs are workspace-global, not session-global; `parentSessionId` goes in the JSON metadata and the index. This is what lets a later session find an earlier session's work.
- **No per-session subdirectories.** They fragment ordering and make "all subagent runs" a recursive scan. One flat `runs/` with timestamp ordering is the whole point.

### 3.2 JSON trace file

One JSON document per run, written once at terminal state (not streamed — see §5.1):

```json
{
  "schemaVersion": 1,
  "id": "sa-0007",
  "legacyId": "sa_7",
  "profile": "explore",
  "status": "done",
  "incomplete": false,
  "parentSessionId": "<session id>",
  "task": "…",
  "scope": "",
  "rationale": "…",
  "model": { "name": "…", "displayName": "…", "hasVision": false },
  "extraTools": [], "rejectedExtraTools": [],
  "createdAt": 1768…, "startedAt": …, "endedAt": …, "deadlineAt": …,
  "turn": 4, "maxTurns": 15, "toolCallCount": 12,
  "usage": { "prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0 },
  "usageSrc": { "reportedTurns": 0, "estimatedTurns": 0 },
  "readChars": 0, "readCharsByTool": {}, "peakPromptTokens": 0,
  "report": { "file": "2026-…__sa-0007__explore.md", "chars": 0, "truncated": false, "lengthContinues": 0 },
  "toolLog": [ { "tool": "grep", "desc": "…", "error": false, "outChars": 1234 } ],
  "messages": [ { "role": "user", "content": "…" }, { "role": "assistant", "content": "…", "tool_calls": […] }, { "role": "tool", "tool_call_id": "…", "name": "…", "content": "…" } ],
  "error": null
}
```

Notes:

- `messages` is serialized **as stored** — i.e. *after* context-guard elisions, which is honest: it is what the model actually saw last. Add a `contextElided: N` count (already tracked as `sa._pressureElided`) so a reader knows the trace is not the pristine first-turn context.
- **Strip runtime-only fields** (`abortCtrl`, `completionPromise`, `resolveCompletion`, `uiRoot`, `wallClockTimerId`, `_liveTurnUsage`, `_turnUsageSnapshot`, `_reportParts`) — an explicit allow-list, not a blacklist, so future record fields don't leak accidentally. A `serializeSubagentTrace(sa)` pure function is the right seam (testable without a DOM).
- **Images**: `sa.messages` can contain `image_url` parts (data URLs, potentially large). Policy: keep the text placeholder, replace data URLs with `{ "type": "image_url", "image_url": { "url": "[image omitted: N chars]" } }` — or a `SUBAGENT_LOG_MAX_IMAGE_URL_CHARS` cap. Decide at implementation; do not silently store megabytes of base64 in a workspace file.
- **Do not advertise the JSON.** The report path is what gets surfaced (§3.3). The JSON is for humans/debugging and for future tooling; the main agent should not be steered to read it by default. (The user explicitly asked for this asymmetry; preserve it in the tool description and in the pointer text.)

### 3.3 Markdown report file

The `.md` is the deliverable. Structure:

```markdown
# Subagent report — explore (sa-0007)

- **Status:** done
- **Model:** …
- **Turns:** 4/15 · **Tools:** 12 · **Tokens:** … · **Read:** … · **Duration:** …
- **Parent session:** …
- **Task:** …

<sa.summary verbatim — the exact body that was returned to the parent>
```

- The body must be **byte-identical** to `sa.summary` (including the `_lengthContinues` / `_finalTruncated` tails). That is the integrity invariant the existing tests already protect for `formatSubagentReport`; the file version must not diverge from the in-memory one.
- The meta line should reuse the same facts as `formatSubagentReport` (`:663-684`), not re-derive them — ideally by factoring a shared `buildSubagentMetaLines(sa)` used by both. If factoring is too invasive, accept duplication but add a test asserting the key facts appear in both.

### 3.4 `index.json` registry

A single small file, rewritten (atomically enough for this app: write-then-replace via `rawWrite`) on each run completion:

```json
{ "schemaVersion": 1, "nextSeq": 8, "runs": [ { "id": "sa-0007", "profile": "explore", "status": "done", "startedAt": …, "endedAt": …, "report": "runs/…md", "trace": "runs/…json", "task": "…" } ] }
```

- **Why:** the main agent (and the user) need "what runs exist" without scanning the directory and parsing timestamps; it is also the durable source for the next sequence number (see 3.5). Keep entries small — no message content.
- **Ordering:** append on completion (completion order), not creation order; a run's entry only exists once its files do. Sort by `startedAt` at read time if needed.
- **Retention:** unbounded growth is a real risk (a heavy user could generate hundreds of runs). Phase 1: no pruning, but record the decision. Phase 2 (separate plan): a retention cap (e.g. keep last 100 runs / 30 days) with a setting, and a "prune" action. Do not build pruning into v1.

### 3.5 Durable sequence numbers

`_subagentSeq` resets on reload (`:83`). Options, in preference order:

1. **Read `index.json` at startup** (lazily, on first subagent creation) and set `_subagentSeq = max(existing seq, index.nextSeq - 1)`. Simple, uses the artifact we're already writing, no new store.
2. **Persist a counter in `AppConfig`** (`subagent-seq` key, `constants.js:62-75` is the default table). One-line, but writes config on every run and risks clobbering concurrent edits.
3. **Keep `sa_N` for memory only, generate file names from `Date.now()` + random suffix.** Avoids collisions without a counter, but loses the human-readable ordering the user asked about.

Recommend (1), with the in-memory `sa_N` kept unchanged for all existing UI/addressing code. The file-name sequence and the in-memory `seq` become *separate* concepts: `sa.seq` (page-lifetime, for labels) and `sa.durableSeq` (persisted, for files). That separation keeps the change surgical.

### 3.6 Telling the main agent

This is the behaviour change that makes the feature useful. Two delivery paths, both funnel through `formatSubagentReport`:

1. **Sync run** (`executeSubagentTool` `:2186-2190`) and **status/wait** (`_handleStatusAction` `:1860-1862`, `_handleWaitAction` `:1981`) and **async wake** (`formatSubagentCompletions`, `:772-780`): append one pointer line to the report output:

   ```
   Full report saved to .agent/subagent/runs/2026-01-15T10-23-45Z__sa-0007__explore.md (read it with the read tool if you need more than the excerpt above).
   ```

   **Do not change the default body.** The main agent still gets the full report inline today; the pointer is additive. The value shows up when the report is *compressed away* later: the pointer line is short and survives the 12,000-char head/tail clip (`prompt_compression.js:446-453`) if it sits at the **head** of the output (head clip keeps the first 4,000 chars by default — verify the exact head/tail split before placing it; safer: put the pointer in the meta block, right after the `[SUBAGENT REPORT …]` header, so it is in the head region under any clip ratio).
2. **Async launch acknowledgment** (`:2118-2119`): add `Report will be saved to .agent/subagent/runs/…` only once the durable name is known — which requires reserving the file name at creation time (3.5) rather than at completion. Reserving the name at creation is cheap and makes the pointer knowable before the run finishes; the file itself is only written at terminal state. **Recommended:** reserve at creation, write at completion.
3. **Tool description** (`tools/subagent.js:9`): add one sentence — "Finished reports are saved as Markdown under `.agent/subagent/runs/`; the report returned to you includes the file path." Do not mention the JSON.
4. **Parent card** (`subagents_ui.js:567-634` + fallback `:859-894`): add a "Saved report" link/button next to "View thread" (see §6).

### 3.7 Read policy for the logs

- Add `isSubagentLogPath(path)` in `fs_utils.js` (next to `isAttachmentPath`, `:487-489`).
- **`.md` reports: readable by tools** (the whole point — the main agent must be able to `read` them after compaction). Exempt from the `.agent` read guard (`fs.js:115-117`, `constants.js:931-932, 1014-1015`) and from `shouldHideFromTools` (`fs_utils.js:765-772`), mirroring skills/attachments.
- **`.json` traces: readable too, but not advertised.** Same exemption (the agent can read it if it really needs the trace; nothing steers it there). Hiding it would just create a confusing "the file exists but read fails" trap.
- **Writes: host-only.** The LLM must not be able to write or edit `.agent/subagent/**` (it would corrupt the index and the pairing invariant). Block in `writeDisk` (`fs_core.js:425-428` area) and in `fs.write`/`fs.edit` (`:1323-1369`) — the writer is a dedicated internal function (§5.2), not the public `write` API. Also block `rename` into/out of it (`fs_core.js:1377-1416`, alongside the existing `isAgentPath(normTo)` refusal at `:1391-1393`).
- **Explorer visibility:** `.agent` is hidden by default (`hide-agent-files: 'true'`, `constants.js:45`); `.agent/subagent/` should follow the same toggle — i.e. hidden by default, visible when the user flips "Show .agent files". Do **not** add a special-case visibility rule; that is the least surprising behaviour and matches the user's "don't advertise" instinct. (Verify the explorer hide rule actually keys off `hide-agent-files` rather than a hardcoded `.agent` prefix — the storage exploration didn't confirm this; check `ui_layout.js:3165` area and the explorer render path during implementation.)
- **Deletable:** allow manual deletion of individual run files from the explorer (user's files, user's call), but **not** via the LLM, and **not** the index's ability to be hand-edited — if the index and directory disagree, the directory wins on next write (rebuild-on-mismatch, see §5.3). Simpler v1: deletion is allowed, index entries for missing files are pruned lazily on the next run completion. Document it.

---

## 4. Where to hook the write

### 4.1 Single chokepoint

All four terminal paths converge on `_runSubagentLoop`'s `finally` block (`:1737-1748`), which already runs for done/timeout/cancelled/error and for the "cancelled before starting" early return (`:1627-1631` — note: that early return bypasses the `finally`? No — it is inside the `try`, so the `finally` *does* run. Verify during implementation; if the early return skips it, the write must also be called there.)

**Hook:** in the `finally`, after `sa.endedAt = Date.now()` and before/after `sa.resolveCompletion(sa)` — order matters: write the files **before** resolving the completion promise, because `wait` / auto-wake handlers immediately call `formatSubagentReport` and inject the pointer. A write that races the report would produce pointers to not-yet-existing files.

But the `finally` is not `async`-aware in a safe way: it is synchronous. Options:

- **(a)** Make the `finally` body `await` a persist call by restructuring: extract terminal finalization into an `async _finalizeSubagent(sa)` called from the loop, then resolve. Slightly invasive but clean.
- **(b)** `sa.resolveCompletion` is called after kicking off `persistSubagentRun(sa).catch(() => {})` without awaiting — racy, rejected.
- **(c)** Persist in `executeSubagentTool` / async `.then` after `_runSubagentLoop` returns — misses the "cancelled before starting" and bulk-abort paths, and duplicates across three call sites.

Recommend **(a)**: a single `_finalizeSubagent(sa)` (async) that sets `endedAt`, releases the slot, terminates the worker pool, cancels pending permissions, **persists**, then resolves. One call site, every terminal state covered.

### 4.2 The writer

New module `workbench/unpacked/js/modules/subagents_persist.js` (or a section in `subagents_core.js` — see §6). Functions:

- `subagentLogPaths(sa)` → `{ dir, reportPath, tracePath, durableSeq }` (pure, from `createdAt` + `durableSeq` + profile + optional slug).
- `serializeSubagentTrace(sa)` → JSON string (allow-list, §3.2).
- `renderSubagentReportFile(sa)` → Markdown string (§3.3).
- `persistSubagentRun(sa)` → async, best-effort: writes trace + report, then updates `index.json`. **Never throws into the loop** — a failed log write must not fail the subagent or the parent turn. On failure, set `sa._logPersistError` and log via `console.warn`; `formatSubagentReport` omits the pointer line when the file was not written. This is the critical "persistence must not become a new failure mode" rule.
- `loadSubagentIndex()` / `nextDurableSeq()` — startup lazy-load for §3.5.

### 4.3 Write mechanism

Use **`window.rawWrite(path, content)`** (`fs.js:133-200`) directly, after `ensureParentDirs`-equivalent directory creation — *not* `window.fs.write` (`fs_core.js:1323`), because:

- `fs.write` records into the session's opsLog/checkpoint baseline (`record()`, `:1364`) — subagent logs are not user edits and must not show up in the Changes panel or be restorable.
- `fs.write` refuses only `isSecurityProtectedPath`; `.agent/subagent/**` would be *allowed* through it once we add the path guard, but the guard then needs to distinguish host writes from tool writes — which is exactly what a dedicated writer avoids.

`rawWrite` already handles root-handle vs. registry-in-memory workspaces, parent-directory creation (`getDirectoryHandle(p, {create: true})`, `:171-176`), and encoding sniffing. It does **not** create parent dirs via `ensureParentDirs` — the writer must call the same directory-creation loop or `window.rawMkdir` (check what `ensureParentDirs` does at `:1283-1309` and reuse it with `track: false`).

Also: `writeDisk`'s `.agent` block (`fs_core.js:425-428`) is bypassed by calling `rawWrite` directly — which is fine, because `rawWrite` is the low-level primitive that `writeDisk` itself uses (`:1315, :1347`). The guard lives at the public-API layer; the writer is internal. **Document this explicitly in a comment**, or a future reader will "fix" the bypass.

### 4.4 Settings

Add to `CONFIG_DEFAULTS` (`constants.js:62-75`, alongside the other `subagent-*` keys):

- `'subagent-persist-logs': 'true'` — master switch. Default **on** (the feature is the ask), but a switch is cheap and lets a user opt out of workspace clutter.
- `'subagent-persist-traces': 'true'` — write the JSON trace too (vs. report-only). Default on; useful for a user who wants reports but not full transcripts.
- `'subagent-log-slug': 'true'` — include the task-derived slug in file names. Default on; see §3.1.

Settings UI: add three controls to the existing Subagents pane (`index.template.html` Subagents section, wired in `ui_dialogs.js` — see `old_plans_ignore/subagent_use_other_tools.md:285` for the id-drift guard pattern). Phase 1 may ship the config keys with UI following in the same change; do not ship keys with no UI (they'd be invisible).

### 4.5 What does NOT change

- The `subagent` tool schema (`tools/subagent.js`) — no new parameters. Persistence is automatic, not opt-in per call.
- The in-memory record shape, except: add `sa.durableSeq`, `sa._logReportPath`, `sa._logTracePath`, `sa._logPersistError`. Keep `sa.seq` / `sa.id` semantics untouched (tests pin them).
- `formatSubagentReport`'s body — pointer is appended, meta line unchanged.
- The parent-card preview cap (`getReportPreviewChars`, `:196-200`) and the 12,000-char compression cap.
- Subagent tool grants / denylist. Subagents still cannot write; the host writes the logs. (A subagent reading a *previous* run's `.md` report via `read` is possible once §3.7 exemptions land — that is harmless and arguably useful; it is read-only.)

---

## 5. Risks and open questions

### 5.1 Streaming vs. final-only writes

Writing the trace incrementally (per turn) would let a crashed run still leave a partial log — but it would also write a file on every turn, churn the workspace during long runs, and complicate the "write before resolve" ordering. **v1: final-only, one write per file at terminal state.** Accept that a hard page crash mid-run leaves no log (the run itself is already lost in that case — nothing else survives either).

### 5.2 Failure modes to guard

- **Read-only workspace** (`window.isWorkspaceReadOnly?.()`, `fs.js:134`): `rawWrite` throws. Caught by the best-effort wrapper; pointer omitted. Verify the throw propagates as a rejection, not a sync throw, in the async writer.
- **Quota / storage guard**: `storage_guard.js` exists; check whether `rawWrite` is subject to it. If large traces could trip a guard, the writer should catch and degrade to report-only rather than failing the run.
- **Concurrent runs**: two async subagents completing in the same tick both read-modify-write `index.json`. Serialize index updates through a module-level promise chain (`_indexWriteQueue`) so appends don't clobber each other. File names themselves are unique by durable seq, so no collision there.
- **Duplicate durable seq after index loss**: if `index.json` is deleted but `runs/` remains, `max(seq)+1` from a directory scan is the fallback (§3.5). Implement the fallback; it is 20 lines.
- **Trace size**: a 15-turn run with large tool outputs can produce a multi-MB JSON. There is no existing size limit on `rawWrite`. Phase 1: no cap, but record `report.chars` / trace byte count in the index so a future cap is measurable. (If this becomes a problem, the cap should truncate *tool-result contents* in the JSON only, keeping `outChars` accurate — never truncate `messages` silently.)
- **Secrets in traces**: subagents read files the user owns; a trace could contain a token the user happened to read. The JSON is workspace-local and `.agent`-hidden by default, same exposure class as the existing chat history. Do not add redaction in v1; flag it as a known exposure and revisit if `webdav-sync-agent` is ever enabled by default (currently `'false'`, `constants.js:47`).

### 5.3 Virtual workspaces

If `rootHandle` is absent, `rawWrite` writes to `registry.files` (`fs.js:142-152`). Whether that survives reload depends on the virtual-workspace persistence layer, which the storage exploration did not confirm. **Implementation task:** verify with a browser harness — create a virtual workspace, run a subagent, reload, check `.agent/subagent/runs/*.md` is present. If it is not durable there, the honest fallback is: still write (in-memory, visible in the explorer for the session), and document that virtual workspaces get session-only logs. Do not build a parallel IndexedDB store for this — that would be a second persistence system for one feature, and `DURABLE_STORAGE_PLAN.md` already has opinions about storage layers that this plan should not contradict.

### 5.4 `hide-agent-files` and the "don't advertise" goal

The user wants the JSON unadvertised. Hiding `.agent` by default covers both files from the explorer, but the main agent can still `read` them (per §3.7). If "unadvertised" should also mean "the agent never *discovers* them by listing", then `.agent/subagent/` must be excluded from `find`/`grep` scans — check whether scans key off `isAgentPath` or off `hide-agent-files`; if the latter, the §3.7 exemption for `read` must not leak into scan visibility. This is a one-line distinction to get right; call it out in the implementation checklist.

---

## 6. Implementation plan (phases)

### Phase 0 — guards and path helpers (small, no behaviour change)

1. `constants.js`: add `SUBAGENT_LOG_DIR = '.agent/subagent'` and `SUBAGENT_LOG_RUNS_DIR = '.agent/subagent/runs'`; add the three `subagent-persist-*` defaults (`:62-75`); export both constants (the `window.*` + `export { … }` lists at `:2015-2120`).
2. `fs_utils.js`: add `isSubagentLogPath(path)` next to `isAttachmentPath` (`:487-489`) with the standard `AST_EXPORTS` block. Add it to `isVirtualAgentFile`? **No** — virtual agent files are config/tool files with special persistence; logs are ordinary files under a guarded prefix. Decide explicitly and comment.
3. Read exemptions: `fs.js:115-117` and the two `constants.js` guards (`:931-932`, `:1014-1015`) — exempt `isSubagentLogPath`.
4. Write blocks: `fs_core.js:425-428` (add `isSubagentLogPath` to the `.agent` creation block, or a dedicated branch), `fs.write`/`fs.edit` (`:1323-1369`) and `rename` (`:1377-1416`) — refuse LLM writes/renames into `.agent/subagent/**`.
5. Tests: extend `test_subagent_tool_grants.py`-style source-structure tests, or a new `test_subagent_log_paths.py`, asserting the helper exists, the read guards exempt it, and the write guards refuse it.

### Phase 1 — writer + hook (the feature)

6. New module `workbench/unpacked/js/modules/subagents_persist.js`: `subagentLogPaths`, `serializeSubagentTrace`, `renderSubagentReportFile`, `persistSubagentRun`, `loadSubagentIndex`, `nextDurableSeq` (with the directory-scan fallback). Register it as a `<script type="module">` in `index.template.html` **before** `subagents_core.js` (build collects module tags in order — `build_esbuild.py:184-195`). Decide: separate module (clean seam, testable pure functions) vs. section in `subagents_core.js` (avoids load-order risk, but the file is already 2,246 lines). **Recommend separate module**, exporting a `window.subagentsPersist` object the way `subagentsCore` does (`:2242-2244`).
7. `createSubagentRecord` (`:936-1012`): assign `durableSeq` (from `nextDurableSeq()`, synchronously reserved) and precompute `reportPath`/`tracePath`. Keep `seq`/`id` untouched.
8. Restructure `_runSubagentLoop`'s terminal handling into an `async _finalizeSubagent(sa)` (§4.1) that persists before `resolveCompletion`. Handle the "cancelled before starting" early return (`:1627-1631`) — confirm it flows through the same finalization.
9. `formatSubagentReport` (`:659-687`): append the pointer line (head region, §3.6) when `sa._logReportPath` is set and `sa._logPersistError` is absent. All four delivery paths get it for free (sync `:2186`, status `:1861`, wait `:1981`, wake via `formatSubagentCompletions` `:775`).
10. Settings UI for the three keys (Subagents pane + `ui_dialogs.js`), following the existing `subagent-*` wiring.
11. Tests: new `test_subagent_persist.py` (source-structure: hook present, `persistSubagentRun` is best-effort/never throws, pointer in head region, `track: false`/rawWrite used, no `fs.write`) + a `test_subagent_persist_harness.html` browser harness that stubs `window.rawWrite` and asserts the serialized trace/report/index contents for a fixture record (the pattern used by `test_subagent_report_harness.html`). Extend `test_subagent_report_integrity.py` with: pointer omitted on persist failure, report body byte-identical to `sa.summary`.
12. `py_run` verification: `verify.py js-check --module` on both modules + `verify.py unittest` for the new and existing subagent tests (materialize `constants.js`, `subagents_core.js`, `subagents_persist.js`, `subagents_ui.js`, `fs_utils.js`, `fs.js`, `fs_core.js`, `prompt_compression.js`, `index.template.html`).

### Phase 2 — UI and discoverability (separate, optional)

13. Parent card: "Saved report" link (opens the `.md` in a file tab) next to "View thread" (`subagents_ui.js:567-634`, fallback `:859-894`). "View thread" after reload: if no in-memory record but a trace file exists, offer to open the `.json` as a read-only document instead of the "only kept in memory" toast (`subagents_ui.js:553-558`). This is the one place the JSON becomes user-visible — deliberately, on demand.
14. A small "Subagent runs" listing (status bar pill popover extension or a Settings pane list) reading `index.json`. Only if Phase 1 proves out; do not build it speculatively.
15. Retention/pruning policy (§3.4) — a setting + a manual "Prune old runs" action, only after real usage shows growth.

### Out of scope

- Persisting *running* subagents across reloads (resumable runs). The files are a record, not a checkpoint.
- Changing subagent tool grants, the `subagent` tool schema, or the parent-card preview cap.
- A server-side or IndexedDB log store. Workspace files only — that is the ask.
- Rebuilding `workbench/index.html` (generated by `build_esbuild.py`; leave to a native esbuild environment, per `workbench-coding` skill).

---

## 7. Decisions needed from the user

1. **Default on?** Recommend yes for `subagent-persist-logs` and `subagent-persist-traces`. Confirm, or prefer report-only by default.
2. **Slug in file names?** Recommend yes (≤ 40 chars, sanitized). Confirm, or prefer pure timestamp+seq+profile.
3. **`.json` readable by tools?** Recommend yes (readable, unadvertised) over "blocked like other `.agent` files" — the latter creates a "file exists but unreadable" trap. Confirm.
4. **Retention:** accept unbounded growth in v1 (recommend), or specify a cap now?
5. **Separate module vs. section in `subagents_core.js`?** Recommend separate `subagents_persist.js`. Confirm, or prefer keeping everything in the core file.
6. **Pointer wording / placement:** head of the report (recommend, survives compression clipping) vs. after the body. Confirm the "read it with the read tool" phrasing is the right nudge.
7. **Virtual-workspace durability:** if logs turn out to be session-only there (§5.3), accept that asymmetry or scope the feature to real workspaces only? (Decide after Phase 1 testing, but worth flagging now.)

---

## 8. Verification checklist (Phase 1 done when…)

- [ ] Sync run: `.md` and `.json` exist under `.agent/subagent/runs/`, names sort chronologically, `.md` body byte-identical to `sa.summary`, JSON parses and contains the full `messages` array with runtime fields stripped.
- [ ] Async run: pointer appears in the wake injection; files exist *before* the wake fires (no pointer-to-missing-file).
- [ ] Error / timeout / cancel / budget-exhaustion runs all get files (terminal-path coverage, §4.1).
- [ ] Reload: `sa_1` numbering restarts but file names do not collide (durable seq from `index.json`).
- [ ] Compression: after `/compact`, the pointer line survives in the head clip and the main agent can `read` the `.md` and recover the full report.
- [ ] LLM cannot `write`/`edit`/`rename` into `.agent/subagent/**`; `read` succeeds on both `.md` and `.json`.
- [ ] Persist failure (read-only workspace, or stubbed `rawWrite` rejection) does not fail the run and produces no pointer.
- [ ] Two concurrent async runs completing together produce two distinct files and one consistent `index.json`.
- [ ] Existing tests pass: `test_subagent_report_integrity.py`, `test_subagent_tool_grants.py`, `test_subagent_report_harness.html`, `test_subagent_pill_popup.html` (browser harness — manual).
- [ ] JS syntax: `verify.py js-check --module` on `subagents_core.js` and `subagents_persist.js`.


# Feedback from LLM1

All verification is complete — four parallel explore subagents plus my own spot-checks on the contested claims. Here's the review, formatted as a self-contained handoff for the planning LLM.

---

# Review: `workbench/docs/SUBAGENT_PERSISTENCE_PLAN.md`

**Method:** The plan's load-bearing claims were re-verified against source by four parallel exploration subagents (lifecycle/`subagents_core.js`; fs guards/`rawWrite`; compression/sessions/build/tests; UI/sync/cross-cutting), plus direct spot-checks where subagents disagreed. Every reference below was confirmed in source.

**Overall verdict:** The plan is in good shape — lifecycle analysis, the rawWrite-not-fs.write choice, the best-effort persistence rule, and the phase structure all hold up. However, **one core premise in §2 is factually inverted**, which changes the Phase 0 guard strategy, and there are ~10 factual corrections and several design gaps worth resolving before implementation. Details in severity order.

---

## A. Critical premise correction — §2.1 is wrong about `isAgentPath`

**The plan claims** (§2.1): "`isAgentPath` is an enumeration, not a prefix test… `.agent/subagent/` is **not** in it" and therefore "falls through to `fs.write`."

**Actual code** (verified directly):

```js
// workbench/unpacked/js/constants.js:283
const CUSTOM_TOOLS_DIR = '.agent';

// workbench/unpacked/js/modules/fs_utils.js:457-467
function isAgentPath(path) {
    ...
    return path === CUSTOM_TOOLS_DIR ||
           ...
           path.startsWith(CUSTOM_TOOLS_DIR + '/');   // ← generic prefix test
}
```

Because `CUSTOM_TOOLS_DIR === '.agent'`, the last clause makes `isAgentPath` a **generic `.agent/` prefix test**. `.agent/subagent/foo.md` **already matches** `isAgentPath` today. Consequences:

1. **Today, `.agent/subagent/**` is already blocked** from tool reads (`fs.js:115-117`), already blocked from creation via `writeDisk` (`fs_core.js:425-428`), and already hidden from tool listings (`listFiles`/`statFile` filters, `constants.js:1187-1198`). The plan's §2.2 statement that a plain write "would actually reach `fs.write` and `rawWrite` — unguarded, untested" is incorrect; it hits the `writeDisk` block first.
2. **Phase 0 step 2 ("add the directory to `isAgentPath`") is unnecessary and ineffective** — you cannot "add" something that already matches. What's actually needed is an **exemption mechanism** (like the skills/attachments pattern) threaded through the guard sites.
3. **Explorer visibility (§3.7) needs re-derivation:** the explorer file count already excludes `isAgentPath` matches (`workspace_explorer.js:215`), so `.agent/subagent` files are already excluded from counts. Whether the tree *displays* `.agent` under `hide-agent-files` was only partially traced (see §E unknowns) — the toggle demonstrably drives `shouldHideFromTools` (`fs_utils.js:768`) and the settings switch (`ui_layout.js:3167`, `ui_chat.js:674`), but do not assume "hidden by default automatically" without checking `renderTreeNodeChildren` (`workspace_explorer.js:234+`).

**Recommendation:** Rewrite §2.1 around the real architecture: `isAgentPath` = prefix guard; `isSkillPath`/`isAttachmentPath` (`fs_utils.js:474-477, 487-489`) = exemption precedents that carve paths *back out* of the guard at specific call sites. The new `isSubagentLogPath` should follow the carve-out pattern, and Phase 0 becomes "enumerate exemption sites," not "add to enumeration."

---

## B. Factual corrections (verified)

| # | Plan claim | Reality | Evidence |
|---|-----------|---------|----------|
| B1 | Head clip ≈ 4,000 chars (§3.6) | Head = **7,175**, tail = **4,784** (cap 12,000, marker 41 chars, `head = floor((cap−marker)·0.6)`) | `prompt_compression.js:446-453` |
| B2 | "Cancelled-before-starting early return may bypass the `finally`" (§4.1) | Resolved: the early return is **inside** the `try` (`return` from try still runs `finally`). Single chokepoint confirmed. | `subagents_core.js:1622` (try), `:1627-1631` (early return), `:1737-1748` (finally) |
| B3 | Fallback parent card at `subagents_ui.js:859-894` (§3.6) | It's `_buildFallbackParentCardHtml` in **`subagents_core.js:868-894`**, dispatched via `buildParentCardHtml` (`subagents_core.js:896-900`). All 7 `displayHtml` sites route through the dispatcher — one hook covers both cards. | verified |
| B4 | Three read-guard sites (§2.3) | **Four** tool sites: `read` (`fs.js:115-117`), `readImage` (`constants.js:931`), **`contactSheet` (`constants.js:961`) — missed**, `readFileBytes` (`constants.js:1014`); plus `pdf_host.js:175-186` and `viewer_host.js:131-138` chains. Also `shouldHideFromTools` fires **before** the `isAgentPath` guard in `readFileContentForTool` (`fs.js:112` vs `:115`) — exempting only the latter is insufficient. | verified |
| B5 | `writeDisk` blocks "`.agent` creation for non-virtual paths" — implies host could use it (§2.2/§4.3) | The block at `fs_core.js:425-428` has **no `isFromLLMTool` condition** — it blocks host writes through `writeDisk` too. The plan's choice of `rawWrite` is not just cleaner, it's *required* (or `writeDisk` needs an internal-writer flag). | verified |
| B6 | "Existing tests already protect byte-identity of `formatSubagentReport`" (§3.3) | `test_subagent_report_integrity.py` pins clipping/preview invariants (head/tail split, marker text, preview cap clamps), **not** byte-identity of the report body. Keep the invariant, but it needs a new test, not an extended claim. | `workbench/tests/test_subagent_report_integrity.py:137-151` |
| B7 | `sa.messages` push sites listed (§1.2) | Three sites omitted: truncation-continue prompt (`:1515-1518`), image-parts user message (`:1597-1599`), budget-nudge prompt (`:1606-1609`). Relevant to the "serialize as stored" honesty claim and the image policy. | verified |
| B8 | `verify.py` path (§Phase 1 step 12) | `workbench/skills/pyodide-verification/resources/verify.py` (subcommands `unittest`, `js-check`, `html-js-check`); there is no top-level `workbench/verify.py`. | verified |
| B9 | `modelEntry` in JSON schema (§3.2) | `sa.modelEntry` is a **live config object reference** (`subagents_core.js:956`), not a name. Serialization must explicitly map to `{name, displayName, hasVision, contextWindow}` or it leaks/bloats endpoint config. Add to the allow-list work. | verified |

Also confirmed correct: `_subagentSeq` resets on reload (`:83`); `formatSubagentReport` has no body cap (`:659-687`); sync/async paths (`:2163`, `:2107-2113`, `:2186-2190`); `SUBAGENT_REPORT_COMPRESSION_CAP = 12000` at `:444`; compression detection keys off `m.name === 'subagent'` or the `[SUBAGENT REPORT:` prefix (`:478`) so a pointer in the meta block sits safely inside the 7,175-char head; `rename` into/out of `.agent` already refused (`fs_core.js:1388-1393`); `fs.write` accepts `track: false` (`:1327`) and `record()` adds opsLog+checkpoint (`:1212-1281`); `rawWrite` creates parent dirs (`fs.js:171-176`), throws on read-only workspaces (`:134`), and is **not** quota-gated (storage_guard.js is localStorage/IndexedDB-scoped only); `ensureParentDirs` supports `track: false` (`fs_core.js:1283-1309`); build picks up new module `<script>` tags automatically in document order (`build_esbuild.py:184-194` — no build edit needed); all four referenced test files exist; settings wiring pattern (`settings-subagent-*` ids, `initDuoSwitch` in `ui_dialogs.js:144, 204-214, 255-257`) and the id-drift guard at `old_plans_ignore/subagent_use_other_tools.md:285` confirmed.

---

## C. Design concerns and recommendations

### C1. §5.2 "secrets in traces" framing is backwards (sync exposure) — HIGH
- `webdav-sync-agent` is **not** a whole-workspace uploader; it only gates known `.agent` config files (`fs_core.js:371-374`, `workspace_core.js:1172-1267`). On a WebDAV root, the workspace **is remote** — `rawWrite` writes straight to the server via `rootHandle` (`fs.js:171-180`). Trace exposure therefore exists on **every** WebDAV workspace today, independent of the toggle.
- Worse: the WebDAV fast-tree scan **inlines every `.agent/` file's content into `registry.files` in memory** on workspace open (`workspace_core.js:794-796`). Multi-MB traces (which §5.2 admits are uncapped in v1) would be slurped into RAM on every open.
- **Recommend:** (a) rewrite the §5.2 note; (b) exclude `.agent/subagent/` from fast-tree content inlining at `workspace_core.js:794` — one line, do it in Phase 1; (c) add a trace byte-size cap or a `traces-too-large` degradation in v1 given the inlining interaction; (d) consider a setting to disable trace (not report) persistence on remote roots.

### C2. Durable-seq reservation race — HIGH
§3.6 recommends reserving file names at creation; §3.5 option 1 loads `index.json` lazily/async. These conflict: two async launches in the same tick can both see an empty index and reserve the same seq, and `rawWrite` silently overwrites (`fs.js:177`, `create: true`). The index-loss fallback (directory-scan `max(seq)+1`) can also hand out used seqs.
- **Recommend:** specify an explicit creation-time guard — `await loadSubagentIndex()` completes before the first `nextDurableSeq()` reservation (block or queue creation until loaded). Follow the codebase's existing unique-id convention rather than inventing one: `makeSyncId()` (`remote_store.js:177-183`, `crypto.randomUUID` with `getRandomValues` fallback) — a short basename suffix makes collisions structurally impossible and also cleanly covers the index-loss fallback.

### C3. Listing exposure vs. read exemption — HIGH (the §5.4 question, answered)
Scans/traversal never filter `.agent` (`shouldSkipScanEntry`, `fs_utils.js:780-789`; `IGNORED_DIRS` doesn't include it) — visibility is purely at the tool-filter layer, and the tool filters (`listFiles` `constants.js:1187-1193`, `statFile` `:1195-1198`, `fileExists` `:1194`, changes snapshot `workspace_changes.js:244-253`) key off the `isAgentPath` predicate. Since `.agent/subagent` **already matches** `isAgentPath`, it is already hidden from listings.
- **Trap:** the natural exemption implementation — adding `isSubagentLogPath` to `isVirtualAgentFile` (`fs_utils.js:639-641`) — would simultaneously **un-hide the files in `listFiles`/`statFile`** (those filters exempt virtual agent files) and unlock LLM writes through any path guarded only by `isVirtualAgentFile`.
- **Recommend:** keep `isSubagentLogPath` a *separate* predicate (the plan's instinct in Phase 0 step 2 was right, for the wrong reasons). Exempt it **only** at the read-guard sites (B4 list), and add explicit `!isSubagentLogPath(f)` clauses to the listing filters if the "unadvertised in listings" goal matters. Enumerate every `isAgentPath` call site with a keep/exempt decision — the grep set is short: `fs.js:115`; `fs_core.js:425/430/1388/1391`; `constants.js:906/931/961/1014/1057-1124/1192/1198/1259/1273`; `workspace_changes.js:263`; `workspace_core.js:435`; `workspace_explorer.js:215`; `pdf_host.js:189`; `viewer_host.js:138`; `ui_explorer.js:154-278`; `workspace_transfer.js:10,318` (transfers already exclude `.agent` — verified safe).
- Also decide: `workspace_core.js:435` (`refreshPathMeta` skips non-skill `isAgentPath` files) — subagent logs not being skill-exempt would incur per-path WebDAV PROPFIND refreshes.

### C4. "Survives truncation" is overstated — MEDIUM
The plan's header (§ line 5) claims findings survive "compaction, truncation, session switches, and reloads." Verified: `truncateFromMessage` (`sessions_core.js:595-649`) deletes the report message **and everything after it** — including the pointer line. The pointer only survives *compression* (head clip), not truncation. The `.md` file itself survives, but after truncation nothing in the conversation points to it.
- **Recommend:** qualify the claim. If truncation-survival is a real goal, the only mechanism is the pointer living outside the truncated region — which the head-clip already achieves for compression; for truncation, consider having the *parent's* durable session record or the tool description mention `.agent/subagent/index.json` once (a single line in the system prompt/tool description is truncation-proof).

### C5. Cleared-while-unwound records — MEDIUM
`clearSubagentsForSession`/`clearAllSubagents` (`subagents_core.js:1803-1824`) delete records from `_subagents` while the aborted loop is still unwinding; the `finally` then runs on a detached record. A naive `_finalizeSubagent` hook would write trace files for runs the user intentionally cleared.
- **Recommend:** in `_finalizeSubagent`, check `_subagents.has(sa.id)` (or a `sa._cleared` flag) before persisting, and document the decision.

### C6. Virtual-workspace durability — RESOLVED (§5.3 can be closed)
Definitive answer from source: **virtual workspaces (VFS rootHandle) are durable.** `VFSFileHandle.close()` → `vfsChanged` → debounced `vfsFlush` writes a snapshot to IndexedDB store `handles` under key `vws_<vid>` (`vfs.js:27`, `fs_core.js:3-9, 51-97`; forced flush on `pagehide`/`visibilitychange` at `ui_chat.js:898-899`), and `docs/DURABLE_STORAGE_PLAN.md:71` documents the store. The only non-durable case is the **bare-registry fallback** (no rootHandle at all: `fs.js:142-152` — no persistence path exists for it).
- **Recommend:** close §5.3 with this finding; keep a one-line caveat that the bare-registry fallback is session-only, and confirm during Phase 1 testing which workspace types actually hit that fallback (likely rare/legacy). Also honor `DURABLE_STORAGE_PLAN.md` decisions D2/D3/D7: no parallel storage system — if server-side log sync is ever wanted, it goes through `remote_store.js` as a sync layer over existing browser storage, which is exactly what the plan's "workspace files only" scope already implies.

### C7. Conflict with `SUBAGENTS_PLAN.md` — MEDIUM
`docs/SUBAGENTS_PLAN.md:18` declares "In-Memory Only (v1)" and `:431` speculates logs would go to **IndexedDB**; `:398` requires `subagent:*` tabs to be excluded from `persistTabState()`/`saveSession()`. Phase 2's "open the `.json` as a read-only document" must decide between a plain file tab (which would become a *persisted* tab — new behavior contradicting `:398`) and a `subagent:` tab.
- **Recommend:** add a Phase 1 step to update `SUBAGENTS_PLAN.md`'s v1 claims, and a Phase 2 decision note on tab kind.

### C8. Minor items — LOW
- **Serialization allow-list:** also strip `modelEntry` (live object, B9) and `uiRoot` (DOM element — circular-reference hazard for `JSON.stringify`). The plan's list is otherwise complete; all 8 named fields confirmed present (`:963, 967, 980, 982, 1000, 1005-1007`).
- **`toolLog` has no inputs/outputs** (only `{tool, desc, error, outChars, rejected?}`) — the JSON trace is the message history, not a replayable log. Don't advertise it as replay.
- **Usage provenance:** `usageSrc` marks reported-vs-estimated tokens, and `_recordSubagentUsageOnParentGen` (`:637-657`) already attributes totals to the parent gen — don't re-attribute on persist.
- **Explorer manual deletion (§3.7):** creation inside `.agent` is blocked in the explorer UI (`ui_explorer.js:154-168`), consistent with host-only writes; but verify that user-initiated *deletion* of a run file from the explorer routes through an unguarded path before promising it in v1.
- **Pointer wording:** with head = 7,175 (B1), placing the pointer in the meta block right after the `[SUBAGENT REPORT …]` header is comfortably safe under any clip ratio. The plan's "safer" placement instinct is correct; just fix the arithmetic.

---

## D. Answers to the plan's §7 decisions (where evidence exists)

1. **Default on?** No source objection; recommend yes for logs, yes for traces *only if* C1(b)/(c) (fast-tree inlining exclusion + size cap) land first.
2. **Slug in filenames?** Fine, but the slug is LLM/user-influenced text — it must be escaped in any HTML context (parent card) and sanitized hard in filenames. Existing escaping convention: `_esc()` + `normalizeBlockHTML` (`subagents_core.js:922-924`).
3. **`.json` readable by tools?** Agree with the plan (readable, unadvertised) — with C3's explicit listing-filter clauses so "unadvertised" actually holds.
4. **Retention:** agree — unbounded v1, but add the size cap from C1 as the one v1 guardrail.
5. **Separate module:** agree — `subagents_persist.js`; build picks it up automatically (B-list, `build_esbuild.py:184-194`); register before `subagents_core.js` in `index.template.html`; export via the `AST_EXPORTS` + `window.subagentsPersist` pattern (`subagents_core.js:2242-2246`).
6. **Pointer placement:** head/meta block — confirmed safe by B1.
7. **Virtual-workspace durability:** resolved — C6. No asymmetry to accept for VFS workspaces.

---

## E. Remaining unknowns (not resolved by this review)

- The exact tree-render filter for `.agent` display under `hide-agent-files` (`renderTreeNodeChildren`, `workspace_explorer.js:234+`) — trace during Phase 0; the file-count and tool-filter layers are confirmed, the display layer is not.
- The literal `find`/`grep`/`map` tool bodies were not located (they likely route through the `TOOL_API_METHODS` filters above, but unconfirmed) — one targeted grep in `tools_registry.js`/`task_runner.js` during Phase 0 settles whether C3's listing clauses suffice for scans.
- Whether "Delete virtual workspace" (`workspace_core.js:588`) wipes `registry.files` — untraced; relevant only to cleanup semantics.

---

**Bottom line for the planning LLM:** proceed with the plan's architecture (single `finally` chokepoint via async `_finalizeSubagent`, `rawWrite`-based best-effort writer, separate `subagents_persist.js`, durable-seq + timestamp filenames, md-advertised/json-hidden). But first: rewrite §2 around the real `isAgentPath` prefix semantics (A), fix the guard-site enumeration to the four read sites + `shouldHideFromTools` ordering (B4), pin down the index-load-before-first-reservation ordering (C2), add the WebDAV fast-tree inlining exclusion and trace size cap (C1), and enumerate the `isAgentPath` call sites with explicit keep/exempt decisions (C3). Everything else above is correction-level, not architecture-level.

# Feedback from feedback_LLM2

## Independent review handoff — `SUBAGENT_PERSISTENCE_PLAN.md`

**Overall assessment:** the storage idea is sound, and the proposed `.md` report plus `.json` trace split is reasonable. The plan is not implementation-ready yet, however. The most important corrections concern filesystem guards, discovery after compression, finalization races, and filename/index allocation.

### 1. The current `.agent` guard analysis is incorrect

`workbench/docs/SUBAGENT_PERSISTENCE_PLAN.md:48-61` says `.agent/subagent/` is outside `isAgentPath` and could currently reach `fs.write` unguarded. That is not true:

- `CUSTOM_TOOLS_DIR` is already `.agent`: `workbench/unpacked/js/constants.js:283`.
- `isAgentPath` includes `path.startsWith(CUSTOM_TOOLS_DIR + '/')`, so it already covers `.agent/subagent/**`: `workbench/unpacked/js/modules/fs_utils.js:457-466`.
- With default `hide-agent-files=true`, `shouldHideFromTools` also blocks the subtree: `workbench/unpacked/js/constants.js:45`, `workbench/unpacked/js/modules/fs_utils.js:765-772`.
- Normal LLM writes are stopped by the tool-level guard and/or `writeDisk`: `workbench/unpacked/js/constants.js:880-891`, `workbench/unpacked/js/fs_core.js:425-428`.

**Recommended plan change:** replace §2 with an explicit policy matrix rather than isolated exemptions. Define separately:

1. Which files are direct-readable.
2. Which files are LLM-writable.
3. Whether files appear in `listFiles`, `find`, and `grep`.

If the JSON must remain “unadvertised,” direct-read permission and search visibility must be different policies. `find` and `grep` obtain candidates through `listFiles`: `workbench/unpacked/tools/find.js:244-256`, `workbench/unpacked/tools/grep.js:302-307`. Blanket-exempting the log directory from every guard could accidentally make both formats discoverable.

Also audit all related APIs, not just the two cited read guards: `readFileBytes`, `listFiles`, `fileExists`, `statFile`, `mkdir`, `rename`, and `delete` have their own checks in `workbench/unpacked/js/constants.js:893-918`, `1003-1093`, and `1187-1198`.

### 2. Explorer visibility and deletion assumptions need correction

The plan assumes `.agent/subagent/` will be hidden by default with the existing toggle. The explorer currently builds its tree from all registered paths without an agent-file visibility filter: `workbench/unpacked/js/modules/workspace_explorer.js:42-79`, `235-322`. The toggle mainly makes `.agent` faint rather than hiding the subtree: `workbench/unpacked/js/modules/workspace_explorer.js:245-252`.

Manual deletion is also not presently offered for these paths: `contextItemApplies` disables deletable actions for `isAgentPath` unless the path is a specially deletable agent file: `workbench/unpacked/js/modules/fs_utils.js:86-103`.

**Recommended plan change:** explicitly choose explorer behavior. Either:

- accept that logs are visible in the explorer while remaining undiscoverable through `find`/`grep`; or
- implement a deliberate visibility filter and toggle.

If manual deletion is desired, the explorer context-menu rules must be changed too; merely exempting `fs.del` is insufficient.

### 3. A persisted path does not guarantee survival after compression

The plan’s central benefit—recovering reports after compaction—is not guaranteed by putting the path near the head of the report.

- Head/tail clipping applies only to `role === "tool"` messages: `workbench/unpacked/js/modules/prompt_compression.js:446-483`.
- Async subagent completions are injected as a synthetic **user** message, so they bypass that special clipping path: `workbench/unpacked/js/modules/task_runner.js:65-71`.
- Compression sends the clipped transcript to a summarizer and replaces the old messages with the model’s summary: `workbench/unpacked/js/modules/prompt_compression.js:143-149`, `202-208`.
- Truncation can remove messages entirely: `workbench/unpacked/js/modules/sessions_core.js:595-648`.

Adding an instruction to `COMPRESS_PROMPT` (`workbench/unpacked/js/constants.js:254-275`) to preserve report paths is useful, but it is still model-dependent.

**Recommended plan change:** choose a durable discovery mechanism. Options include:

- a stable Markdown index of report paths;
- deterministic extraction and preservation of report pointers during compression;
- reinjection of a small durable report index into parent context.

Also define what should happen after explicit truncation. A path present only in the original tool message is not sufficient for the stated goal.

### 4. Finalization needs a stronger race policy

The “cancelled before starting” early return does pass through `finally`: `workbench/unpacked/js/modules/subagents_core.js:1627-1631`, `1737-1748`.

However, terminal status is assigned before `finally`, and `status` can format a terminal report while persistence is still running: `workbench/unpacked/js/modules/subagents_core.js:1853-1862`. Therefore the proposed condition—“path set and no persist error”—can still produce a pointer to a nonexistent file.

**Recommended plan change:**

- Await finalization inside an async-aware finalizer, with persistence in its own `try/catch`.
- Set a positive flag such as `_logReportPersisted` only after the report write succeeds; gate the pointer on that flag.
- If every delivered terminal report must contain a pointer, make `status`/`wait` await finalization or suppress the full report until finalization completes.
- Never allow persistence rejection to overwrite an already-correct terminal status or salvaged summary.
- Decide whether non-delivered cancelled/cleared runs are persisted. Bulk cancel and clear paths currently mark records undeliverable or remove them from the registry: `workbench/unpacked/js/modules/subagents_core.js:1751-1824`.

Avoid promising a concrete path in the async launch acknowledgment; a reserved name may never be written after a crash or workspace close.

### 5. Durable sequence allocation and `index.json` need simplification

`createSubagentRecord` is synchronous, while loading `index.json` is asynchronous: `workbench/unpacked/js/modules/subagents_core.js:936-1012`. The plan’s “synchronously reserve from the lazily loaded index” approach can produce duplicate sequences.

A simpler robust v1 naming scheme is:

```text
YYYY-MM-DDTHH-MM-SS-mmmZ__<random-suffix>__<profile>__<optional-slug>.md
```

The timestamp preserves chronological ordering; the random suffix avoids same-second and cross-window collisions. Keep `sa_N` unchanged for UI and in-memory addressing.

If a durable numeric sequence is required, preload the index before allowing subagent creation and allocate sequences inside a serialized queue.

Additionally:

- Treat `index.json` as a rebuildable cache, not authoritative state.
- Handle corrupt JSON by rebuilding from the directory scan.
- Reconcile against both the index and directory scan, not only when the index is missing.
- Re-read and merge inside the write queue.
- Account for deletion of the highest-numbered run.
- Remember that `rawWrite` uses ordinary `getFileHandle(..., {create:true})`, not exclusive creation, so cross-window writers can still overwrite: `workbench/unpacked/js/fs.js:177-180`.

Specify slug sanitization with an allow-list such as lowercase alphanumerics and hyphens, collapsing separators and dropping empty slugs.

### 6. Virtual-workspace durability premise needs correction

The plan leaves virtual-workspace durability open, but opened virtual workspaces normally have a VFS `rootHandle`: `workbench/unpacked/js/modules/workspace_transfer.js:354-369`. In that case `rawWrite` uses the handle-based path, and VFS changes are flushed to IndexedDB: `workbench/unpacked/js/fs.js:142-180`, `workbench/unpacked/js/fs_core.js:3-9`, `51-139`.

The in-memory `registry.files` branch is primarily the **no workspace open** case, not the normal virtual-workspace case. Flush is also triggered on page hide/unload-related events: `workbench/unpacked/js/ui_chat.js:898-899`.

Still test:

- reload after a run;
- workspace close/switch during an async run;
- VFS conflict forks, which can redirect writes to a conflict copy: `workbench/unpacked/js/fs_core.js:117-124`.

If the workspace handle is no longer current at finalization, fail persistence cleanly and omit the pointer unless handle-targeted writing is implemented.

### 7. Trace serialization should be described more honestly

The allow-list approach is good, but the trace is not necessarily “what the model actually saw”:

- Images are stored as content-array user messages: `workbench/unpacked/js/modules/subagents_core.js:1585-1599`.
- Outgoing messages are separately limited or stripped for the model: `workbench/unpacked/js/modules/subagents_core.js:1417-1425`.
- Recent tool outputs can remain full-size in storage: `workbench/unpacked/js/modules/subagents_core.js:1574-1584`.
- `readCharsByTool` is initially `null`: `workbench/unpacked/js/modules/subagents_core.js:974`.

**Recommended plan change:** label the JSON as the **stored trace**, not a pristine model-input recording. Define image replacement/removal, null handling, dangling `tool_calls`, and an explicit size/truncation policy. Consider making full JSON traces opt-in because they may contain secrets, large tool outputs, or base64 images; Markdown reports can remain the default deliverable.

### 8. Smaller implementation corrections

- `formatSubagentReport` uses a body fallback when `sa.summary` is empty: `workbench/unpacked/js/modules/subagents_core.js:685`. A file body cannot be “byte-identical to `sa.summary`” in that case. Factor one canonical report builder and test the file’s body region against that builder’s output.
- The inline LLM report is currently uncapped; only the human chat-card preview is capped. Avoid pointer wording that implies the model received only an excerpt.
- There is no standalone `<script type="module">` tag for `subagents_core.js`. It is statically imported from `ui_chat.js:31`, `ui_editor.js:29`, and `ui_explorer.js:29`. Import the persistence module from the core module or those entry points rather than relying on script-tag order.
- `rawWrite` creates disk parent directories but does not register all parent directory metadata: `workbench/unpacked/js/fs.js:171-197`. Still use `ensureParentDirs(..., {track:false})` for registry/explorer consistency: `workbench/unpacked/js/fs_core.js:1283-1309`.

### Minimum additional acceptance tests

1. Direct read versus `listFiles`/`find`/`grep` visibility for both `.md` and `.json`.
2. LLM write/edit/mkdir/rename/delete refusal with the agent-files setting both on and off.
3. Pointer discoverability after compression of both sync tool reports and async wake reports.
4. Every terminal path, including early cancellation, plus a `status` call while persistence is in flight.
5. Persist rejection without status/summary corruption or a pointer to a missing file.
6. Concurrent completions, corrupt/missing index, deleted run files, and cross-window naming.
7. Virtual-workspace reload and workspace switch/close during a run.
8. Serializer fixtures for image content arrays, non-vision stripping, null fields, dangling tool calls, large outputs, and hostile slug text.

**Review method:** I used four parallel read-only subagent investigations; three completed and one timed out with partial findings. I directly verified the critical claims in source. I did not read the root-folder feedback documents, and I made no file changes. This was a source review, not browser/runtime verification.

# Feedback from LLM3

All four subagents landed, and I verified their load-bearing claims directly. Here's the review.

---

# Review: `docs/SUBAGENT_PERSISTENCE_PLAN.md`

*Independent review. `feedback_LLM1.md` / `feedback_LLM2.md` were not read, as instructed. Claims marked **[V]** I verified myself in source; claims marked **[E]** come from the four exploration subagents and are spot-checked but not line-by-line re-read.*

## Verdict

The plan is unusually well-grounded — its lifecycle/trace/report analysis is accurate, and "persistence must not become a new failure mode" (§4.2) is the right central rule. But **one factual error in §2 inverts the whole framing of the "real blocker"**, and there are four unaddressed side effects (memory retention, WebDAV leakage, a settings-exemption trap that re-pollutes the Changes panel, and build wiring) that should change the implementation. There's also a simplification available that deletes three of the plan's moving parts.

---

## A. Corrections to the plan's stated facts

### A1 — §2.1/§2.2 are wrong, and the error inverts the design **[V]**

The plan says `isAgentPath` "is an enumeration, not a prefix test" and that `.agent/subagent/` "is **not** in it" — so a `write` there "currently falls through to `fs.write`."

`CUSTOM_TOOLS_DIR = '.agent'` (`constants.js:283`), and the last clause of `isAgentPath` is a prefix test:

```js
// fs_utils.js:457-467
       path.startsWith(CUSTOM_TOOLS_DIR + '/');   // === '.agent/'
```

So **`isAgentPath('.agent/subagent/runs/x.md')` already returns `true` today.** Every `.agent/**` guard already catches the new subtree. Consequences:

- §2's premise "the moment we add it to `isAgentPath`, the generic path starts blocking it" — it is **already blocked**. `writeDisk` refuses it at `fs_core.js:425-428`; `read` refuses it at `fs.js:115-117`.
- The work is **exemptions, not additions**. That flips the risk profile: Phase 0's danger isn't "forgetting to add a guard," it's "**exempting one place and accidentally un-exempting a dozen others**." `isAgentPath` is consulted from ~25 sites (reads, writes, rename, delete, `listFiles`, `stat`, `@`-mention autocomplete, explorer context menus, checkpoint snapshots, import/export filters).
- §5.4's open question resolves favorably (see C4).

Everything downstream that says "add `isSubagentLogPath` to `isAgentPath`" should be rewritten as "add `isSubagentLogPath` exemptions to the individual read sites."

### A2 — §3.6's compression model is wrong (in a way that helps you) **[V]**

The plan worries the pointer must sit at the head because "head clip keeps the first 4,000 chars." There is no head-only clip for subagent reports:

```js
// prompt_compression.js:446-453
const head = Math.floor((cap - marker.length) * 0.6);   // 7173 @ cap 12000
const tail = cap - marker.length - head;                // 4783
return text.slice(0, head) + marker + text.slice(text.length - tail);
```

Head **and** 4,783 chars of tail are kept, precisely because (comment `:440-442`) the report's END carries the decision-relevant caveats. So **a pointer appended at the end survives.** The plan's head placement is not required, and head placement is slightly *worse* ergonomically: it separates the header/meta block from the body it describes.

Two follow-ups the plan should absorb:

- The pointer consumes ~120 chars of the 4,783-char tail budget, eliding the last ~120 chars of report text on >12k reports. Trivial, but put the pointer on its own final line and note it.
- **Bigger point the plan overweights:** `serializeMessagesForCompression` output is only the *input* to an LLM-written summary that replaces the whole older slice (`prompt_compression.js:202-208`). No report structure survives compaction literally. So the pointer's survival through compression is probabilistic, not guaranteed — the durable artifact is the file on disk, and the honest framing for §8's checklist item "after `/compact`, the pointer line survives in the head clip" is *"the file survives; the pointer usually does."* Don't build a guarantee out of it.

### A3 — "no durable sequence store" is slightly stronger than §3.5 admits **[E]**

`_subagentSeq` is declared once (`subagents_core.js:83`), incremented exactly once (`:937`), never reset, never persisted, and appears in no session save/restore. It only "resets" because the module re-evaluates on reload. Fine — but it means option 1 (derive from `index.json`) is bootstrapping a counter from a file you also have to protect, queue-writes to, and rebuild on mismatch. See **D1** for deleting that whole problem.

### A4 — `createSubagentRecord` is synchronous **[E]**

`subagents_core.js:936`, plain `function`, called from two sites (`:2095`, `:2127`). §3.6's "reserve at creation is cheap" is true only because `executeSubagentTool` (`:2029`) is `async` — so making it `async` is a 2-site change. Worth stating in the plan, because "reserve name at creation" is otherwise the one thing that forces async into the creation path.

### A5 — `rawWrite` does create parent dirs, but only half of them **[V/E]**

`fs.js:171-176` walks `getDirectoryHandle(p, { create: true })` — so §4.3's "`rawWrite` does not create parent dirs" is wrong about the disk. What it *doesn't* do is register the intermediate directories in `registry.meta` (that's `ensureParentDirs`, `fs_core.js:1283`). Every existing caller pairs them (`fs_core.js:376-377`). Keep the pairing; correct the comment so nobody "fixes" it the other way.

### A6 — §6.11's build instruction is wrong for this module **[E]**

`subagents_core.js` is **not** a `<script type="module">` in `index.template.html`. It's an ES import from the three UI entry files (`ui_chat.js:31`, plus `ui_editor.js`, `ui_explorer.js`). `build_esbuild.py:177-198` only harvests top-level tags and follows the import graph from there. So `subagents_persist.js` needs `import './modules/subagents_persist.js';` in **all three** entry files — and there's a precedent test that pins exactly this shape (`test_subagent_tool_grants.py:206-208`). Adding a script tag to the template instead would likely load it in the wrong place or not at all.

---

## B. Risks the plan does not cover

### B1 — Memory retention: traces stay resident in the tab for the whole session **[V]**

This is the finding that changes my recommendation on §5.1 and the deferred trace cap.

```js
// fs.js:193   (end of rawWrite)
registry.files[path] = content;
// fs.js:85    (end of readFileContent)
registry.files[filepath] = text;
```

`rawWrite` caches every byte it writes into `registry.files`, and `readFileContent` caches reads, and **I found no LRU/eviction on either**. So a 3 MB trace is not just written to disk, it's pinned in the tab — then read back into `registry.files` again when the agent reads the `.md`, and again on every workspace scan that re-reads it. Across a heavy session with §5.2's "no cap in Phase 1," this is the most likely real-world failure.

Recommendation: **move the trace size cap from Phase 2 into v1**, and make it cheap: after `rawWrite`, `delete registry.files[path]` for paths where `isSubagentLogPath(path)`, so the writer stays authoritative on disk but doesn't pin content. That's ~3 lines. Then a cap on `messages[]` tool-result content (keeping `outChars` honest, as §5.2 already says) can be a modest number — say 512 KB soft / 2 MB hard.

### B2 — `rawWrite` ignores `webdav-sync-agent`; traces get pushed to the remote **[E]**

Every *app* writer that touches `.agent` gates on `webdav-sync-agent === 'true'` (`fs_core.js:374`, `tools_registry.js:52-54`, `viewers_registry.js:83-85`, `workspace_core.js:207,1176`). `rawWrite` itself has no such check — it PUTs. So on a WebDAV workspace, host-writing via `rawWrite` **sends every trace to the remote server regardless of the off-switch**, which is exactly the exposure §5.2 waved away ("currently `'false'`" — the flag governs the app's writers, not yours).

Compounding this, the server inlines agent text into its scan response:

```python
# server.py:297-303  [V]
is_agent_text = (norm_rel.startswith(".agent/") ...) and (entry.name.endswith(".json") or ... ".md" or ... ".js")
if (entry.name == ".gitignore" or is_agent_text) and stat.st_size < 262144:
    item["content"] = gf.read()
```

and the client caches it: `if (entry.path.startsWith('.agent/')) registry.files[entry.path] = entry.content;` (`workspace_core.js:794` **[V]**). So on WebDAV/server-backed workspaces, **every scan response carries all trace contents under 256 KB into `registry.files`** — B1's memory problem, automated, per scan tick. (The 256 KB boundary also means behavior silently differs by file size.)

This needs an explicit decision, not a footnote. Cheapest defensible answer for v1: honor the flag in the writer (`if (rootHandle.isWebDAV && AppConfig.get('webdav-sync-agent') !== 'true') → skip trace, still write report`), or gate trace persistence off entirely on non-local backends and say so in §7's decision list.

### B3 — The exemption idiom can re-introduce the exact pollution §2.5 avoids **[V]**

The codebase's existing way to make a `.agent` path readable is to OR it into `isVirtualAgentFile` (`fs_utils.js:639-640` — that's how skills and attachments pass). The plan says **no** in §6 Phase 0 item 2, but for the stated reason ("virtual agent files are config/tool files with special persistence"), which understates the case. Here is the real reason:

```js
// workspace_changes.js:263-268  (_listSnapshotPaths)
if (isAgent && isAgent(f) && !(isToolFile && isToolFile(f))
    && !(isVirtualAgent && isVirtualAgent(f)) && !(isSkill && isSkill(f))) return false;
```

Subagent logs are excluded from the per-turn change snapshot **today only because `isAgentPath` catches them**. Fold them into `isVirtualAgentFile` and that exclusion stops firing — they enter `takeWorkspaceSnapshot`, the Changes panel, checkpoint baselines, and become revertible. Same shape at `constants.js:1192` (`listFiles`) and `:1198` (`statFile`).

Note the precedent one line up: `if (isAttachment && isAttachment(f)) return false;` (`:259`) — attachments are excluded by name *precisely because they are transient host-created files.* That is this feature's situation exactly.

So: **dedicated `isSubagentLogPath`, threaded into individual read guards; never into `isVirtualAgentFile`.** Worth promoting to a design invariant with a test, because it's the kind of thing a later "consistency" refactor undoes.

### B4 — Read needs *two* exemptions, and their interaction is your "don't advertise" mechanism **[V]**

Guard order in `readFileContentForTool`:

```js
// fs.js:112 → isAgentPath('.agent/…') is true and hide-agent-files defaults 'true'
if (shouldHideFromTools(filepath)) { return { error: '… hidden from tool access …' }; }
// fs.js:115
if (isAgentPath(filepath) && !isToolFilePath(filepath) && !isVirtualAgentFile(filepath)) { … }
```

`shouldHideFromTools` (`fs_utils.js:765-772`) hides the **entire** `.agent/` subtree when the toggle is on, and fires first. §3.7 treats the exemptions as interchangeable; they're a *pair*, and skills/attachments need both for exactly this reason (`:766-767`).

The good news resolves §5.4's open worry: `listFiles` (`constants.js:1187-1193`) and `statFile` (`:1195-1198`) apply `shouldHideFromTools` **and** `isAgentPath`, so exempting only `shouldHideFromTools` yields **read-by-exact-path = yes, discovery = no.** That's the asymmetry you want, for free, with no new scan-exclusion code.

The one leak: the grep/search path (`workspace_explorer.js:352` **[E]**) applies *only* `shouldHideFromTools`. So exempting there makes trace contents **grep-hittable** while `list_files` still can't see them. Decide explicitly: (a) accept discoverability (arguably fine — nothing steers the model there), or (b) put `isSubagentLogPath` in the search filter so `read` works but grep stays blind. (b) is one line and matches "don't advertise" most literally. My lean: (b), because grep hits surface raw traces with no framing, which is precisely the confusion you're trying to avoid.

### B5 — Terminal-path gaps beyond `_runSubagentLoop`'s `finally` **[E]**

§4.1 is right that the `finally` (`subagents_core.js:1737-1748`) is the chokepoint, that it's inside an `async` function (so `await` is legal), and that the cancelled-before-start early return (`:1626-1631`) is inside the `try` so the `finally` does run — the plan's uncertainty there is resolved: **it runs**. Gaps the plan doesn't name:

- **Page unload / tab close.** No `pagehide` flush for subagents (existing `pagehide` handlers cover `vfsFlushIfDirty` and remote-store only). An async run in flight at unload leaves nothing. Consistent with §5.1's acceptance, but should be listed as a named gap in §8 rather than implied.
- **`clearSubagentsForSession` / `clearAllSubagents` delete records synchronously** (`:1810`, `:1821`) right after cancelling, without awaiting `completionPromise`. The cancelled loop's `finally` still fires later, but **`_finalizeSubagent` must not resolve `sa` through the `_subagents` Map** — it must use the captured object. Callers include workspace close/reload/switch (`workspace_core.js:47,996`), clear-all-sessions (`sessions_core.js:38`), and **lease revocation** (`remote_store.js:2772-2773`) — the last one being exactly when writes will fail.
- **Ordering inside `_finalizeSubagent`:** `_releaseSlot` is at `:1743`, before `resolveCompletion` at `:1746`. If persist is awaited before slot release, a slow disk write throttles the concurrency queue. Do: `endedAt` → **release slot** → persist (bounded) → `resolveCompletion` → `_notifySubagentState`.
- **Add a timeout to the persist await** (~1–2 s). §4.2 says "never throws into the loop," which covers rejection but not a *hung* handle write (revoked FS handle, wedged WebDAV PUT). A hang there wedges `wait` and auto-wake. This is the actual "persistence became a failure mode" scenario.
- **Cancelled runs deliver nothing at all**: `cancelSubagent` sets `deliveredToParent = true` and removes from pending (`:1764-1765`) unless `deliverPartial`. So a cancelled run's file may exist while the parent was never told. Decide whether a `turn === 0` run gets a file at all (recommend: skip — no signal, pure clutter).

### B6 — New untracked files in the user's git repo **[E]**

`.agent` is not in `IGNORED_DIRS` (`constants.js:353-356`) and the app never writes a `.gitignore` (gitignore handling is read-only). So in a local-folder workspace with a real repo, hundreds of trace files appear as untracked noise in `git status` and any commit UI. Don't silently write a `.gitignore` (surprising, and it mutates the user's repo), but do flag it, and consider mentioning it once in the settings control's label.

### B7 — Concurrency is worse than §5.2 describes **[E]**

`_indexWriteQueue` fixes same-tab races only. Local-folder workspaces have **no cross-tab lock** — two tabs read-modify-writing `index.json` is a textbook lost update. With a server, leases are workspace-wide (not path-scoped), so `rawWrite` throws `'Workspace is read-only'` (`fs.js:134`) when another tab holds the lease — note the writer must catch a **throw**, whereas the precedent `writeAgentFileToDisk` (`fs_core.js:372`) silently no-ops, so copying it verbatim gets you an uncaught rejection. Virtual workspaces fork a "(conflict copy)" on CAS conflict. All of this argues for **D1**.

---

## C. Test breakage — narrow but specific **[E]**

Appending a pointer breaks nothing structural (`formatSubagentReport` assertions are all `assertIn`; the return at `subagents_core.js:686` is a single template literal), but two landmines:

1. **`test_subagent_report_integrity.py:451-455`** collects `re.findall(r"sa\.status = '([a-z]+)'", CORE)` and asserts every match is in `{queued, running, done, error, timeout, cancelled}`. Any new `sa.status = 'persisting'`-style assignment in core **fails CI**. If persist state wants a field, add `sa._logPersistState`, not a status.
2. **`test_subagent_report_harness.html:532-535`** asserts clean reports match `!/INCOMPLETE/` and `!/elided/`. Pointer wording must avoid `INCOMPLETE`, `TRUNCATED`, `elided`, `truncations`. Also note `subagents_persist.js` must be **optional at runtime** (`window.subagentsPersist?.…`) — the harnesses import `subagents_core.js` directly and would otherwise break, per the existing `window.subagentsUI?.…` pattern at `:768`.
3. Settings plumbing is 4 touchpoints (`CONFIG_DEFAULTS` `constants.js:63-75`; markup `index.template.html:498-562`; state-sync **and** listener in `ui_dialogs.js`), and `test_subagent_report_integrity.py:396-422` pins exact default strings for existing `subagent-*` keys. There is **no repo-wide id-drift guard**, so a typo'd id passes everything and silently never binds — add the id to the KEYS table in the same change.

---

## D. Structural suggestions

### D1 — Drop `index.json` from v1 (removes ~4 of the plan's risk items)

The plan (§3.4) justifies `index.json` as: "the main agent needs 'what runs exist' without scanning," plus durable `nextSeq`. Both are undermined by other findings:

- **The main agent cannot list `.agent` anyway** (`constants.js:1192` → `isAgentPath`), and §3.7/§5.4 actively *want* it unable to discover runs. So the primary justification is for a consumer that shouldn't exist. The `.md` path is handed to it inline; that's the whole feature.
- **`nextSeq` is derivable**: filenames carry `sa-0007`; `max(seq)` over a directory listing is the durable counter, with no file to corrupt (§3.5's fallback is the whole feature).
- It is the **only shared mutable file**, and therefore the sole source of the cross-tab lost-update problem (B7), the index/directory-mismatch problem (§3.7/§5.2's "rebuild-on-mismatch"), and the write-queue.

So: **v1 = flat `runs/`, name-derived sequence, no index.** Keep `index.json` for Phase 2, when the "Subagent runs" listing UI actually needs it — and then generate it as a *derived cache* from the directory, never a source of truth. This deletes §3.4's queue/mismatch/retention discussion and §5.2's concurrent-index bullet, and makes the whole thing closer to §4.2's "best-effort, never throws" ideal.

### D2 — Reconsider the location (worth one question to the user)

`.agent` buys hide-by-default, which matches the "don't advertise" instinct. Its cost is fighting ~25 guard sites (A1), WebDAV inlining (B2), and the `isVirtualAgentFile` trap (B3). If the actual goals are "survives conversation changes" + "main agent can `read` it," a normal workspace directory is dramatically cheaper — but then it *is* advertised, appears in Changes/git, and the user's original instinct is right that that's undesirable.

I'd keep `.agent` (it's the user's stated preference and the goals genuinely favor it) — but the planning LLM should state the tradeoff explicitly rather than discover the guard cost mid-implementation, and consider the shorter `.agent/runs/` over `.agent/subagent/runs/`.

### D3 — Name the invariants the plan implies but doesn't assert

Worth a short "Invariants" section, each with a test:

1. Persistence never fails, delays-unbounded, or alters a run (§4.2 + B5 timeout).
2. `isSubagentLogPath` is never consulted by `isVirtualAgentFile`, `isToolOrAgentPath`, or the snapshot/listFiles predicates (B3).
3. LLM: `read` yes; `write`/`edit`/`rename`/`delete`/`mkdir` no; discovery via `list_files`/`@`-mention no; grep — per B4's decision.
4. The `.md` body is byte-identical to `sa.summary` (§3.3 — good already; extend to error/timeout/salvage summaries, which take different code paths at `:1726-1735`).
5. Every terminal state runs finalization exactly once, using the captured record, not the Map.

### D4 — Small stuff

- **§3.1 slug**: sanitized against the app's own validator (`fs_utils.js:666` rejects `< > : " | ? *`). Note the timestamp's dash-form isn't just Windows courtesy — `:` is rejected by the app's path validation, so any tool that re-derives the path needs the safe form anyway. Worth stating so it doesn't get "prettified" back to ISO.
- **§3.6 pointer wording**: since `list_files` can't see it, the pointer should preempt the model concluding the file doesn't exist — e.g. *"(saved to `.agent/…` — not listed by `list_files`; read directly by path)"*. Also: §3.6's phrase "if you need more than the excerpt above" is wrong for the sync path, where the parent got the **full** report uncapped (confirmed: no tool-result truncation before history push — `task_runner.js:729,770-771`). Say "if this report is no longer in your context."
- **§5.2 secrets**: strengthen. Beyond "same class as chat history" — traces contain *raw tool output*, which is strictly more likely to hold a copied secret than a curated report, and they persist forever in a workspace that may be synced/shared. A cheap v1 mitigation: don't store `messages[]` at all by default (report-only), make the JSON opt-in.
- **§7 decisions**: add (8) WebDAV/remote policy for traces (B2), (9) trace size cap + registry cache-drop in v1 (B1), (10) grep visibility (B4), (11) index.json in v1 or Phase 2 (D1).

---

## E. What I checked and found sound

No tool-result truncation between report and parent history (`task_runner.js:729,770-771`) — pointer reaches the model intact. `formatSubagentReport` (`:659-687`) is genuinely the single chokepoint for all four delivery paths (sync `:2183/:2187`, status `:1861`, wait `:1981`, wake `:775`). Cancelled-before-start does flow through the `finally`. Duplicate wake injection is adequately guarded (`deliveredToParent` + `_wakeInFlightBySession` + `_removePendingCompletion`). No cross-session injection exists. `rawWrite` bypassing `opsLog`/`modifiedFiles`/checkpoints is real (`fs.js:132`) — logs can't be checkpoint-reverted, which is correct here. `.agent` auto-creates on write. `storage_guard` governs localStorage only, so workspace files can't trip it. The `.agent/background.*` precedent (`ui_layout.js:178-180` → `ensureParentDirs({track:false})` + `rawWrite`) is the right pattern to copy — with the two caveats in B5 (it no-ops rather than throws) and A5 (keep the `ensureParentDirs` pairing).

**Not verified by me:** virtual-workspace `vfsFlush` durability details and the 64 MB `state_api.py` record cap; exact `just-git` interaction; all of §Phase 2 UI. Manual browser verification is still required for everything, per `workbench-coding`.