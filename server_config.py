"""YAML configuration file support for ``server.py``.

This module is a thin, pure layer between a ``workbench.yml`` file and the
existing ``server.main()`` / ``create_app()`` call. It deliberately knows
nothing about Starlette, uvicorn, or any route: it parses and validates YAML,
expands paths, resolves CLI-vs-file precedence, renders the documented
template, and runs the ``--setup`` wizard.

Precedence (highest first): explicit CLI flag > config file > ``DEFAULTS``.

Paths in the config file are expanded (``~`` and ``$VAR``/``${VAR}``) and
relative paths are resolved against the directory containing the config file,
not the process working directory, so a config file stays valid when launched
from elsewhere. ``create_app`` itself does no such expansion (except for
``data_dir``), so this is the one place it happens for config-sourced paths.
"""

import os
import shlex
import sys

import yaml

# Canonical defaults, mirroring create_app() (server.py) plus host/port.
DEFAULTS = {
    "host": "127.0.0.1",
    "port": 5050,
    "webdav_dir": ".",
    "static_dir": "extracted",
    "jsutils_dir": "jsutils",
    "mcp_command": None,
    "stdio_mcp_cfg": None,
    "data_dir": None,
    "sync_secrets": False,
    "max_record_mb": 64,
    "soffice_path": None,
    "max_office_mb": 400,
    "office_timeout_s": 180,
    "office_concurrency": 1,
    "office_allowed_origins": [],
    "skills_dir": None,
    "kb_dir": None,
}

# Schema: section -> key -> kind. Kinds: "int", "bool", "str", "str_list".
_SCHEMA = {
    "server": {"host": "str", "port": "int"},
    "paths": {
        "static_dir": "str",
        "jsutils_dir": "str",
        "webdav_dir": "str",
        "kb_dir": "str",
        "skills_dir": "str",
    },
    "state": {"data_dir": "str", "sync_secrets": "bool", "max_record_mb": "int"},
    "mcp": {"stdio_cfg": "str", "command": "str_list"},
    "office": {
        "soffice_path": "str",
        "max_mb": "int",
        "timeout_s": "int",
        "concurrency": "int",
        "allowed_origins": "str_list",
    },
}

# Path-bearing config keys, as (section, key).
_PATH_KEYS = [
    ("paths", "static_dir"),
    ("paths", "jsutils_dir"),
    ("paths", "webdav_dir"),
    ("paths", "kb_dir"),
    ("paths", "skills_dir"),
    ("state", "data_dir"),
    ("mcp", "stdio_cfg"),
    ("office", "soffice_path"),
]

_INT_RANGES = {
    ("server", "port"): (1, 65535),
    ("state", "max_record_mb"): (1, None),
    ("office", "max_mb"): (1, None),
    ("office", "timeout_s"): (1, None),
    ("office", "concurrency"): (1, None),
}


class ConfigError(ValueError):
    """A user-facing problem with a config file (bad YAML, unknown key, ...)."""


def _check_int(section, key, value):
    if isinstance(value, bool) or not isinstance(value, int):
        raise ConfigError(
            f"{section}.{key}: expected an integer, got {type(value).__name__} ({value!r})"
        )
    low, high = _INT_RANGES.get((section, key), (None, None))
    if low is not None and value < low:
        raise ConfigError(f"{section}.{key}: must be >= {low}, got {value}")
    if high is not None and value > high:
        raise ConfigError(f"{section}.{key}: must be <= {high}, got {value}")


def _check_str_list(section, key, value):
    if isinstance(value, str):
        # Convenience: a single shell-style string splits like the CLI.
        value = shlex.split(value)
    if not isinstance(value, list) or not all(isinstance(v, str) for v in value):
        raise ConfigError(
            f"{section}.{key}: expected a list of strings, got {value!r}"
        )
    return value


