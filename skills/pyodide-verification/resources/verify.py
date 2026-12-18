#!/usr/bin/env python3
"""Dependency-free verification helpers for the browser Pyodide sandbox.

Examples:
  py_run(filepath=".agent/skills/pyodide-verification/resources/verify.py",
         args=["js-check", "workbench/unpacked/js/modules/subagents_ui.js", "--module"])
  py_run(filepath=".agent/skills/pyodide-verification/resources/verify.py",
         args=["html-js-check", "workbench/tests/test_subagent_pill_popup.html"])

The Python test runner also accepts --materialize PATH (repeat as needed).
This tool has no browser DOM or ES-module runtime. See SKILL.md for limits.
"""

import argparse
import json
import os
import re
import sys
import unittest


def workspace_path(path):
    path = str(path).replace("\\", "/")
    if path.startswith("/workspace/"):
        path = path[len("/workspace/"):]
    return path.lstrip("/")


async def materialize(paths):
    import pyfs
    for path in paths:
        path = workspace_path(path)
        await pyfs.materialize(path)
        print("materialized", path)


async def read_text(path):
    import pyfs
    path = workspace_path(path)
    await pyfs.materialize(path)
    return await pyfs.read_text(path)


def run_unittest(module_name, test_dir, paths):
    test_dir = workspace_path(test_dir)
    # Importing a computed test path requires the file to be materialized first.
    # The caller can pass --materialize for every dependency; this module itself
    # is also materialized here through a small async bootstrap below.
    sys.path.insert(0, os.path.abspath(test_dir))
    module = __import__(module_name)
    suite = unittest.TestLoader().loadTestsFromModule(module)
    result = unittest.TextTestRunner(verbosity=1).run(suite)
    print(f"RESULT tests={result.testsRun} failures={len(result.failures)} errors={len(result.errors)}")
    for test, trace in result.failures + result.errors:
        print("FAILED", test, trace[-1500:])
    return 1 if not result.wasSuccessful() else 0


async def run_unittest_async(module_name, test_dir, paths):
    test_dir = workspace_path(test_dir)
    await materialize(paths)
    await materialize([f"{test_dir}/{module_name}.py"])
    return run_unittest(module_name, test_dir, [])


def check_js(source, label, module=False):
    import pyodide
    if module:
        source = re.sub(r"^\s*import\s+[^;]+;\s*$", "", source, flags=re.MULTILINE)
        source = re.sub(r"^\s*export\s*\{[^}]*\}\s*;?\s*$", "", source, flags=re.MULTILINE)
    expression = "new Function(%s); 'syntax ok'" % json.dumps(source)
    try:
        result = pyodide.code.run_js(expression)
        print(label, result)
        return 0
    except Exception as error:
        print(label, "SYNTAX ERROR", repr(error))
        return 1


async def check_html(path):
    text = await read_text(path)
    scripts = re.findall(
        r'<script\b[^>]*type=["\']module["\'][^>]*>([\s\S]*?)</script\s*>',
        text,
        flags=re.IGNORECASE,
    )
    if not scripts:
        print(path, "no module script found")
        return 1
    failed = False
    for index, script in enumerate(scripts, 1):
        failed |= check_js(script, f"{path} module[{index}]", module=True)
    return int(failed)


async def async_main(args):
    if args.command == "unittest":
        return await run_unittest_async(args.module, args.test_dir, args.materialize)
    if args.command == "js-check":
        source = await read_text(args.path)
        return check_js(source, args.path, module=args.module)
    if args.command == "html-js-check":
        return await check_html(args.path)
    return 2


async def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    subparsers = parser.add_subparsers(dest="command", required=True)

    tests = subparsers.add_parser("unittest")
    tests.add_argument("module")
    tests.add_argument("--test-dir", default="workbench/tests")
    tests.add_argument("--materialize", action="append", default=[])

    js = subparsers.add_parser("js-check")
    js.add_argument("path")
    js.add_argument("--module", action="store_true")

    html = subparsers.add_parser("html-js-check")
    html.add_argument("path")

    args = parser.parse_args(argv)
    return await async_main(args)


if __name__ == "__main__":
    # py_run executes scripts with top-level await support.
    raise SystemExit(await main())
