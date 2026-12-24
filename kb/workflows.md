---
title: Workflows
tab: workflows
order: 40
summary: Plan, Ask, and Code modes — plus sessions, subagents, and how state is kept
---

# Workflows

## The three modes

**PLAN** — read-only exploration. Maps files and drafts a step-by-step plan into `.agent_plan.md` (creating it with `write`, revising it with `edit`) without touching any other file. Best when you're not sure where a change belongs. `@file` to point it at something specific.

**ASK** — read-only Q&A. Explains behaviour, traces a call path, searches for us- ages. No file edits.

**CODE** — full implementation. Edits files, runs tools, tracks every change so you can revert.

## Sessions

Every workspace holds multiple conversations. Sessions are namespaced per workspace, listed in the session popover in the header, and shown on the start screen as "Last conversation" per card — with message count, accumulated run time and recency, all read from a lightweight index so the start screen stays cheap.

From a card you can **Resume Workspace**, resume a specific older conversation, or start a **+ New session** without opening the workspace first.

## Subagents

For work that's independent of what you're doing: a subagent gets its own context window and read-only tools, and reports back. Useful for auditing a subsystem while you keep editing. See the subagents pill in the status bar for live status.

**Granting tools.** Every subagent keeps the core read tools (`read`, `grep`, `find`, `map`, `changes`, `view_pdf`, `preview_image`, `contact_sheet`, `load_skill`). Tick additional read-only tools per profile under **Settings → Subagents → Subagent tool access**; choices are saved in `.agent/tools.json` for that workspace. Writing, deletion, and code execution are never grantable, so a subagent cannot modify the workspace.

**One-off grants.** For a read-only tool you don't want enabled by default, the agent can request it for a single run with the `tools` argument (e.g. `["diff"]`). It applies to that subagent only and is refused if the tool isn't read-only.

**Prompts.** By default each granted tool call asks for approval (timing out after 90s). Switch that off with **Prompt before a subagent uses a granted tool** for uninterrupted runs.

## Changes and checkpoints

Everything the agent modifies is tracked in the Changes panel, with a diff per file and revert available. Checkpoints snapshot the workspace so an experiment can be unwound wholesale.

## Where state lives

- Files: wherever your workspace points (disk, virtual, or WebDAV).
- Conversations, checkpoints, baselines: IndexedDB, namespaced per workspace.
- Settings and model list: `localStorage`, mirrored into `.agent/` in the
  workspace so they travel with it.
- With `server.py --data-dir`, browser state is additionally persisted to SQLite
  for durability and multi-device sync. One writer per workspace; other tabs open
  read-only with a **Take Over** control.

## Next

- [Keyboard shortcuts](./shortcuts.md)
- [WebDAV](./webdav.md)
- [Browser support](./browser-support.md)