def load_config(path):
    """Load and validate the YAML config at ``path``.

    Returns a nested dict containing only the sections/keys present in the
    file (defaults are applied later by :func:`merge_with_cli`). An empty
    file yields ``{}``. Raises :class:`ConfigError` on any problem.
    """
    try:
        with open(path, "r") as f:
            raw = yaml.safe_load(f)
    except FileNotFoundError:
        raise ConfigError(f"config file not found: {path}") from None
    except yaml.YAMLError as exc:
        raise ConfigError(f"{path}: invalid YAML: {exc}") from exc
    except OSError as exc:
        raise ConfigError(f"{path}: cannot read config file: {exc}") from exc

    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise ConfigError(
            f"{path}: top level must be a mapping, got {type(raw).__name__}"
        )

    cfg = {}
    for section, section_value in raw.items():
        if section not in _SCHEMA:
            raise ConfigError(
                f"{section!r}: unknown top-level key (expected one of: "
                f"{', '.join(sorted(_SCHEMA))})"
            )
        if section_value is None:
            cfg[section] = {}
            continue
        if not isinstance(section_value, dict):
            raise ConfigError(
                f"{section}: expected a mapping, got {type(section_value).__name__}"
            )
        cleaned = {}
        for key, value in section_value.items():
            if key not in _SCHEMA[section]:
                raise ConfigError(
                    f"{section}.{key}: unknown key (expected one of: "
                    f"{', '.join(sorted(_SCHEMA[section]))})"
                )
            kind = _SCHEMA[section][key]
            if kind == "int":
                _check_int(section, key, value)
            elif kind == "bool":
                if not isinstance(value, bool):
                    raise ConfigError(
                        f"{section}.{key}: expected true/false, got {value!r}"
                    )
            elif kind == "str":
                if not isinstance(value, str):
                    raise ConfigError(
                        f"{section}.{key}: expected a string, got {value!r}"
                    )
                value = value.strip()
                if value == "" and (section, key) != ("office", "soffice_path"):
                    raise ConfigError(f"{section}.{key}: must not be empty")
            elif kind == "str_list":
                value = _check_str_list(section, key, value)
            cleaned[key] = value
        cfg[section] = cleaned

    mcp = cfg.get("mcp", {})
    if mcp.get("stdio_cfg") and mcp.get("command"):
        raise ConfigError(
            "mcp.stdio_cfg and mcp.command are mutually exclusive; set only one"
        )
    return cfg


def expand_paths(cfg, base_dir):
    """Expand ``~``/``$VAR`` in path values and resolve relative ones.

    ``base_dir`` is the directory containing the config file. Empty/None
    values are left untouched (``office.soffice_path: ""`` means auto-detect).
    Returns a new nested dict; the input is not mutated.
    """
    expanded = {section: dict(values) for section, values in cfg.items()}
    for section, key in _PATH_KEYS:
        values = expanded.get(section)
        if not values or key not in values:
            continue
        value = values[key]
        if not isinstance(value, str) or not value.strip():
            continue
        value = os.path.expandvars(os.path.expanduser(value.strip()))
        if not os.path.isabs(value):
            value = os.path.join(base_dir, value)
        values[key] = os.path.abspath(value)
    return expanded


def _flat_from_config(cfg):
    """Translate a nested config dict into create_app() kwarg names."""
    flat = {}
    for key, value in cfg.get("server", {}).items():
        flat[key] = value
    for key, value in cfg.get("paths", {}).items():
        flat[key] = value
    for key, value in cfg.get("state", {}).items():
        flat[key] = value
    mcp = cfg.get("mcp", {})
    if "stdio_cfg" in mcp:
        flat["stdio_mcp_cfg"] = mcp["stdio_cfg"]
    if "command" in mcp:
        flat["mcp_command"] = mcp["command"]
    office = cfg.get("office", {})
    if "soffice_path" in office and office["soffice_path"]:
        flat["soffice_path"] = office["soffice_path"]
    if "max_mb" in office:
        flat["max_office_mb"] = office["max_mb"]
    if "timeout_s" in office:
        flat["office_timeout_s"] = office["timeout_s"]
    if "concurrency" in office:
        flat["office_concurrency"] = office["concurrency"]
    if "allowed_origins" in office:
        flat["office_allowed_origins"] = office["allowed_origins"]
    return flat


