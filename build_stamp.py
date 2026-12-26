#!/usr/bin/env python3
"""Git build stamp: short HEAD revision + commit date.

Shared by build_esbuild.py (baked into the single-file build) and
server.py (advertised via GET /api/server/info for unpacked serving),
so both modes show the same rev/date for the same commit.

Never raises and never prints: any failure (no .git ancestor, git not
on PATH, timeout, non-zero exit, malformed output) degrades to
{"rev": "unknown", "date": <today>}.
"""

import os
import re
import subprocess
from datetime import date

_REV_RE = re.compile(r"^[0-9a-f]{7,40}$")
_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def _fallback():
    return {"rev": "unknown", "date": date.today().isoformat()}


def _find_git_root(start_dir):
    current = os.path.abspath(start_dir)
    while True:
        if os.path.lexists(os.path.join(current, ".git")):
            return current
        parent = os.path.dirname(current)
        if parent == current:
            return None
        current = parent


def _git_output(root, args):
    result = subprocess.run(
        ["git", "-C", root] + args,
        capture_output=True,
        text=True,
        timeout=5,
    )
    if result.returncode != 0:
        raise RuntimeError("git exited %s" % result.returncode)
    return result.stdout.strip()


def get_build_stamp(start_dir=None):
    """Return {"rev": <short hash>, "date": <YYYY-MM-DD commit date>}.

    start_dir defaults to this module's directory (workbench/), so the
    repo is found by walking up from the script, not from cwd.
    """
    try:
        if start_dir is None:
            start_dir = os.path.dirname(os.path.abspath(__file__))
        root = _find_git_root(start_dir)
        if not root:
            return _fallback()
        rev = _git_output(root, ["rev-parse", "--short", "HEAD"])
        commit_date = _git_output(root, ["log", "-1", "--format=%cs"])
        if not _REV_RE.match(rev) or not _DATE_RE.match(commit_date):
            return _fallback()
        return {"rev": rev, "date": commit_date}
    except Exception:
        return _fallback()
