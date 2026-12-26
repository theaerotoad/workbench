import os
import re
import sys
import logging
import argparse
import uvicorn
import yaml
import hashlib
import time
import json
import asyncio
import mimetypes
from contextlib import asynccontextmanager
from starlette.applications import Starlette
from starlette.routing import Route, Mount
from starlette.staticfiles import StaticFiles
from starlette.middleware.cors import CORSMiddleware
from starlette.middleware.wsgi import WSGIMiddleware
from starlette.requests import Request
from starlette.responses import StreamingResponse, JSONResponse, Response
from starlette.concurrency import run_in_threadpool
import urllib.request
import urllib.error

# WebDAV imports
from wsgidav.wsgidav_app import WsgiDAVApp

# Local Proxy
from mcp_proxy import StdioToSSEProxy
from server_config import ConfigError, expand_paths, load_config, merge_with_cli, run_setup
from state_store import StateStore
from lease_manager import LeaseManager
from state_api import make_state_routes
from office_convert import (
    OfficeConvertError,
    convert_bytes,
    find_soffice,
    safe_source_name,
    soffice_version,
)
from build_stamp import get_build_stamp

logging.basicConfig(level=logging.INFO, format="%(asctime)s - %(name)s - %(levelname)s - %(message)s")
logger = logging.getLogger("unified_server")

# Browsers require exact MIME types for WebAssembly streaming compile and ES modules.
mimetypes.add_type("application/wasm", ".wasm")
mimetypes.add_type("text/javascript", ".mjs")


def create_webdav_app(root_path: str):
    """
    Creates a WSGI WebDAV app mapped to the given directory.
    Uses anonymous access and matches the CORS configuration provided.
    """
    config = {
        "provider_mapping": {"/": root_path},
        # simple_dc with "*" : True grants anonymous access to all mapped paths
        "simple_dc": {"user_mapping": {"*": True}},
        "dir_browser": {"enable": True},
        "cors": {
            "enable": True,
            "allow_origin": "*",
            "allow_methods": "OPTIONS, GET, HEAD, POST, PUT, DELETE, TRACE, COPY, MOVE, MKCOL, PROPFIND, PROPPATCH, LOCK, UNLOCK",
            "allow_headers": "Overwrite, Destination, Content-Type, Depth, User-Agent, Authorization"
        }
    }
    return WsgiDAVApp(config)