def merge_with_cli(cfg, cli):
    """Merge validated config with a parsed CLI namespace.

    Returns a flat dict suitable for ``create_app(**kwargs)`` plus ``host``
    and ``port`` for ``uvicorn.run``. ``None`` CLI values mean "not given";
    an empty ``office_allowed_origin`` list likewise means unset.
    """
    merged = dict(DEFAULTS)
    merged.update(_flat_from_config(cfg))

    cli_get = getattr
    for cli_attr, flat_key in [
        ("host", "host"),
        ("port", "port"),
        ("webdav_dir", "webdav_dir"),
        ("static_dir", "static_dir"),
        ("jsutils_dir", "jsutils_dir"),
        ("mcp_command", "mcp_command"),
        ("stdio_mcp_cfg", "stdio_mcp_cfg"),
        ("data_dir", "data_dir"),
        ("max_record_mb", "max_record_mb"),
        ("soffice_path", "soffice_path"),
        ("office_max_mb", "max_office_mb"),
        ("office_timeout_s", "office_timeout_s"),
        ("office_concurrency", "office_concurrency"),
        ("skills_dir", "skills_dir"),
        ("kb_dir", "kb_dir"),
    ]:
        value = cli_get(cli, cli_attr, None)
        if value is not None:
            merged[flat_key] = value

    origins = cli_get(cli, "office_allowed_origin", None)
    if origins:
        merged["office_allowed_origins"] = list(origins)

    if cli_get(cli, "no_sync_secrets", False):
        merged["sync_secrets"] = False
    elif cli_get(cli, "sync_secrets", False):
        merged["sync_secrets"] = True
    return merged


def detect_soffice():
    """Return the auto-detected soffice binary, or None (lazy import)."""
    from office_convert import find_soffice

    return find_soffice(None)


def _yaml_str(value):
    """Quote a string as a YAML scalar, escaping backslashes/quotes."""
    return '"' + str(value).replace("\\", "\\\\").replace('"', '\\"') + '"'


def _yaml_str_list(values):
    return "[" + ", ".join(_yaml_str(v) for v in values) + "]"


CONFIG_TEMPLATE = """\
# Workbench server configuration — generated by `python3 server.py --setup`.
#
# Every key is optional; omitted keys fall back to built-in defaults.
# CLI flags override this file, e.g.:
#   python3 server.py --config workbench.yml --port 9000
# Run it with:  python3 server.py --config workbench.yml
#
# NOTE: relative paths are resolved against the directory containing THIS
# file, not the directory you launch server.py from. `~` and $VAR/${{VAR}}
# are expanded in every path.
#
# This file holds paths, ports and flags only — no secrets. MCP server
# environment values live in the separate stdio MCP config (see mcp-example.yml).

server:
  host: {host}          # Bind address (default 127.0.0.1). Use 0.0.0.0 for LAN access.
  port: {port}             # HTTP port (default 5050).

paths:
  static_dir: {static_dir}   # Frontend to serve. "unpacked" = dev build; "extracted" = single-file build.
  jsutils_dir: {jsutils_dir}   # JS tool utilities served at /jsutils.
  webdav_dir: {webdav_dir}   # Folder exposed over WebDAV at /webdav.
{kb_line}{skills_line}

state:
{data_block}  sync_secrets: {sync_secrets}     # Sync API keys/WebDAV passwords to server (default false; trusted only).
  max_record_mb: {max_record_mb}      # Max decompressed size of one stored record (default 64).

mcp:
{mcp_block}
office:                  # LibreOffice docx/xlsx/pptx -> PDF conversion.
  soffice_path: {soffice_path}       # Leave empty ("") to auto-detect ($WORKBENCH_SOFFICE, PATH, known locations).
  max_mb: {office_max_mb}
  timeout_s: {office_timeout_s}
  concurrency: {office_concurrency}
  allowed_origins: {allowed_origins}    # Extra Origins allowed to call the conversion API (default: same-origin only).
"""


