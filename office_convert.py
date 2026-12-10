"""Server-side Office -> PDF conversion using LibreOffice (soffice --headless).

Stdlib only. Used by the /api/convert/office routes in server.py.

Security notes (see docs/OFFICE_SERVER_CONVERSION.md):
- The uploaded filename is never used as a path. The input is written as
  in/input.<ext> inside a fresh temp directory, which is removed afterwards.
- Each run gets its own LibreOffice user profile, so runs never share a lock.
- Only whitelisted extensions are accepted. Macros are not run: the command
  does not enable them, and LibreOffice's default macro security level applies.
- Conversion runs in its own process group (own process tree on Windows) so a
  timeout kills LibreOffice and anything it spawned.
"""
import logging
import os
import shutil
import signal
import subprocess
import tempfile
from pathlib import Path

logger = logging.getLogger(__name__)

ALLOWED_EXTS = frozenset({".docx", ".doc", ".xlsx", ".xls", ".pptx", ".ppt", ".odt", ".ods", ".odp"})
MAX_NAME_LEN = 255
DEFAULT_MAX_BYTES = 400 * 1024 * 1024
DEFAULT_TIMEOUT_S = 180
ENV_VAR = "WORKBENCH_SOFFICE"
TAIL_BYTES = 2048

_KNOWN_PATHS = (
    # Windows
    r"C:\Program Files\LibreOffice\program\soffice.exe",
    r"C:\Program Files (x86)\LibreOffice\program\soffice.exe",
    # macOS
    "/Applications/LibreOffice.app/Contents/MacOS/soffice",
    # Linux
    "/usr/bin/soffice",
    "/usr/bin/libreoffice",
    "/opt/libreoffice/program/soffice",
    "/snap/bin/libreoffice",
)

_CREATE_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
_CREATE_NEW_PROCESS_GROUP = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0x00000200)


class OfficeConvertError(Exception):
    """Base error. `status` is the HTTP status and `code` a short machine-readable tag."""
    status = 500
    code = "failed"


class TooLarge(OfficeConvertError):
    status = 413
    code = "too_large"


class ConversionTimeout(OfficeConvertError):
    status = 504
    code = "timeout"


class ConversionFailed(OfficeConvertError):
    status = 500
    code = "failed"


class EngineUnavailable(OfficeConvertError):
    status = 503
    code = "unavailable"


class ServerBusy(OfficeConvertError):
    status = 503
    code = "busy"


def _is_executable(path):
    if not path or not os.path.isfile(path):
        return False
    return os.name == "nt" or os.access(path, os.X_OK)


def find_soffice(explicit=None):
    """Return the path to soffice, or None.

    Order: explicit argument (e.g. --soffice-path), then $WORKBENCH_SOFFICE,
    then PATH (soffice, libreoffice), then known install locations.
    An explicit path that does not exist is an error, so it returns None
    rather than falling back to a different install.
    """
    for source, value in (("--soffice-path", explicit), (ENV_VAR, os.environ.get(ENV_VAR))):
        if value:
            candidate = os.path.abspath(os.path.expanduser(value))
            if _is_executable(candidate):
                return candidate
            logger.error("%s=%r is not an executable file", source, value)
            return None
    for name in ("soffice", "libreoffice"):
        found = shutil.which(name)
        if found:
            return found
    for candidate in _KNOWN_PATHS:
        if _is_executable(candidate):
            return candidate
    return None


def _child_env():
    env = dict(os.environ)
    env["SAL_USE_VCLPLUGIN"] = "svp"  # headless: no X11/GUI plugin needed on Linux
    return env


def soffice_version(path, timeout=15):
    """Return the first line of `soffice --version`, or None."""
    try:
        result = subprocess.run(
            [path, "--version"],
            capture_output=True,
            timeout=timeout,
            env=_child_env(),
            **({"creationflags": _CREATE_NO_WINDOW} if os.name == "nt" else {}),
        )
    except (OSError, subprocess.SubprocessError) as e:
        logger.warning("could not get LibreOffice version from %s: %s", path, e)
        return None
    text = (result.stdout or b"").decode("utf-8", "replace").strip()
    if not text:
        text = (result.stderr or b"").decode("utf-8", "replace").strip()
    return text.splitlines()[0].strip() if text else None