def create_app(
    webdav_dir=".",
    static_dir="extracted",
    jsutils_dir="jsutils",
    stdio_mcp_cfg=None,
    mcp_command=None,
    data_dir=None,
    sync_secrets=False,
    max_record_mb=64,
    skills_dir=None,
    kb_dir=None,
    soffice_path=None,
    max_office_mb=400,
    office_timeout_s=180,
    office_concurrency=1,
    office_allowed_origins=None,
):
    routes = []

    # 0. LLM Proxy Endpoint
    async def llm_proxy(request: Request):
        target_url = request.headers.get("x-proxy-target")
        if not target_url:
            return JSONResponse({"error": "Missing x-proxy-target header"}, status_code=400)
            
        method = request.method
        body = await request.body()
        
        headers = {}
        for k, v in request.headers.items():
            # Exclude accept-encoding so urllib doesn't receive compressed (gzip/br) bytes
            # that it does not automatically decompress for the caller.
            if k.lower() not in ("host", "x-proxy-target", "content-length", "connection", "accept-encoding"):
                headers[k] = v
                
        req = urllib.request.Request(target_url, data=body if body else None, headers=headers, method=method)
        
        def _make_request():
            try:
                # 600-second timeout to accommodate long generation runs on local diffusion/LLM backends
                resp = urllib.request.urlopen(req, timeout=600)
                content_type = resp.headers.get("content-type", "")
                is_sse = "text/event-stream" in content_type
                resp_headers = {}
                for k in ("content-type", "cache-control"):
                    if k in resp.headers:
                        resp_headers[k] = resp.headers[k]

                if is_sse:
                    return resp, resp.getcode(), resp_headers, True

                # For non-SSE responses (like /sdapi/v1/txt2img or /models), read the entire response body
                # in the threadpool so network buffers aren't truncated by Starlette's chunk iterator.
                content = resp.read()
                return content, resp.getcode(), resp_headers, False
            except urllib.error.HTTPError as e:
                try:
                    err_content = e.read()
                except Exception:
                    err_content = b""
                err_headers = {"content-type": e.headers.get("content-type", "application/json")}
                return err_content, e.getcode(), err_headers, False
            except Exception as e:
                return e, 500, {}, False

        result, status_code, resp_headers, is_sse = await run_in_threadpool(_make_request)
        
        if isinstance(result, Exception) and not isinstance(result, urllib.error.HTTPError):
            return JSONResponse({"error": {"message": f"Upstream unreachable: {result}"}}, status_code=502, headers={"x-proxy-error": "unreachable"})
            
        if is_sse:
            def generate():
                try:
                    while True:
                        chunk = result.read(8192)
                        if not chunk:
                            break
                        yield chunk
                except Exception as stream_err:
                    logger.warning(f"SSE stream interrupted: {stream_err}")
                finally:
                    result.close()
                    
            return StreamingResponse(generate(), status_code=status_code, media_type="text/event-stream", headers=resp_headers)

        from starlette.responses import Response
        return Response(content=result, status_code=status_code, headers=resp_headers)

    routes.append(Route("/proxy", llm_proxy, methods=["GET", "POST", "PUT", "DELETE", "PATCH"]))

    # 1. MCP Stdio-to-SSE Proxy
    # Advertised to the browser via GET /api/server/info (names/paths + env key names only).
    mcp_servers = []
    mcp_proxies = []
    if stdio_mcp_cfg and os.path.exists(stdio_mcp_cfg):
        logger.info(f"Loading dynamic MCP servers from {stdio_mcp_cfg}")
        try:
            with open(stdio_mcp_cfg, "r") as f:
                config = yaml.safe_load(f)
                
            dynamic_servers = config.get("dynamic_servers", {})
            for name, server_cfg in dynamic_servers.items():
                command_str = server_cfg.get("command")
                command_args = server_cfg.get("args", [])
                mount_path = server_cfg.get("mount_path", name).strip("/")
                env_vars = server_cfg.get("env", {})
                
                if not command_str:
                    logger.warning(f"Server '{name}' is missing a 'command'. Skipping.")
                    continue
                    
                full_command = [command_str] + command_args
                logger.info(f"Configuring MCP Stdio proxy for '{name}' at /{mount_path}/sse")
                proxy = StdioToSSEProxy(full_command, env=env_vars)
                mcp_proxies.append(proxy)
                routes.extend([
                    Route(f"/{mount_path}/sse", proxy.handle_sse, methods=["GET"]),
                    Route(f"/{mount_path}/messages", proxy.handle_messages, methods=["POST"]),
                    Route(f"/{mount_path}/restart", proxy.handle_restart, methods=["POST"])
                ])
                mcp_servers.append({
                    "name": name,
                    "mount_path": mount_path,
                    "sse_path": f"/{mount_path}/sse",
                    "messages_path": f"/{mount_path}/messages",
                    "env_keys": sorted(str(k) for k in (env_vars or {})),
                    "env_types": {str(k): ("bool" if isinstance(v, bool) else "str")
                                  for k, v in (env_vars or {}).items()},
                    # Env *values* are intentionally never sent to the client.
                    "env_defaults_redacted": True,
                })
        except Exception as e:
            logger.error(f"Failed to load stdio MCP config: {e}")
    elif mcp_command:
        logger.info(f"Configuring single MCP Stdio proxy for command: {' '.join(mcp_command)}")
        proxy = StdioToSSEProxy(mcp_command)
        mcp_proxies.append(proxy)
        routes.extend([
            Route("/mcp/sse", proxy.handle_sse, methods=["GET"]),
            Route("/mcp/messages", proxy.handle_messages, methods=["POST"]),
            Route("/mcp/restart", proxy.handle_restart, methods=["POST"])
        ])
        mcp_servers.append({
            "name": "mcp",
            "mount_path": "mcp",
            "sse_path": "/mcp/sse",
            "messages_path": "/mcp/messages",
            "env_keys": [],
            "env_types": {},
        })
    else:
        logger.info("No --stdio-mcp-cfg or --mcp-command provided; skipping MCP proxy endpoints.")

    # 2. WebDAV File Serving
    webdav_path = os.path.abspath(webdav_dir)
    # Reused by /api/server/info so the advertised mount can never drift from this check.
    webdav_exists = os.path.exists(webdav_path)
    if webdav_exists:
        logger.info(f"Configuring WebDAV for directory: {webdav_path} at /webdav")
        webdav_wsgi = create_webdav_app(webdav_path)
        # Wrap the synchronous WSGI app in Starlette's WSGIMiddleware (runs it in a threadpool)
        routes.append(Mount("/webdav", app=WSGIMiddleware(webdav_wsgi)))
    else:
        logger.error(f"WebDAV directory '{webdav_path}' does not exist! Skipping.")

    # 2.1 WebDAV Fast Tree Scan Endpoint
    async def webdav_tree(request: Request):
        try:
            base_dir = os.path.abspath(webdav_dir)
            if not os.path.exists(base_dir) or not os.path.isdir(base_dir):
                return JSONResponse({"error": f"WebDAV directory does not exist: {base_dir}"}, status_code=500)

            raw_path = request.query_params.get("path", "").replace("\\", "/").strip("/")
            parts = [p for p in raw_path.split("/") if p and p != "."]
            if any(p == ".." for p in parts):
                return JSONResponse({"error": "Forbidden: Path traversal not allowed"}, status_code=403)

            clean_subpath = os.path.sep.join(parts) if parts else ""
            target_dir = os.path.abspath(os.path.join(base_dir, clean_subpath)) if clean_subpath else base_dir

            # Path Traversal & Boundary Guard
            if os.path.commonpath([base_dir, target_dir]) != base_dir:
                return JSONResponse({"error": "Forbidden: Path outside WebDAV root"}, status_code=403)

            if not os.path.exists(target_dir):
                return JSONResponse({"error": f"Path not found: {raw_path}"}, status_code=404)

            if not os.path.isdir(target_dir):
                return JSONResponse({"error": f"Target is not a directory: {raw_path}"}, status_code=400)

            IGNORED_DIR_NAMES = {
                ".git", "node_modules", "venv", ".venv", "__pycache__",
                ".pytest_cache", ".mypy_cache", ".ruff_cache", ".tox",
                "target", "build", "dist"
            }

            def _scan():
                entries = []
                def _walk(curr_dir, rel_prefix):
                    try:
                        with os.scandir(curr_dir) as it:
                            dir_entries = []
                            file_entries = []
                            for entry in it:
                                try:
                                    if entry.is_dir(follow_symlinks=False):
                                        if entry.name in IGNORED_DIR_NAMES:
                                            continue
                                        dir_entries.append(entry)
                                    elif entry.is_file(follow_symlinks=False):
                                        file_entries.append(entry)
                                except (OSError, PermissionError):
                                    continue

                            dir_entries.sort(key=lambda e: e.name)
                            file_entries.sort(key=lambda e: e.name)

                            for entry in dir_entries:
                                rel_path = f"{rel_prefix}/{entry.name}" if rel_prefix else entry.name
                                entries.append({
                                    "path": rel_path,
                                    "kind": "directory"
                                })
                                _walk(entry.path, rel_path)

                            for entry in file_entries:
                                rel_path = f"{rel_prefix}/{entry.name}" if rel_prefix else entry.name
                                try:
                                    stat = entry.stat(follow_symlinks=False)
                                    item = {
                                        "path": rel_path,
                                        "kind": "file",
                                        "size": stat.st_size,
                                        "mtime": round(stat.st_mtime, 3)
                                    }
                                    norm_rel = rel_path.replace("\\", "/")
                                    is_agent_text = (norm_rel.startswith(".agent/") or norm_rel == ".agent") and (
                                        entry.name.endswith(".json") or entry.name.endswith(".md") or entry.name.endswith(".js")
                                    )
                                    if (entry.name == ".gitignore" or is_agent_text) and stat.st_size < 262144:
                                        try:
                                            with open(entry.path, "r", encoding="utf-8", errors="replace") as gf:
                                                item["content"] = gf.read()
                                        except Exception:
                                            pass
                                    entries.append(item)
                                except (OSError, PermissionError):
                                    continue
                    except (OSError, PermissionError):
                        pass

                _walk(target_dir, "")
                root_mtime = 0
                try:
                    root_mtime = round(os.path.getmtime(target_dir), 3)
                except Exception:
                    pass
                return {
                    "root": raw_path,
                    "mtime": root_mtime,
                    "entries": entries
                }

            result = await run_in_threadpool(_scan)
            return JSONResponse(result)
        except Exception as e:
            logger.error(f"Failed to scan webdav tree: {e}")
            return JSONResponse({"error": str(e)}, status_code=500)

    routes.append(Route("/api/webdav/tree", webdav_tree, methods=["GET"]))

    # 2.1.1 WebDAV Fast .git Tree Scan Endpoint
    async def webdav_git_tree(request: Request):
        try:
            base_dir = os.path.abspath(webdav_dir)
            if not os.path.exists(base_dir) or not os.path.isdir(base_dir):
                return JSONResponse({"error": f"WebDAV directory does not exist: {base_dir}"}, status_code=500)

            raw_path = request.query_params.get("path", "").replace("\\", "/").strip("/")
            parts = [p for p in raw_path.split("/") if p and p != "."]
            if any(p == ".." for p in parts):
                return JSONResponse({"error": "Forbidden: Path traversal not allowed"}, status_code=403)

            clean_subpath = os.path.sep.join(parts) if parts else ""
            target_dir = os.path.abspath(os.path.join(base_dir, clean_subpath)) if clean_subpath else base_dir

            # Path Traversal & Boundary Guard
            if os.path.commonpath([base_dir, target_dir]) != base_dir:
                return JSONResponse({"error": "Forbidden: Path outside WebDAV root"}, status_code=403)

            if not os.path.exists(target_dir):
                return JSONResponse({"error": f"Path not found: {raw_path}"}, status_code=404)

            if not os.path.isdir(target_dir):
                return JSONResponse({"error": f"Target is not a directory: {raw_path}"}, status_code=400)

            def _scan_git():
                git_dir = os.path.join(target_dir, ".git")
                if not os.path.lexists(git_dir):
                    return {
                        "root": raw_path,
                        "exists": False,
                        "isDir": False,
                        "entries": []
                    }

                # Refuse symlinks and regular .git pointer files (worktrees/submodules)
                if os.path.islink(git_dir) or not os.path.isdir(git_dir):
                    return {
                        "root": raw_path,
                        "exists": True,
                        "isDir": False,
                        "entries": []
                    }

                entries = []

                def _walk(curr_dir, rel_prefix):
                    try:
                        with os.scandir(curr_dir) as it:
                            dir_entries = []
                            file_entries = []
                            for entry in it:
                                try:
                                    # Completely exclude top-level .git/hooks to prevent hook exposure/injection
                                    if not rel_prefix and entry.name == "hooks":
                                        continue
                                    if entry.is_symlink():
                                        continue
                                    if entry.is_dir(follow_symlinks=False):
                                        dir_entries.append(entry)
                                    elif entry.is_file(follow_symlinks=False):
                                        file_entries.append(entry)
                                except (OSError, PermissionError):
                                    continue

                            dir_entries.sort(key=lambda e: e.name)
                            file_entries.sort(key=lambda e: e.name)

                            for entry in dir_entries:
                                rel_path = f"{rel_prefix}/{entry.name}" if rel_prefix else entry.name
                                entries.append({
                                    "path": rel_path,
                                    "kind": "directory"
                                })
                                _walk(entry.path, rel_path)

                            for entry in file_entries:
                                rel_path = f"{rel_prefix}/{entry.name}" if rel_prefix else entry.name
                                try:
                                    stat = entry.stat(follow_symlinks=False)
                                    entries.append({
                                        "path": rel_path,
                                        "kind": "file",
                                        "size": stat.st_size,
                                        "mtime": round(stat.st_mtime, 3)
                                    })
                                except (OSError, PermissionError):
                                    continue
                    except (OSError, PermissionError):
                        pass

                _walk(git_dir, "")
                git_mtime = 0
                try:
                    git_mtime = round(os.path.getmtime(git_dir), 3)
                except Exception:
                    pass
                return {
                    "root": raw_path,
                    "exists": True,
                    "isDir": True,
                    "mtime": git_mtime,
                    "entries": entries
                }

            result = await run_in_threadpool(_scan_git)
            return JSONResponse(result)
        except Exception as e:
            logger.error(f"Failed to scan webdav git tree: {e}")
            return JSONResponse({"error": str(e)}, status_code=500)

    routes.append(Route("/api/webdav/git-tree", webdav_git_tree, methods=["GET"]))

    # 2.2 WebDAV SSE Real-Time Change Notification Endpoint
    async def webdav_events(request: Request):
        try:
            base_dir = os.path.abspath(webdav_dir)
            if not os.path.exists(base_dir) or not os.path.isdir(base_dir):
                return JSONResponse({"error": "WebDAV base directory does not exist"}, status_code=500)

            raw_path = request.query_params.get("path", "").replace("\\", "/").strip("/")
            parts = [p for p in raw_path.split("/") if p and p != "."]
            if any(p == ".." for p in parts):
                return JSONResponse({"error": "Forbidden: Path traversal not allowed"}, status_code=403)

            clean_subpath = os.path.sep.join(parts) if parts else ""
            target_dir = os.path.abspath(os.path.join(base_dir, clean_subpath)) if clean_subpath else base_dir

            if os.path.commonpath([base_dir, target_dir]) != base_dir or not os.path.exists(target_dir):
                return JSONResponse({"error": "Forbidden or invalid path"}, status_code=403)

            async def event_generator():
                # Configure automatic browser reconnection interval (3 seconds)
                yield "retry: 3000\n: connected\n\n"

                try:
                    import watchfiles
                    has_watchfiles = True
                except ImportError:
                    has_watchfiles = False

                last_ping = time.time()

                if has_watchfiles:
                    try:
                        async for changes in watchfiles.awatch(target_dir, stop_event=None, debounce=150, step=50, rust_timeout=100):
                            if await request.is_disconnected():
                                break
                            now = time.time()
                            if now - last_ping >= 25.0:
                                last_ping = now
                                yield ": ping\n\n"
                            valid = []
                            ignored_event_dirs = {
                                ".git", "node_modules", "venv", ".venv", "__pycache__",
                                ".pytest_cache", ".mypy_cache", ".ruff_cache", ".tox",
                                "target", "build", "dist"
                            }
                            for c_type, c_path in changes:
                                rel = os.path.relpath(c_path, target_dir).replace("\\", "/")
                                if any(p in ignored_event_dirs for p in rel.split("/")):
                                    continue
                                valid.append({"path": rel, "type": c_type.name})
                            if valid:
                                payload = json.dumps({"changes": valid, "ts": round(time.time(), 3)})
                                yield f"event: change\ndata: {payload}\n\n"
                    except asyncio.CancelledError:
                        return
                    except Exception as e:
                        logger.debug(f"watchfiles disconnected or closed: {e}")
                        return
                else:
                    IGNORED = {
                        ".git", "node_modules", "venv", ".venv", "__pycache__",
                        ".pytest_cache", ".mypy_cache", ".ruff_cache", ".tox",
                        "target", "build", "dist"
                    }

                    def _get_signature():
                        sig = []
                        try:
                            for root, dirs, files in os.walk(target_dir):
                                dirs[:] = [d for d in dirs if d not in IGNORED]
                                for f in files:
                                    try:
                                        fp = os.path.join(root, f)
                                        stat = os.stat(fp)
                                        sig.append((f, stat.st_mtime, stat.st_size))
                                    except (OSError, PermissionError):
                                        continue
                        except (OSError, PermissionError):
                            pass
                        return hash(tuple(sig))

                    last_sig = await run_in_threadpool(_get_signature)

                    try:
                        while not await request.is_disconnected():
                            await asyncio.sleep(2.0)
                            if await request.is_disconnected():
                                break
                            now = time.time()
                            if now - last_ping >= 25.0:
                                last_ping = now
                                yield ": ping\n\n"
                            curr_sig = await run_in_threadpool(_get_signature)
                            if curr_sig != last_sig:
                                last_sig = curr_sig
                                payload = json.dumps({"changes": [{"path": "", "type": "modified"}], "ts": round(time.time(), 3)})
                                yield f"event: change\ndata: {payload}\n\n"
                    except asyncio.CancelledError:
                        return

            return StreamingResponse(
                event_generator(),
                media_type="text/event-stream",
                headers={
                    "Cache-Control": "no-cache",
                    "Connection": "keep-alive",
                    "X-Accel-Buffering": "no"
                }
            )
        except Exception as e:
            return JSONResponse({"error": str(e)}, status_code=500)

    routes.append(Route("/api/webdav/events", webdav_events, methods=["GET"]))

    # 2.5 JS Utils & Filetype Viewers File Serving & API
    jsutils_path = os.path.abspath(jsutils_dir)
    viewers_path = os.path.join(jsutils_path, "viewers")
    os.makedirs(jsutils_path, exist_ok=True)
    os.makedirs(viewers_path, exist_ok=True)
    logger.info(f"Configuring JS Utils serving for directory: {jsutils_path} at /jsutils, /api/jsutils, and /api/viewers")

    def _list_js_dir(target_dir: str, url_prefix: str):
        if not os.path.exists(target_dir):
            return []
        items = []
        for entry in sorted(os.listdir(target_dir)):
            if entry.endswith(".js") and os.path.isfile(os.path.join(target_dir, entry)):
                fp = os.path.join(target_dir, entry)
                try:
                    with open(fp, "rb") as f:
                        content = f.read()
                    header = f"blob {len(content)}\0".encode("utf-8")
                    sha = hashlib.sha1(header + content).hexdigest()
                    items.append({
                        "name": entry,
                        "type": "file",
                        "size": len(content),
                        "sha": sha,
                        "download_url": f"{url_prefix}/{entry}"
                    })
                except Exception as fe:
                    logger.warning(f"Could not read {entry}: {fe}")
        return items

    async def list_jsutils(request: Request):
        try:
            return JSONResponse(_list_js_dir(jsutils_path, "/jsutils"))
        except Exception as e:
            logger.error(f"Failed to list jsutils: {e}")
            return JSONResponse({"error": str(e)}, status_code=500)

    async def list_viewers(request: Request):
        try:
            return JSONResponse(_list_js_dir(viewers_path, "/jsutils/viewers"))
        except Exception as e:
            logger.error(f"Failed to list viewers: {e}")
            return JSONResponse({"error": str(e)}, status_code=500)

    routes.append(Route("/api/jsutils", list_jsutils, methods=["GET"]))
    routes.append(Route("/api/tools", list_jsutils, methods=["GET"]))
    routes.append(Route("/api/viewers", list_viewers, methods=["GET"]))

    # 2.4 Server capability probe — lets the static SPA discover what this host serves
    # (dev/unpacked vs. single-file build, WebDAV mount, advertised stdio MCP servers).
    # Exposes only relative mount paths and env *key* names: never env values, never
    # absolute filesystem paths. Absent on a static build, so the client feature-detects.
    # Git build stamp (short rev + commit date) for the Settings → About
    # tab, computed once at startup so every probe agrees and no
    # subprocess runs per request. Never raises (see build_stamp).
    build_stamp = get_build_stamp()

    async def server_info(request: Request):
        try:
            static_mode = "unpacked" if os.path.isdir(os.path.abspath(static_dir)) else "single-file"
        except Exception:
            static_mode = "single-file"
        return JSONResponse({
            "apiVersion": 1,
            "served": True,
            "static_mode": static_mode,
            "build": {
                "rev": build_stamp["rev"],
                "date": build_stamp["date"],
            },
            "webdav": {
                "enabled": bool(webdav_exists),
                "mount_path": "/webdav" if webdav_exists else None,
            },
            "kb": {
                "enabled": bool(kb_dir) and os.path.isdir(os.path.abspath(kb_dir)),
            },
            "mcp_servers": mcp_servers,
        })

    routes.append(Route("/api/server/info", server_info, methods=["GET"]))

    routes.append(Mount("/jsutils", app=StaticFiles(directory=jsutils_path), name="jsutils"))

    # 2.5.0 Office -> PDF conversion via server-side LibreOffice (see office_convert.py).
    # Only the POST route accepts a body; both routes are guarded by _office_origin_ok.
    soffice_bin = find_soffice(soffice_path)
    office_max_bytes = int(max_office_mb * 1024 * 1024)
    office_version_cache = {}
    office_sem = {"sem": None}  # created lazily inside the running event loop
    allowed_office_origins = set(office_allowed_origins or ())
    if soffice_bin:
        logger.info(f"Office conversion: LibreOffice found at {soffice_bin}")
    else:
        logger.warning("Office conversion: LibreOffice not found. Install it or pass --soffice-path (or set WORKBENCH_SOFFICE).")

    def _office_origin_ok(request: Request) -> bool:
        # CORSMiddleware allows every origin, so this check is the real protection.
        if request.headers.get("sec-fetch-site", "").lower() == "cross-site":
            return False
        origin = request.headers.get("origin")
        if origin is None:  # same-origin navigation, or a non-browser client
            return True
        own = f"{request.url.scheme}://{request.headers.get('host', '')}"
        return origin == own or origin in allowed_office_origins

    async def office_status(request: Request):
        if not _office_origin_ok(request):
            return JSONResponse({"error": "Forbidden origin"}, status_code=403)
        if soffice_bin and "version" not in office_version_cache:
            office_version_cache["version"] = await run_in_threadpool(soffice_version, soffice_bin)
        return JSONResponse({
            "available": bool(soffice_bin),
            "path": soffice_bin,
            "version": office_version_cache.get("version"),
            "maxBytes": office_max_bytes,
            "timeoutSec": office_timeout_s,
        })

    async def office_convert(request: Request):
        if not _office_origin_ok(request):
            return JSONResponse({"error": "Forbidden origin"}, status_code=403)
        if not soffice_bin:
            return JSONResponse({"error": "LibreOffice is not available on the server. Install it or start server.py with --soffice-path.", "code": "unavailable"}, status_code=503)
        filename = request.query_params.get("filename", "")
        try:
            safe_source_name(filename)
        except ValueError as e:
            return JSONResponse({"error": f"invalid filename: {e}", "code": "bad_request"}, status_code=400)

        # Reject oversized uploads before buffering them.
        declared = request.headers.get("content-length")
        if declared is not None:
            try:
                if int(declared) > office_max_bytes:
                    return JSONResponse({"error": f"file is larger than the {office_max_bytes // (1024 * 1024)} MB limit", "code": "too_large"}, status_code=413)
            except ValueError:
                return JSONResponse({"error": "invalid Content-Length", "code": "bad_request"}, status_code=400)
        chunks = []
        received = 0
        async for chunk in request.stream():
            received += len(chunk)
            if received > office_max_bytes:
                return JSONResponse({"error": f"file is larger than the {office_max_bytes // (1024 * 1024)} MB limit", "code": "too_large"}, status_code=413)
            chunks.append(chunk)
        data = b"".join(chunks)

        if office_sem["sem"] is None:
            office_sem["sem"] = asyncio.Semaphore(office_concurrency)
        try:
            await asyncio.wait_for(office_sem["sem"].acquire(), timeout=office_timeout_s)
        except asyncio.TimeoutError:
            return JSONResponse({"error": "server is busy converting other documents; try again", "code": "busy"}, status_code=503)
        try:
            pdf = await run_in_threadpool(
                convert_bytes, soffice_bin, data, filename,
                timeout_s=office_timeout_s, max_bytes=office_max_bytes,
            )
        except OfficeConvertError as e:
            logger.warning(f"Office conversion of {filename!r} failed: {e}")
            return JSONResponse({"error": str(e), "code": e.code}, status_code=e.status)
        except ValueError as e:
            return JSONResponse({"error": f"invalid filename: {e}", "code": "bad_request"}, status_code=400)
        finally:
            office_sem["sem"].release()
        return Response(content=pdf, media_type="application/pdf", headers={"Cache-Control": "no-store"})

    routes.append(Route("/api/convert/office/status", office_status, methods=["GET"]))
    routes.append(Route("/api/convert/office", office_convert, methods=["POST"]))

    # 2.5.1 Skills Directory API (read-only; enabled via --skills-dir)
    MAX_SKILL_MD_BYTES = 256 * 1024
    MAX_SKILL_FILES_PER_DIR = 200
    MAX_SKILL_FILE_BYTES = 256 * 1024
    SKILL_IGNORED_DIRS = {"node_modules", "__pycache__", ".git"}

    def _parse_skill_frontmatter(text: str) -> dict:
        # Minimal mirror of the client-side parseFrontmatter: simple
        # `key: value` lines between --- fences, plus indented continuation lines.
        result = {}
        match = re.match(r"^---\r?\n([\s\S]*?)\r?\n---\r?\n?", text)
        if not match:
            return result
        current_key = None
        current_val = []
        for line in match.group(1).split("\n"):
            kv = re.match(r"^([a-zA-Z0-9_-]+)\s*:\s*(.*)$", line)
            if kv:
                if current_key:
                    result[current_key] = " ".join(current_val).strip()
                current_key = kv.group(1).lower()
                current_val = [kv.group(2).strip()] if kv.group(2).strip() else []
            elif current_key and line[:1] in (" ", "\t"):
                current_val.append(line.strip())
        if current_key:
            result[current_key] = " ".join(current_val).strip()
        for k in result:
            v = result[k]
            if v.startswith(">") or v.startswith("|"):
                v = v[1:].strip()
            v = v.strip("'\"").strip()
            result[k] = v
        return result

    def _sanitize_skill_name(name: str) -> str:
        return re.sub(r"[^a-z0-9_-]", "-", (name or "").lower()).strip("-") or "unnamed-skill"

    def _coerce_int(value, default: int) -> int:
        try:
            return int(str(value).strip())
        except (TypeError, ValueError):
            return default

    def _collect_skill_files(skill_path: str):
        files = []
        def _walk(curr_dir: str, rel_prefix: str):
            if len(files) >= MAX_SKILL_FILES_PER_DIR:
                return
            try:
                with os.scandir(curr_dir) as it:
                    entries = sorted(it, key=lambda e: e.name)
            except (OSError, PermissionError):
                return
            for entry in entries:
                if len(files) >= MAX_SKILL_FILES_PER_DIR:
                    return
                try:
                    if entry.is_dir(follow_symlinks=False):
                        if entry.name in SKILL_IGNORED_DIRS or entry.name.startswith("."):
                            continue
                        _walk(entry.path, f"{rel_prefix}/{entry.name}" if rel_prefix else entry.name)
                    elif entry.is_file(follow_symlinks=False):
                        stat = entry.stat(follow_symlinks=False)
                        if stat.st_size > MAX_SKILL_FILE_BYTES:
                            continue
                        files.append({
                            "path": f"{rel_prefix}/{entry.name}" if rel_prefix else entry.name,
                            "size": stat.st_size,
                        })
                except (OSError, PermissionError):
                    continue
        _walk(skill_path, "")
        return files

    def _list_skills_dir_sync():
        skills = []
        base = os.path.realpath(skills_dir)
        for entry in sorted(os.listdir(base)):
            sub = os.path.join(base, entry)
            if not os.path.isdir(sub):
                continue
            skill_md_path = None
            for candidate in os.listdir(sub):
                if candidate.lower() == "skill.md" and os.path.isfile(os.path.join(sub, candidate)):
                    skill_md_path = os.path.join(sub, candidate)
                    break
            if not skill_md_path:
                continue
            meta = {}
            skill_md_size = 0
            try:
                size = os.path.getsize(skill_md_path)
                skill_md_size = size
                if size <= MAX_SKILL_MD_BYTES:
                    with open(skill_md_path, "r", encoding="utf-8", errors="replace") as f:
                        meta = _parse_skill_frontmatter(f.read())
            except Exception as e:
                logger.warning(f"Could not read SKILL.md in {sub}: {e}")
            name = _sanitize_skill_name(meta.get("name") or entry)
            description = (meta.get("description") or "No description provided.").strip()
            skills.append({
                "name": name,
                "description": description,
                "dir": entry,
                "files": _collect_skill_files(sub),
                "skill_md_size": skill_md_size,
            })
        return skills

    async def list_skills(request: Request):
        if not skills_dir:
            return JSONResponse({"enabled": False, "skills": []})
        try:
            base = os.path.realpath(skills_dir)
            if not os.path.isdir(base):
                return JSONResponse({"enabled": True, "skills": [], "error": f"Skills directory does not exist: {skills_dir}"})
            skills = await run_in_threadpool(_list_skills_dir_sync)
            return JSONResponse({"enabled": True, "skills": skills})
        except Exception as e:
            logger.error(f"Failed to list skills dir: {e}")
            return JSONResponse({"error": str(e)}, status_code=500)

    async def skills_file(request: Request):
        if not skills_dir:
            return JSONResponse({"error": "Skills directory API is not enabled"}, status_code=404)
        try:
            base = os.path.realpath(skills_dir)
            skill_dir_name = request.query_params.get("dir", "")
            rel_path = request.query_params.get("path", "").replace("\\", "/").strip("/")

            # dir must be a plain directory name (no slashes / traversal)
            if not skill_dir_name or "/" in skill_dir_name or skill_dir_name in (".", ".."):
                return JSONResponse({"error": "Invalid skill directory"}, status_code=404)

            parts = [p for p in rel_path.split("/") if p and p != "."]
            if any(p == ".." for p in parts):
                return JSONResponse({"error": "Forbidden: Path traversal not allowed"}, status_code=403)
            if not parts:
                return JSONResponse({"error": "Missing file path"}, status_code=400)

            target = os.path.realpath(os.path.join(base, skill_dir_name, *parts))
            if os.path.commonpath([base, target]) != base:
                return JSONResponse({"error": "Forbidden: Path outside skills root"}, status_code=403)
            if not os.path.isfile(target):
                return JSONResponse({"error": f"File not found: {rel_path}"}, status_code=404)
            try:
                if os.path.getsize(target) > MAX_SKILL_FILE_BYTES:
                    return JSONResponse({"error": f"File too large: {rel_path}"}, status_code=413)
            except OSError:
                return JSONResponse({"error": f"File not found: {rel_path}"}, status_code=404)

            def _read():
                with open(target, "rb") as f:
                    return f.read()

            content = await run_in_threadpool(_read)
            return Response(content, media_type="text/plain; charset=utf-8")
        except Exception as e:
            logger.error(f"Failed to serve skill file: {e}")
            return JSONResponse({"error": str(e)}, status_code=500)

    routes.append(Route("/api/skills", list_skills, methods=["GET"]))
    routes.append(Route("/api/skills/file", skills_file, methods=["GET"]))
    if skills_dir:
        logger.info(f"Skills directory API enabled at /api/skills (root: {os.path.abspath(skills_dir)})")

    # 2.5.2 Knowledge-Base API (read-only; enabled via --kb-dir)
    #
    # Serves the repo-level kb/ folder of cross-referenceable markdown docs that
    # the start screen's "Welcome to Workbench" panel renders. The guard block
    # below mirrors skills_file exactly: reject traversal, confine reads to the
    # kb root, cap the file size, and read off the event loop.
    MAX_KB_FILE_BYTES = 512_000

    def _list_kb_dir_sync():
        docs = []
        base = os.path.realpath(kb_dir)
        for entry in sorted(os.listdir(base)):
            target = os.path.join(base, entry)
            if not os.path.isfile(target) or not entry.lower().endswith(".md"):
                continue
            if any(p == ".." for p in entry.split("/")):
                continue
            meta = {}
            try:
                if os.path.getsize(target) > MAX_KB_FILE_BYTES:
                    logger.warning(f"KB doc too large, skipping metadata: {entry}")
                    continue
                with open(target, "r", encoding="utf-8", errors="replace") as f:
                    meta = _parse_skill_frontmatter(f.read())
            except Exception as e:
                logger.warning(f"Could not read KB doc {entry}: {e}")
            slug = re.sub(r"[^a-z0-9_-]", "-", entry[:-3].lower())
            try:
                updated = int(os.path.getmtime(target))
            except OSError:
                updated = 0
            docs.append({
                "slug": slug,
                "title": (meta.get("title") or entry[:-3]).strip(),
                "tab": (meta.get("tab") or slug).strip() or slug,
                "order": _coerce_int(meta.get("order"), 100),
                "summary": (meta.get("summary") or "").strip(),
                "path": entry,
                "updated": updated,
            })
        docs.sort(key=lambda d: (d["order"], d["title"]))
        return docs

    async def list_kb(request: Request):
        if not kb_dir:
            return JSONResponse({"enabled": False, "docs": []})
        try:
            base = os.path.realpath(kb_dir)
            if not os.path.isdir(base):
                return JSONResponse({"enabled": True, "docs": [], "error": f"KB directory does not exist: {kb_dir}"})
            docs = await run_in_threadpool(_list_kb_dir_sync)
            return JSONResponse({"enabled": True, "docs": docs})
        except Exception as e:
            logger.error(f"Failed to list KB directory: {e}")
            return JSONResponse({"error": str(e)}, status_code=500)

    async def kb_file(request: Request):
        if not kb_dir:
            return JSONResponse({"error": "Knowledge base API is not enabled"}, status_code=404)
        try:
            base = os.path.realpath(kb_dir)
            rel_path = request.query_params.get("path", "").replace("\\", "/").strip("/")

            parts = [p for p in rel_path.split("/") if p and p != "."]
            if any(p == ".." for p in parts):
                return JSONResponse({"error": "Forbidden: Path traversal not allowed"}, status_code=403)
            if not parts:
                return JSONResponse({"error": "Missing file path"}, status_code=400)

            target = os.path.realpath(os.path.join(base, *parts))
            if os.path.commonpath([base, target]) != base:
                return JSONResponse({"error": "Forbidden: Path outside KB root"}, status_code=403)
            if not os.path.isfile(target):
                return JSONResponse({"error": f"File not found: {rel_path}"}, status_code=404)
            try:
                if os.path.getsize(target) > MAX_KB_FILE_BYTES:
                    return JSONResponse({"error": f"File too large: {rel_path}"}, status_code=413)
            except OSError:
                return JSONResponse({"error": f"File not found: {rel_path}"}, status_code=404)

            def _read():
                with open(target, "rb") as f:
                    return f.read()

            content = await run_in_threadpool(_read)
            return Response(content, media_type="text/plain; charset=utf-8")
        except Exception as e:
            logger.error(f"Failed to serve KB file: {e}")
            return JSONResponse({"error": str(e)}, status_code=500)

    routes.append(Route("/api/kb", list_kb, methods=["GET"]))
    routes.append(Route("/api/kb/file", kb_file, methods=["GET"]))
    if kb_dir:
        logger.info(f"Knowledge base API enabled at /api/kb (root: {os.path.abspath(kb_dir)})")

    # 2.6 Persistent State KV API (registered before catch-all StaticFiles mount)
    state_store = None
    lease_manager = None
    max_record_bytes = int(max_record_mb * 1024 * 1024)
    if data_dir:
        expanded_data_dir = os.path.abspath(os.path.expanduser(data_dir))
        logger.info(
            f"Enabling server state persistence in {expanded_data_dir} "
            f"(sync_secrets={bool(sync_secrets)}, max_record_mb={max_record_mb})"
        )
        state_store = StateStore(expanded_data_dir)
        lease_manager = LeaseManager()
    routes.extend(
        make_state_routes(
            state_store,
            lease_manager=lease_manager,
            sync_secrets=bool(sync_secrets),
            max_record_bytes=max_record_bytes,
        )
    )

    # 3. Static Files (Frontend UI)
    static_dir_path = os.path.abspath(static_dir)
    if os.path.exists(static_dir_path):
        logger.info(f"Configuring Static HTML serving for directory: {static_dir_path} at /")
        routes.append(Mount("/", app=StaticFiles(directory=static_dir_path, html=True), name="static"))
    else:
        logger.warning(f"Static frontend directory '{static_dir_path}' does not exist. (If you want to view the UI, make sure this folder is present).")

    # Initialize ASGI App. The lifespan hook works with current Starlette versions and
    # ensures pooled children are reaped even with no open SSE streams.
    @asynccontextmanager
    async def mcp_lifespan(app):
        try:
            yield
        finally:
            for proxy in mcp_proxies:
                await proxy.close()

    app = Starlette(debug=True, routes=routes, lifespan=mcp_lifespan)
    app.state.mcp_proxies = mcp_proxies
    app.state.state_store = state_store
    app.state.lease_manager = lease_manager
    # Global CORS (Catches OPTIONS requests before they hit specific mounts)
    app.add_middleware(
        CORSMiddleware,
        allow_origins=["*"],
        allow_methods=["*"],
        allow_headers=["*"],
        expose_headers=["X-Rev"],
    )
    return app

