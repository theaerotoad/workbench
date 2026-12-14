---
title: First Steps
tab: start
order: 15
summary: Pick or connect a workspace, choose a model, start co-working
---

# First Steps

workbench is a browser-based coding and research harness. Everything — files,
conversations, checkpoints — runs locally against an OpenAI-compatible API you
choose. Nothing leaves your machine except the model calls you make.

## 1. Pick or connect a workspace

Three kinds, all listed in the left rail:

- **Virtual** — created in browser storage (IndexedDB). No disk access needed,
  works in every browser, ideal for scratch work and notes.
- **WebDAV** — a real folder on disk, mounted over HTTP. Works in any browser;
  see [WebDAV](./webdav.md).
- **Local folder** — the File System Access API. Chromium only; see
  [browser support](./browser-support.md).

Use the **Quick Actions** in the left rail, or click any workspace card to open
it and resume where you left off.

## 2. Point it at a model

Models come from `.agent/models.json` inside the workspace. Pick one with the
model button in the prompt bar, or edit the file directly. Local
OpenAI-compatible servers (llama.cpp, Ollama, vLLM) and cloud providers both
work.

## 3. Co-work

Conversations and file changes are tracked **per workspace**, so you can leave a
project mid-thought and pick it up from the start screen. See
[workflows](./workflows.md) for how Plan / Ask / Code differ, and
[shortcuts](./shortcuts.md) for the keyboard.

> Conversations are stored in your browser's IndexedDB under the workspace's own
> namespace. Removing a workspace from the start screen removes its catalog
> entry — and for virtual workspaces, its files. Read the confirmation.

## Next

- [WebDAV](./webdav.md) — mount a real project folder
- [Workflows](./workflows.md) — Plan, Ask, Code, and subagents
- [Keyboard shortcuts](./shortcuts.md)
- [Browser support](./browser-support.md)