def safe_source_name(filename):
    """Validate an uploaded filename and return it. Raises ValueError on bad input.

    Directory separators are rejected rather than stripped, so `../x.docx` and
    `a/b.docx` are errors. Only the extension is used after this check.
    """
    if not isinstance(filename, str) or not filename:
        raise ValueError("filename is required")
    if len(filename) > MAX_NAME_LEN:
        raise ValueError("filename is too long")
    if any(ord(c) < 32 or ord(c) == 127 for c in filename):
        raise ValueError("filename contains control characters")
    if "/" in filename or "\\" in filename or filename in (".", ".."):
        raise ValueError("filename must not contain directories")
    ext = os.path.splitext(filename)[1].lower()
    if ext not in ALLOWED_EXTS:
        raise ValueError(f"unsupported file type: {ext or 'none'}")
    if not os.path.splitext(filename)[0].strip():
        raise ValueError("filename has no name")
    return filename


def build_command(soffice, src_path, out_dir, profile_dir):
    """Build the soffice argv. The profile URI is built with as_uri() so it is valid on Windows too."""
    return [
        soffice,
        "-env:UserInstallation=" + Path(profile_dir).as_uri(),
        "--headless",
        "--norestore",
        "--nolockcheck",
        "--nologo",
        "--nofirststartwizard",
        "--convert-to", "pdf",
        "--outdir", out_dir,
        src_path,
    ]


def _kill_tree(proc):
    try:
        if os.name == "nt":
            subprocess.run(["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                           capture_output=True, timeout=30)
        else:
            os.killpg(proc.pid, signal.SIGKILL)  # the process was started with start_new_session
    except (OSError, subprocess.SubprocessError):
        try:
            proc.kill()
        except OSError:
            pass


def _run(cmd, cwd, timeout_s):
    kwargs = {}
    if os.name == "nt":
        kwargs["creationflags"] = _CREATE_NO_WINDOW | _CREATE_NEW_PROCESS_GROUP
    else:
        kwargs["start_new_session"] = True
    proc = subprocess.Popen(
        cmd,
        cwd=cwd,
        env=_child_env(),
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        **kwargs,
    )
    try:
        out, err = proc.communicate(timeout=timeout_s)
        return proc.returncode, out, err
    except subprocess.TimeoutExpired:
        _kill_tree(proc)
        try:
            proc.communicate(timeout=10)
        except (subprocess.TimeoutExpired, OSError, ValueError):
            pass
        raise ConversionTimeout(f"LibreOffice did not finish within {timeout_s} s")


def _tail(data):
    return (data or b"")[-TAIL_BYTES:].decode("utf-8", "replace").strip()


def convert_bytes(soffice, data, filename, *, timeout_s=DEFAULT_TIMEOUT_S, max_bytes=DEFAULT_MAX_BYTES):
    """Convert an Office document (bytes) to PDF (bytes) with LibreOffice.

    Raises ValueError for a bad filename, TooLarge, ConversionTimeout,
    or ConversionFailed. The temp directory is removed in every case.
    """
    name = safe_source_name(filename)
    if len(data) > max_bytes:
        raise TooLarge(f"file is {len(data) / (1024 * 1024):.1f} MB; the limit is {max_bytes / (1024 * 1024):.0f} MB")
    ext = os.path.splitext(name)[1].lower()

    work = tempfile.mkdtemp(prefix="wb-office-")
    try:
        in_dir = os.path.join(work, "in")
        out_dir = os.path.join(work, "out")
        profile_dir = os.path.join(work, "profile")
        for d in (in_dir, out_dir, profile_dir):
            os.mkdir(d)
        src = os.path.join(in_dir, "input" + ext)
        with open(src, "wb") as f:
            f.write(data)

        cmd = build_command(soffice, src, out_dir, profile_dir)
        returncode, out, err = _run(cmd, work, timeout_s)

        pdf_path = os.path.join(out_dir, "input.pdf")
        if not os.path.isfile(pdf_path):
            detail = _tail(err) or _tail(out) or "no output"
            raise ConversionFailed(f"LibreOffice exited with status {returncode} and wrote no PDF: {detail}")
        with open(pdf_path, "rb") as f:
            pdf = f.read()
        if not pdf.startswith(b"%PDF-"):
            raise ConversionFailed("LibreOffice output is not a PDF")
        return pdf
    finally:
        shutil.rmtree(work, ignore_errors=True)