def render_template(answers):
    """Render CONFIG_TEMPLATE from an answers dict.

    ``answers`` uses flat keys: host, port, static_dir, jsutils_dir,
    webdav_dir, kb_dir, skills_dir, data_dir, sync_secrets, max_record_mb,
    mcp_stdio_cfg, mcp_command (list or None), soffice_path,
    office_max_mb, office_timeout_s, office_concurrency,
    office_allowed_origins. Empty/None optional dirs are commented out,
    never emitted as ``null``. The result re-parses via load_config().
    """
    def optional_line(key, comment):
        value = answers.get(key)
        if value:
            return f"  {key}: {_yaml_str(value)}   # {comment}\n"
        return f"  # {key}: <path>   # {comment} Omit to disable.\n"

    if answers.get("data_dir"):
        data_block = f"  data_dir: {_yaml_str(answers['data_dir'])}   # SQLite persistence dir; omit = browser-only.\n"
    else:
        data_block = "  # data_dir: <path>   # SQLite persistence dir; omit = browser-only.\n"

    if answers.get("mcp_stdio_cfg"):
        mcp_block = (
            f"  stdio_cfg: {_yaml_str(answers['mcp_stdio_cfg'])}   "
            "# Multi-server YAML (see mcp-example.yml).\n"
            '  # command: ["npx", "-y", "@modelcontextprotocol/server-everything"]  '
            "# OR single command (mutually exclusive).\n"
        )
    elif answers.get("mcp_command"):
        mcp_block = (
            f"  command: {_yaml_str_list(answers['mcp_command'])}  "
            "# Single stdio MCP server command.\n"
            "  # stdio_cfg: <path>   # OR multi-server YAML (mutually exclusive).\n"
        )
    else:
        mcp_block = (
            "  # stdio_cfg: <path>   # Multi-server YAML (see mcp-example.yml).\n"
            '  # command: ["npx", "-y", "@modelcontextprotocol/server-everything"]  '
            "# OR single single command (mutually exclusive).\n"
        )

    values = {
        "host": _yaml_str(answers.get("host", DEFAULTS["host"])),
        "port": answers.get("port", DEFAULTS["port"]),
        "static_dir": _yaml_str(answers.get("static_dir", DEFAULTS["static_dir"])),
        "jsutils_dir": _yaml_str(answers.get("jsutils_dir", DEFAULTS["jsutils_dir"])),
        "webdav_dir": _yaml_str(answers.get("webdav_dir", DEFAULTS["webdav_dir"])),
        "kb_line": optional_line("kb_dir", "Markdown docs for the Welcome panel (/api/kb)."),
        "skills_line": optional_line("skills_dir", "Skills importable into workspaces (/api/skills)."),
        "data_block": data_block,
        "sync_secrets": "true" if answers.get("sync_secrets") else "false",
        "max_record_mb": answers.get("max_record_mb", DEFAULTS["max_record_mb"]),
        "mcp_block": mcp_block,
        "soffice_path": _yaml_str(answers.get("soffice_path") or ""),
        "office_max_mb": answers.get("office_max_mb", DEFAULTS["max_office_mb"]),
        "office_timeout_s": answers.get("office_timeout_s", DEFAULTS["office_timeout_s"]),
        "office_concurrency": answers.get("office_concurrency", DEFAULTS["office_concurrency"]),
        "allowed_origins": _yaml_str_list(answers.get("office_allowed_origins") or []),
    }
    return CONFIG_TEMPLATE.format(**values)


# ---------------------------------------------------------------------------
# --setup wizard
# ---------------------------------------------------------------------------

def _ask(prompt, default=None):
    suffix = f" [{default}]" if default is not None else ""
    try:
        answer = input(f"{prompt}{suffix}: ").strip()
    except EOFError:
        return default
    return answer or default


def _ask_bool(prompt, default=False):
    suffix = "Y/n" if default else "y/N"
    try:
        answer = input(f"{prompt} ({suffix}): ").strip().lower()
    except EOFError:
        return default
    if not answer:
        return default
    return answer in ("y", "yes", "true", "1")


def _ask_int(prompt, default):
    while True:
        answer = _ask(prompt, default)
        try:
            return int(answer)
        except (TypeError, ValueError):
            print(f"  Please enter an integer (trying again; Enter keeps {default}).")


def _default_answers():
    return {
        "host": DEFAULTS["host"],
        "port": DEFAULTS["port"],
        "static_dir": "unpacked" if os.path.isdir("unpacked") else DEFAULTS["static_dir"],
        "jsutils_dir": DEFAULTS["jsutils_dir"],
        "webdav_dir": "~/workbench-workspace",
        "kb_dir": "kb" if os.path.isdir("kb") else None,
        "skills_dir": "skills" if os.path.isdir("skills") else None,
        "data_dir": None,
        "sync_secrets": False,
        "max_record_mb": DEFAULTS["max_record_mb"],
        "mcp_stdio_cfg": None,
        "mcp_command": None,
        "soffice_path": None,
        "office_max_mb": DEFAULTS["max_office_mb"],
        "office_timeout_s": DEFAULTS["office_timeout_s"],
        "office_concurrency": DEFAULTS["office_concurrency"],
        "office_allowed_origins": [],
    }


