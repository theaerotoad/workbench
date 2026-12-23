---
title: Shortcuts
tab: shortcuts
order: 50
summary: Keyboard shortcuts for the start screen and the workspace
---

# Keyboard Shortcuts

## Start screen

| Keys | Action |
| --- | --- |
| `Ctrl` `K` / `Cmd` `K` | Focus the recent search box |
| `Esc` | Clear the focused search box, or close the mobile workspace drawer |

Search covers workspace names, paths, kind labels and **conversation titles** (and an exact session id). Message bodies are not searched — they live only in per-session records, so a cross-workspace body search would mean loading every conversation of every workspace just to paint the screen. A title match auto-expands that card.

Sort and filter chips are UI state only: they change what you see, never what is stored.

## Inside a workspace

| Keys | Action |
| --- | --- |
| `g` then `c` | Open the session switcher |
| `g` then `w` | Open the workspace switcher |
| `Ctrl` `[` | Collapse / expand the IDE sidebar |
| `Ctrl` `]` | Toggle widescreen split view |
| `Ctrl` `PageUp` / `PageDown` | Previous / next tab |
| `/` | Slash commands from the prompt |
| `@` | Reference a file in the prompt |
| `Ctrl+Enter` / `Cmd+Enter` | Send when idle; while running, Queue follow-up or Steer at the next safe point, according to the selected delivery intent |
| ``Enter` | New line |

The composer defaults to **Queue follow-up**. Multiple queued prompts run one at a time in FIFO order. **Steer at next safe point** adds guidance to the next model request without cancelling the current stream or interrupting a tool batch; every tool result must be committed first. If no further model request occurs, the guidance remains visibly queued instead of being dropped.

The labeled **Stop** button cancels only; it does not send composer text or automatically send queued prompts. Use **Send queued** to start the next queued item explicitly. **Stop and correct** cancels the active task and then sends the composer text (and attachments) as a new correction turn. Tool-approval rejection continues to use the existing rejection-reason field, which is returned to the model as the tool result.

Chords like `g c` only fire when the prompt is not focused and no modal is open.

The sidebar, split-view and tab-cycling shortcuts keep working even when a preview
has focus — an HTML preview, a CSV table, a workflow, a 3D model or the PDF/office
viewer. Clicking inside one of those puts the keyboard in a separate surface, so
they forward these keys back to the app instead of letting the browser handle them
(on macOS, `Cmd` `[` would otherwise navigate Back).

## When editing a text file (in `Monaco`)

| Keys | Action |
| --- | --- |
| `Ctrl-s` | Saves the current file |

## Next

- [Workflows](./workflows.md)
- [Browser support](./browser-support.md)
- [Overview](./index.md)
