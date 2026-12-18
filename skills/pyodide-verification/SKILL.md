---
name: pyodide-verification
description: Reusable checks for Python tests and JavaScript syntax in the browser-only Pyodide sandbox.
---

# Pyodide verification

Use this skill when `bash_run` cannot find Python, Node, or esbuild. `py_run` can run Python and validate JavaScript syntax, but it is not a browser or a full module runtime.

## Load files before running tests

Workspace files are lazy-loaded. A test module may compute a path and then call `open()`, causing `LazyFileError` even though the file exists. Materialize the test module's dependencies first:

```python
import pyfs
for path in [
    "workbench/unpacked/js/constants.js",
    "workbench/unpacked/js/modules/subagents_core.js",
    "workbench/unpacked/js/modules/subagents_ui.js",
]:
    await pyfs.materialize(path)
```

For a larger test suite, `await pyfs.mount_subtree("workbench/unpacked")` is a convenient but potentially expensive option. Prefer listing only the files the tests read.

## Reusable resource

`resources/verify.py` provides:

- `unittest`: run a test module after materializing files or mounting a subtree.
- `js-check`: validate JavaScript with `new Function` through `pyodide.code.run_js`.
- `html-js-check`: extract inline scripts from an HTML harness and check them.

Run it through `py_run(filepath=...)`, not `bash_run`. Example:

```text
py_run(
  filepath=".agent/skills/pyodide-verification/resources/verify.py",
  args=["unittest", "test_subagent_report_integrity",
        "--test-dir", "workbench/tests",
        "--materialize", "workbench/unpacked/js/constants.js",
        "--materialize", "workbench/unpacked/js/modules/subagents_core.js",
        "--materialize", "workbench/unpacked/js/modules/subagents_ui.js",
        "--materialize", "workbench/unpacked/js/modules/prompt_compression.js",
        "--materialize", "workbench/unpacked/js/modules/ui_dialogs.js",
        "--materialize", "workbench/unpacked/js/modules/llm_client.js",
        "--materialize", "workbench/unpacked/index.template.html",
        "--materialize", "workbench/unpacked/styles/subagents.css"]
)
```

For JavaScript:

```text
py_run(filepath=".agent/skills/pyodide-verification/resources/verify.py",
       args=["js-check", "workbench/unpacked/js/modules/subagents_ui.js", "--module"])
```

For an HTML browser harness:

```text
py_run(filepath=".agent/skills/pyodide-verification/resources/verify.py",
       args=["html-js-check", "workbench/tests/test_subagent_pill_popup.html"])
```

## Limits

- `new Function` is a syntax check, not a substitute for executing ES modules or browser code. The resource strips static import/export declarations for `--module` syntax checking.
- There is no DOM in the Pyodide worker. DOM interaction tests must be opened as browser HTML harnesses by the user or run in a real browser.
- Do not use these checks to justify a claim that UI behavior was manually verified.
