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
| `Ctrl` `[` / `Ctrl` `]` | Collapse / expand the IDE sidebar |
| `Ctrl` `PageUp` / `PageDown` | Previous / next tab |
| `/` | Slash commands from the prompt |
| `@` | Reference a file in the prompt |
| `Ctrl+Enter` | Send |
| ``Enter` | New line |

Chords like `g c` only fire when the prompt is not focused and no modal is open.

## When editing a text file (in `Monaco`)

| Keys | Action |
| --- | --- |
| `Ctrl-s` | Saves the current file |

## Next

- [Workflows](./workflows.md)
- [Browser support](./browser-support.md)
- [Overview](./index.md)
