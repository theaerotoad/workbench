---
title: Overview
tab: overview
order: 5
summary: Start here — the docs in this panel, in reading order
---

# Overview

workbench is a browser-based coding and research harness. Files, conversations and checkpoints all live locally, and the only thing that leaves your machine is the model call you make.

This panel is backed by the `kb/` folder in the repo — plain markdown that links to itself. Click any link below to swap the content in place; use **Back** to return. The `tab:` and `order:` keys in each file's front matter are what build the tab strip above, so the ordering is declarative and deterministic.

In reading order:

1. [First steps](./getting-started.md) — pick or connect a workspace, choose a
   model, start co-working.
2. [WebDAV](./webdav.md) — mount a real project folder over HTTP, in any browser.
3. [Workflows](./workflows.md) — Plan / Ask / Code modes, sessions, subagents.
4. [Keyboard shortcuts](./shortcuts.md)
5. [Browser support](./browser-support.md) — what each browser can actually open.

## Where things live

| Thing | Location |
| --- | --- |
| Workspace catalog | `localStorage['recent_folders_json']` in your browser |
| Conversations | IndexedDB `CodeAgentStore_v34`, namespaced per workspace |
| Models | `.agent/models.json` inside the workspace |
| Tools / viewers | `.agent/tools/`, `.agent/viewers/` |
| These docs | `kb/*.md` in the repo |

The start screen only ever *reads* the catalog and the conversation index. It never rewrites them. Removing an entry is the one mutation offered, and a virtual workspace asks first because that deletes its files.