def _ask_folder_overrides(answers):
    """One gate for the four bundled folders, then per-folder prompts.

    Answering "no" keeps the defaults (``static_dir``/``jsutils_dir``/
    ``kb_dir``/``skills_dir`` from ``_default_answers``) and skips the four
    individual prompts. Answering "yes" asks for each folder, with Enter
    keeping that folder's default and blank disabling ``kb``/``skills``.
    Returns True when the user chose to override.
    """
    if not _ask_bool(
        "Override the default folders (unpacked, jsutils, kb, skills)?",
        default=False,
    ):
        return False
    print("  Defaults are shown in brackets; Enter keeps a folder's default.")
    answers["static_dir"] = _ask("Frontend directory", answers["static_dir"])
    answers["jsutils_dir"] = _ask("JS utils directory", answers["jsutils_dir"])
    answers["kb_dir"] = _ask("Knowledge-base directory (blank to disable)", answers["kb_dir"] or "")
    answers["skills_dir"] = _ask("Skills directory (blank to disable)", answers["skills_dir"] or "")
    answers["kb_dir"] = answers["kb_dir"] or None
    answers["skills_dir"] = answers["skills_dir"] or None
    return True


def _run_interactive(answers):
    print("Workbench setup — press Enter to keep each default.")
    answers["host"] = _ask("Bind address", answers["host"])
    answers["port"] = _ask_int("HTTP port", answers["port"])
    answers["webdav_dir"] = _ask("WebDAV workspace directory", answers["webdav_dir"])
    if not os.path.isdir(os.path.expanduser(answers["webdav_dir"])):
        if _ask_bool(f"Create {answers['webdav_dir']}?", default=True):
            os.makedirs(os.path.expanduser(answers["webdav_dir"]), exist_ok=True)
    _ask_folder_overrides(answers)

    if _ask_bool("Enable server-side state persistence (SQLite data dir)?", default=False):
        answers["data_dir"] = _ask("State directory", "~/.workbench-state")
        if _ask_bool(
            "Also sync API keys / WebDAV passwords to the server? "
            "(only on a trusted machine)",
            default=False,
        ):
            answers["sync_secrets"] = True

    choice = (_ask("MCP servers: [1] none  [2] single command  [3] stdio YAML file", "1") or "1")
    if choice == "2":
        raw = _ask("Single MCP command", "")
        answers["mcp_command"] = shlex.split(raw) if raw else None
    elif choice == "3":
        path = _ask("Path to stdio MCP YAML file", "")
        if path:
            try:
                with open(os.path.expanduser(path)) as f:
                    parsed = yaml.safe_load(f)
            except Exception as exc:  # noqa: BLE001 - report and skip
                print(f"  Could not parse {path}: {exc} — MCP config not set.")
            else:
                if isinstance(parsed, dict) and "dynamic_servers" in parsed:
                    answers["mcp_stdio_cfg"] = path
                else:
                    print(f"  {path} has no top-level 'dynamic_servers' — MCP config not set.")

    found = detect_soffice()
    if found:
        print(f"LibreOffice auto-detected at {found}; leaving soffice_path empty.")
    else:
        print("LibreOffice not auto-detected.")
        path = _ask("Path to soffice executable (blank to leave auto-detect)", "")
        if path:
            from office_convert import soffice_version

            version = soffice_version(os.path.expanduser(path))
            if version:
                print(f"  Found LibreOffice: {version}")
            else:
                print(f"  Warning: {path} did not report a version; saving it anyway.")
            answers["soffice_path"] = path
    return answers


def run_setup(args):
    """Run the first-time wizard and write the config file.

    ``args`` is the parsed argparse namespace (``setup_output``,
    ``setup_force``, ``yes``). Returns the path written. Exits with code 2
    if the target exists and ``--setup-force`` was not given; aborts
    without writing on Ctrl-C.
    """
    output = getattr(args, "setup_output", None) or "workbench.yml"
    if os.path.exists(output) and not getattr(args, "setup_force", False):
        print(
            f"error: {output} already exists (use --setup-force to overwrite)",
            file=sys.stderr,
        )
        raise SystemExit(2)
    try:
        answers = _default_answers()
        if not getattr(args, "yes", False):
            answers = _run_interactive(answers)
    except KeyboardInterrupt:
        print("\nSetup aborted; nothing was written.")
        raise SystemExit(130) from None
    text = render_template(answers)
    parent = os.path.dirname(os.path.abspath(output))
    os.makedirs(parent, exist_ok=True)
    with open(output, "w") as f:
        f.write(text)
    print(f"Wrote {output}")
    print(f"Start the server with:  python3 server.py --config {output}")
    return output
