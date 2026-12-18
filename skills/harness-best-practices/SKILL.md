---
name: harness-best-practices
description: Practical rules for working efficiently and safely in the Ion workbench browser workspace.
---

# Harness best practices

Use these rules for routine implementation work in this environment.

## Explore before editing

- Start with `find(pattern="*")`; use `map` for structure and `grep` for usages. Read exact ranges only when needed.
- Batch independent read-only calls. Sequence calls when one result determines the next.
- File tools use workspace-relative paths such as `workbench/src/app.js`; Bash and Pyodide use `/workspace` internally.
- Protected paths such as `.agent` may be hidden from Bash and `find` while the file tools can still read/write them. Verify with `read` and `changes`; do not assume a write failed or copy files elsewhere to work around the protection.
- Re-read the target region after an edit, especially when a tool reports an error, a timeout, or a large diff. A timed-out edit may not have applied.

## Make safe, small changes

- Prefer `edit` with unique, multi-line context for existing files. Never use `write(overwrite=true)` as a scratch operation or to replace a whole source file casually.
- Do not write placeholders into the workspace. Use `/tmp` for scratch code and experiments.
- Preserve indentation, existing exports, and generated-file boundaries. Do not hand-edit generated `workbench/index.html`.
- The `edit` tool accepts either a single search/replace operation or an `edits` batch; do not mix line anchors with batch mode. Check whether a rejected call changed anything before retrying.
- After a suspected destructive edit, inspect `changes` and report it before continuing.

## Use Pyodide deliberately

- `py_run` is a single-threaded WebAssembly worker, not a native shell: no subprocesses, browser DOM, Node, or esbuild.
- Workspace files are lazy-loaded. For computed paths, use `await pyfs.materialize(path)` before `open()` or test imports. `LazyFileError` is a loading issue, not a test failure.
- Use `pyfs.exists`, `pyfs.listdir`, `await pyfs.read_text`, and `await pyfs.read_bytes` for on-demand access.
- Keep probes small and read-only. Do not delete or rewrite workspace files in test code; use `/tmp` for disposable files.
- `pyodide.code.run_js` can validate JavaScript syntax and run non-DOM JavaScript. It cannot validate real browser interactions.

## Verify and communicate honestly

- Run relevant existing tests, syntax checks, and a focused harness where available. Distinguish passed checks from manual checks not run.
- Browser-only behavior still needs a manual browser pass. Report that explicitly rather than implying it was verified.
- Subagent calls are synchronous and serial here. A timed-out subagent may return only partial findings; inspect the relevant source directly instead of treating the timeout as a product failure.
- Watch for user edits between turns and avoid overwriting them.

## Skills

Skills use `.agent/skills/<name>/SKILL.md` with simple YAML frontmatter (`name` and a one-line `description`). The built-in parser is intentionally small; keep frontmatter simple and put detailed instructions in the Markdown body or resource files.