def main():
    parser = argparse.ArgumentParser(description="Unified Coding Agent Server")
    # Defaults are None sentinels so server_config.merge_with_cli() can tell
    # "flag given on the command line" from "flag not given" (config file /
    # built-in defaults then apply). office_allowed_origin keeps default=[]:
    # emptiness means unset there.
    parser.add_argument("--port", type=int, default=None, help="Port to run the server on (default: 5050, or from --config)")
    parser.add_argument("--host", type=str, default=None, help="Host to bind to (default: 127.0.0.1, or from --config)")
    parser.add_argument("--webdav-dir", type=str, default=None, help="Directory to serve via WebDAV (default: ., or from --config)")
    parser.add_argument("--static-dir", type=str, default=None, help="Directory to serve static HTML frontend from (default: extracted, or from --config)")
    parser.add_argument("--jsutils-dir", type=str, default=None, help="Directory containing JS tool utilities to serve (default: jsutils, or from --config)")
    parser.add_argument("--mcp-command", type=str, nargs="+", default=None, help="Command to run for MCP stdio (e.g., npx -y @modelcontextprotocol/server-everything)")
    parser.add_argument("--stdio-mcp-cfg", type=str, default=None, help="Path to YAML config for multiple dynamic stdio MCP servers")
    parser.add_argument("--data-dir", type=str, default=None, help="Directory for persistent SQLite state storage (enables server sync)")
    parser.add_argument("--sync-secrets", action="store_true", default=False, help="Allow syncing model API keys and WebDAV passwords to the server")
    parser.add_argument("--no-sync-secrets", action="store_true", default=False, help="Disable --sync-secrets from the config file")
    parser.add_argument("--max-record-mb", type=int, default=None, help="Maximum decompressed size of a single stored record in MB (default: 64)")
    parser.add_argument("--soffice-path", type=str, default=None, help="Path to the LibreOffice soffice executable for Office->PDF conversion (default: $WORKBENCH_SOFFICE, then PATH and common install locations)")
    parser.add_argument("--office-max-mb", type=int, default=None, help="Maximum Office document size to convert, in MB (default: 400)")
    parser.add_argument("--office-timeout-s", type=int, default=None, help="Timeout for one Office conversion, in seconds (default: 180)")
    parser.add_argument("--office-concurrency", type=int, default=None, help="Maximum concurrent Office conversions (default: 1)")
    parser.add_argument("--office-allowed-origin", action="append", default=[], help="Extra Origin allowed to call the Office conversion API (repeatable; default: same-origin only)")
    parser.add_argument("--skills-dir", type=str, default=None, help="Directory of available skills to import into workspaces (each subdirectory with a SKILL.md becomes a skill)")
    parser.add_argument("--kb-dir", type=str, default=None, help="Directory of cross-referenceable markdown docs (kb/) served to the start screen's Welcome panel at /api/kb")
    parser.add_argument("--config", type=str, default=None, help="Path to a YAML server config file (default: ./workbench.yml if present)")
    parser.add_argument("--setup", action="store_true", default=False, help="Interactively generate a config file and exit (does not start the server)")
    parser.add_argument("--setup-output", type=str, default="workbench.yml", help="Where --setup writes the config file (default: workbench.yml)")
    parser.add_argument("--setup-force", action="store_true", default=False, help="Overwrite the --setup output file if it already exists")
    parser.add_argument("--yes", "-y", action="store_true", default=False, help="With --setup: write defaults without prompting")

    args = parser.parse_args()
    if args.setup:
        run_setup(args)
        return

    config_path = args.config
    if config_path is None and os.path.exists("workbench.yml"):
        config_path = "workbench.yml"
    cfg = {}
    if config_path is not None:
        if args.config is not None and not os.path.exists(config_path):
            parser.error(f"config file not found: {config_path}")
        try:
            cfg = expand_paths(load_config(config_path), os.path.dirname(os.path.abspath(config_path)))
        except ConfigError as exc:
            print(f"error: {exc}", file=sys.stderr)
            raise SystemExit(2) from exc
        logger.info(f"Loaded config from {config_path}")

    settings = merge_with_cli(cfg, args)
    app = create_app(
        webdav_dir=settings["webdav_dir"],
        static_dir=settings["static_dir"],
        jsutils_dir=settings["jsutils_dir"],
        stdio_mcp_cfg=settings["stdio_mcp_cfg"],
        mcp_command=settings["mcp_command"],
        data_dir=settings["data_dir"],
        sync_secrets=settings["sync_secrets"],
        max_record_mb=settings["max_record_mb"],
        skills_dir=settings["skills_dir"],
        kb_dir=settings["kb_dir"],
        soffice_path=settings["soffice_path"],
        max_office_mb=settings["max_office_mb"],
        office_timeout_s=settings["office_timeout_s"],
        office_concurrency=settings["office_concurrency"],
        office_allowed_origins=settings["office_allowed_origins"],
    )

    logger.info(f"Starting Unified Server on http://{settings['host']}:{settings['port']}")
    uvicorn.run(app, host=settings["host"], port=settings["port"], log_level="info")

if __name__ == "__main__":
    main()