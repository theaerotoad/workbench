import os
import asyncio
import uuid
import json
import time
import logging
from starlette.requests import Request
from starlette.responses import JSONResponse, Response, StreamingResponse

logger = logging.getLogger(__name__)


class _Session:
    """One HTTP SSE subscriber attached to a shared stdio process."""

    def __init__(self, session_id, entry):
        self.session_id = session_id
        self.entry = entry
        self.queue = asyncio.Queue()
        self.active = True


class _PendingRequest:
    def __init__(self, session_id, original_id, is_initialize=False):
        self.session_id = session_id
        self.original_id = original_id
        self.is_initialize = is_initialize


class _ProcessEntry:
    """State owned by one child process, rather than by one HTTP connection."""

    def __init__(self, process):
        self.process = process
        self.subscribers = {}
        self.pending = {}
        # Server-initiated requests are shared with subscribers. The first valid
        # client response is forwarded; later responses for the same ID are ignored.
        self.server_pending = {}
        self.server_answered = set()
        self.stdin_lock = asyncio.Lock()
        self.init_lock = asyncio.Lock()
        self.cleanup_lock = asyncio.Lock()
        self.initialized_event = asyncio.Event()
        self.initialization_state = "idle"
        self.initialize_seen = False
        self.initialized_notification_sent = False
        self.init_result = None
        self.init_error = None
        self.dead = False
        self.cleaned = False
        self.cleanup_done = asyncio.Event()
        self.last_activity = time.monotonic()
        self.stdout_task = None
        self.stderr_task = None
        self.wait_task = None
        self.cleanup_task = None


class _ProcessWriteError(Exception):
    pass


class StdioToSSEProxy:
    """
    Bridge HTTP/SSE clients to a reusable stdio MCP process.

    A process is shared only by clients with the same command and effective declared
    environment. Each SSE connection has its own session and response queue. JSON-RPC
    request IDs are rewritten internally so concurrent clients cannot receive each
    other's responses, even when they use the same client-side ID.
    """

    def __init__(self, command: list[str], env: dict = None, idle_timeout: float = 900):
        self.command = list(command)
        self.env = dict(env or {})
        # Maps session_id -> _Session. The process itself lives in _pool entries.
        self.sessions = {}
        self._pool = {}
        self._entries = set()
        self._all_entries = set()
        self._pool_lock = asyncio.Lock()
        self._lifecycle_lock = asyncio.Lock()
        self.initialization_timeout = 30.0
        self._reaper_task = None
        self._closed = False
        self.generation = 0
        # Fifteen minutes without activity is a deliberately conservative default.
        self.idle_timeout = max(0.01, float(idle_timeout))
        # Allow-list for request-time env overrides: only keys declared in YAML.
        self.ENV_PREFIX = "env."
        self.allowed_env_keys = {str(k) for k in self.env}

    def _parse_env_overrides(self, query_params):
        """Split '?env.KEY=value' params into accepted/rejected override keys.

        Values are always strings and are never logged. Unknown keys are rejected by
        name; non-env query parameters (including sessionId) are ignored.
        """
        overrides, rejected = {}, []
        try:
            raw_keys = list(query_params.keys())
        except Exception:
            return overrides, rejected
        for raw_key in raw_keys:
            raw_key = str(raw_key)
            if not raw_key.startswith(self.ENV_PREFIX):
                continue
            key = raw_key[len(self.ENV_PREFIX):]
            if not key or key not in self.allowed_env_keys:
                rejected.append(key)
                continue
            val = query_params.get(raw_key)
            # An explicit empty value is a legitimate override ("set to empty").
            overrides[key] = "" if val is None else str(val)
        return overrides, rejected

    def _effective_env(self, overrides):
        # Only declared YAML keys and accepted browser overrides participate in the
        # reuse identity. The inherited os.environ is deliberately not public/key data.
        effective = {str(k): str(v) for k, v in self.env.items()}
        effective.update(overrides)
        return effective

    def _touch(self, entry):
        entry.last_activity = time.monotonic()

    def _ensure_reaper(self):
        if self._closed or (self._reaper_task and not self._reaper_task.done()):
            return
        self._reaper_task = asyncio.create_task(self._idle_reaper())

    async def _get_or_create_entry(self, overrides):
        effective = self._effective_env(overrides)
        key = (tuple(self.command), tuple(sorted(effective.items())))
        merged_env = os.environ.copy()
        merged_env.update(effective)

        # Keep creation in this lock: simultaneous first connections must not spawn
        # duplicate children for the same effective configuration.
        async with self._pool_lock:
            if self._closed:
                raise RuntimeError("MCP proxy is closed")
            entry = self._pool.get(key)
            if entry is not None:
                if not entry.dead and getattr(entry.process, "returncode", None) is None:
                    self._touch(entry)
                    return entry
                self._pool.pop(key, None)
                self._mark_entry_dead(entry, schedule=False)
                await self._cleanup_entry(entry)

            logger.info("Spawning MCP stdio process for a new configuration")
            process = await asyncio.create_subprocess_exec(
                *self.command,
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                env=merged_env,
            )
            entry = _ProcessEntry(process)
            self._pool[key] = entry
            self._entries.add(entry)
            self._all_entries.add(entry)
            entry.stdout_task = asyncio.create_task(self._pump_stdout(entry))
            entry.stderr_task = asyncio.create_task(self._log_stderr(entry))
            if hasattr(process, "wait"):
                entry.wait_task = asyncio.create_task(self._wait_for_process(entry))
            self._ensure_reaper()
            return entry

    def _attach_session(self, entry):
        session_id = str(uuid.uuid4())
        session = _Session(session_id, entry)
        entry.subscribers[session_id] = session
        self.sessions[session_id] = session
        self._touch(entry)
        return session

    def _detach_session(self, session_id, entry):
        session = self.sessions.pop(session_id, None)
        if session is not None and session.entry is not entry:
            self.sessions[session_id] = session
            return
        if session is None:
            session = entry.subscribers.get(session_id)
        if session is not None:
            session.active = False
        entry.subscribers.pop(session_id, None)
        # Deliberately do not terminate the child here: another EventSource may still
        # be using it. Idle reaping, restart, EOF, and shutdown own child cleanup.
        self._touch(entry)

    def _close_sessions(self, entry):
        for session_id, session in list(entry.subscribers.items()):
            session.active = False
            # None is the EOF sentinel for this session's private queue.
            session.queue.put_nowait(None)
            self.sessions.pop(session_id, None)
        entry.subscribers.clear()

    def _mark_entry_dead(self, entry, schedule=True):
        if not entry.dead:
            entry.dead = True
            for key, value in list(self._pool.items()):
                if value is entry:
                    self._pool.pop(key, None)
            self._close_sessions(entry)
            entry.pending.clear()
            entry.server_pending.clear()
            entry.server_answered.clear()
            entry.initialization_state = "failed"
            entry.initialized_event.set()
        if schedule and not entry.cleaned:
            self._schedule_cleanup(entry)

    def _schedule_cleanup(self, entry):
        if entry.cleaned:
            return
        if entry.cleanup_task is not None and not entry.cleanup_task.done():
            return
        try:
            entry.cleanup_task = asyncio.create_task(self._cleanup_entry(entry))
        except RuntimeError:
            # This is only reachable for direct synchronous test/fake usage.
            logger.debug("No running event loop for MCP cleanup")

    async def _terminate_process(self, process):
        """Terminate with bounded wait and kill escalation; never fire-and-forget."""
        if process is None:
            return
        try:
            if getattr(process, "returncode", None) is None:
                process.terminate()
        except Exception as exc:
            logger.debug(f"MCP process terminate failed: {type(exc).__name__}")

        wait = getattr(process, "wait", None)
        if wait is None:
            return
        try:
            await asyncio.wait_for(wait(), timeout=2.0)
            return
        except asyncio.TimeoutError:
            pass
        except Exception as exc:
            logger.debug(f"MCP process wait failed: {type(exc).__name__}")

        try:
            if getattr(process, "returncode", None) is None:
                process.kill()
        except Exception as exc:
            logger.debug(f"MCP process kill failed: {type(exc).__name__}")
        try:
            await asyncio.wait_for(wait(), timeout=1.0)
        except Exception as exc:
            logger.debug(f"MCP process final wait failed: {type(exc).__name__}")

    async def _cleanup_entry(self, entry):
        async with entry.cleanup_lock:
            if entry.cleaned:
                return
            entry.cleaned = True
            current = asyncio.current_task()
            tasks = [entry.stdout_task, entry.stderr_task, entry.wait_task]
            tasks = [task for task in tasks if task is not None and task is not current]
            try:
                # Terminate first so a real child's pipes reach EOF; bounded wait and
                # kill escalation still cover a process which ignores SIGTERM.
                await self._terminate_process(entry.process)
            finally:
                for task in tasks:
                    if not task.done():
                        task.cancel()
                if tasks:
                    await asyncio.gather(*tasks, return_exceptions=True)
                entry.pending.clear()
                entry.server_pending.clear()
                entry.server_answered.clear()
                self._entries.discard(entry)
                self._all_entries.discard(entry)
                entry.cleanup_done.set()

    async def _wait_for_process(self, entry):
        try:
            await entry.process.wait()
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.debug(f"MCP process monitor failed: {type(exc).__name__}")
        if not entry.dead:
            self._mark_entry_dead(entry)

    def _broadcast(self, entry, message):
        for session in list(entry.subscribers.values()):
            if session.active:
                session.queue.put_nowait(message)

    def _route_json(self, entry, message):
        """Route one stdout JSON-RPC message without broadcasting responses."""
        if "method" in message:
            # Notifications have no response ID and are safe to broadcast. A server-
            # initiated request has an ID; broadcasting it could produce duplicate
            # replies from several clients, so do not fan it out in a shared process.
            if "id" not in message:
                self._broadcast(entry, message)
            else:
                # Keep server-initiated requests available to clients. Responses are
                # claimed by server_pending so only the first reply reaches the child.
                entry.server_pending[message["id"]] = True
                self._broadcast(entry, message)
            return
        if "id" not in message:
            # A JSON-RPC message without method or id is malformed, not a response to
            # broadcast to unrelated clients.
            logger.debug("Dropping malformed MCP response")
            return

        pending = entry.pending.pop(message.get("id"), None)
        if pending is None:
            # An unsolicited response must not be delivered to unrelated clients.
            logger.debug("Dropping MCP response with no matching request")
            return

        response = {k: v for k, v in message.items() if k != "id"}
        response["id"] = pending.original_id
        if pending.is_initialize:
            if "error" in message:
                entry.initialization_state = "failed"
                entry.init_error = message.get("error")
            elif "result" in message:
                entry.initialization_state = "ready"
                entry.init_result = message.get("result")
            else:
                entry.initialization_state = "failed"
                entry.init_error = {"message": "Invalid initialize response"}
            entry.initialized_event.set()

        session = entry.subscribers.get(pending.session_id)
        if session is not None and session.active:
            session.queue.put_nowait(response)
        if pending.is_initialize and entry.initialization_state == "failed":
            # Deliver the error to its requester before invalidating the entry. A server
            # may remain alive after a protocol/version error; never reuse that entry.
            self._mark_entry_dead(entry)
        self._touch(entry)

    async def _pump_stdout(self, entry):
        try:
            while not entry.dead:
                line = await entry.process.stdout.readline()
                if not line:
                    break
                text = line.decode("utf-8", errors="replace").strip()
                if not text:
                    continue
                self._touch(entry)
                try:
                    message = json.loads(text)
                except (TypeError, ValueError):
                    # Preserve the old bridge's behaviour for non-JSON output.
                    self._broadcast(entry, text)
                    continue
                if isinstance(message, dict):
                    self._route_json(entry, message)
                else:
                    self._broadcast(entry, text)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.debug(f"MCP stdout pump failed: {type(exc).__name__}")
        finally:
            if not entry.dead:
                self._mark_entry_dead(entry)

    async def _log_stderr(self, entry):
        try:
            while not entry.dead:
                line = await entry.process.stderr.readline()
                if not line:
                    break
                logger.warning(
                    f"[MCP STDERR] {line.decode('utf-8', errors='replace').strip()}"
                )
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.debug(f"MCP stderr logger failed: {type(exc).__name__}")

    async def _forward_request(self, entry, message, session, is_initialize=False):
        internal_id = f"__workbench_{uuid.uuid4().hex}"
        outgoing = dict(message)
        outgoing["id"] = internal_id
        payload = json.dumps(outgoing, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        pending = _PendingRequest(session.session_id, message.get("id"), is_initialize)
        try:
            async with entry.stdin_lock:
                if entry.dead or getattr(entry.process, "returncode", None) is not None:
                    raise _ProcessWriteError("process is not running")
                entry.pending[internal_id] = pending
                entry.process.stdin.write(payload + b"\n")
                await entry.process.stdin.drain()
        except Exception as exc:
            entry.pending.pop(internal_id, None)
            self._mark_entry_dead(entry)
            raise _ProcessWriteError("could not write to MCP process") from exc
        self._touch(entry)

    async def _write_raw(self, entry, body):
        try:
            async with entry.stdin_lock:
                if entry.dead or getattr(entry.process, "returncode", None) is not None:
                    raise _ProcessWriteError("process is not running")
                entry.process.stdin.write(body + b"\n")
                await entry.process.stdin.drain()
        except Exception as exc:
            self._mark_entry_dead(entry)
            raise _ProcessWriteError("could not write to MCP process") from exc
        self._touch(entry)

    async def _handle_initialize(self, entry, message, session):
        # Serialize the state transition, but do not hold the lock while waiting for
        # the first initialize response; concurrent legacy clients can then share it.
        async with entry.init_lock:
            if entry.dead:
                return Response("MCP process is unavailable", status_code=503)
            if entry.initialization_state == "ready":
                response = {
                    "jsonrpc": message.get("jsonrpc", "2.0"),
                    "id": message.get("id"),
                    "result": entry.init_result,
                }
                if session.active:
                    session.queue.put_nowait(response)
                self._touch(entry)
                return Response("Accepted", status_code=202)
            if entry.initialization_state == "failed":
                return Response("MCP initialization failed", status_code=503)
            if entry.initialization_state == "idle":
                entry.initialize_seen = True
                entry.initialization_state = "initializing"
                entry.initialized_event.clear()
                try:
                    await self._forward_request(entry, message, session, is_initialize=True)
                except _ProcessWriteError:
                    entry.initialization_state = "failed"
                    entry.initialized_event.set()
                    self._mark_entry_dead(entry)
                    return Response("MCP process is unavailable", status_code=503)
                return Response("Accepted", status_code=202)

        # A second initialize arrived while the first was in flight. Bound the wait so
        # a live but hung stdio server cannot leave POST tasks pending forever.
        try:
            await asyncio.wait_for(
                entry.initialized_event.wait(), timeout=self.initialization_timeout
            )
        except asyncio.TimeoutError:
            self._mark_entry_dead(entry)
            return Response("MCP initialization timed out", status_code=503)
        if entry.initialization_state != "ready":
            return Response("MCP initialization failed", status_code=503)
        response = {
            "jsonrpc": message.get("jsonrpc", "2.0"),
            "id": message.get("id"),
            "result": entry.init_result,
        }
        # A successful result is still valid for the waiter even if the child exits
        # immediately afterwards and invalidates its sessions.
        if session.active:
            session.queue.put_nowait(response)
        self._touch(entry)
        return Response("Accepted", status_code=202)

    async def handle_sse(self, request: Request):
        overrides, rejected = self._parse_env_overrides(request.query_params)
        if overrides:
            logger.info(f"Applying env overrides: {sorted(overrides)}")
        if rejected:
            logger.warning(
                f"Ignored env override keys (not declared in config): {sorted(rejected)}"
            )

        try:
            async with self._lifecycle_lock:
                entry = await self._get_or_create_entry(overrides)
                if entry.dead:
                    return Response("MCP process is unavailable", status_code=503)
                # Attach before releasing the lifecycle lock so restart cannot invalidate
                # this entry between process creation and session registration.
                session = self._attach_session(entry)
        except Exception as exc:
            # Do not return exception text: it can contain a command path or env data.
            logger.error(f"Failed to start MCP tool: {type(exc).__name__}")
            return Response("Failed to start tool", status_code=500)

        session_id = session.session_id
        base_path = request.url.path.rsplit("/sse", 1)[0]
        endpoint_url = f"{base_path}/messages?sessionId={session_id}"

        async def event_generator():
            try:
                yield f"event: endpoint\ndata: {endpoint_url}\n\n"
                while True:
                    item = await session.queue.get()
                    if item is None:
                        break
                    data = item if isinstance(item, str) else json.dumps(item)
                    yield f"event: message\ndata: {data}\n\n"
            except asyncio.CancelledError:
                logger.info(f"[{session_id}] Client disconnected.")
                raise
            finally:
                self._detach_session(session_id, entry)

        return StreamingResponse(event_generator(), media_type="text/event-stream")

    async def _wait_for_initialization(self, entry):
        """Reject requests which would overtake an in-flight MCP handshake."""
        if entry.initialization_state == "initializing":
            try:
                await asyncio.wait_for(
                    entry.initialized_event.wait(), timeout=self.initialization_timeout
                )
            except asyncio.TimeoutError:
                self._mark_entry_dead(entry)
                return Response("MCP initialization timed out", status_code=503)
        if entry.dead:
            return Response("MCP process is unavailable", status_code=503)
        if entry.initialization_state == "failed":
            return Response("MCP server is not initialized", status_code=503)
        # Preserve compatibility with existing bundles/clients which send ordinary
        # messages without a handshake; only an active handshake needs ordering.
        return None

    async def handle_messages(self, request: Request):
        session_id = request.query_params.get("sessionId")
        session = self.sessions.get(session_id) if session_id else None
        if session is None or not session.active or session.entry.dead:
            logger.error(f"Message received for invalid or expired session: {session_id}")
            return Response("Invalid or missing sessionId", status_code=400)

        entry = session.entry
        body = await request.body()
        if not body:
            return Response("Accepted", status_code=202)

        try:
            message = json.loads(body)
        except (TypeError, ValueError, UnicodeDecodeError):
            message = None

        if not isinstance(message, dict):
            try:
                await self._write_raw(entry, body)
            except _ProcessWriteError:
                return Response("MCP process is unavailable", status_code=503)
            return Response("Accepted", status_code=202)

        method = message.get("method")
        if method == "initialize" and "id" in message:
            return await self._handle_initialize(entry, message, session)
        if method == "notifications/initialized":
            # Preserve the old pass-through behavior if a client sends this before an
            # initialize. After a handshake, forward only the first notification; later
            # legacy bundles receive the cached result but must not repeat the handshake.
            should_forward = not entry.initialize_seen or (
                entry.initialization_state == "ready"
                and not entry.initialized_notification_sent
            )
            if should_forward:
                if entry.initialize_seen:
                    entry.initialized_notification_sent = True
                try:
                    await self._write_raw(entry, body)
                except _ProcessWriteError:
                    return Response("MCP process is unavailable", status_code=503)
            self._touch(entry)
            return Response("Accepted", status_code=202)

        if "id" in message and "method" not in message:
            request_id = message.get("id")
            if request_id in entry.server_answered:
                return Response("Accepted", status_code=202)
            if request_id in entry.server_pending:
                # The first response wins. Further clients seeing the same broadcast
                # request must not produce duplicate JSON-RPC responses on shared stdin.
                entry.server_pending.pop(request_id, None)
                entry.server_answered.add(request_id)
                try:
                    await self._write_raw(entry, body)
                except _ProcessWriteError:
                    return Response("MCP process is unavailable", status_code=503)
                return Response("Accepted", status_code=202)

        initialized_error = await self._wait_for_initialization(entry)
        if initialized_error is not None:
            return initialized_error

        try:
            if "id" in message and "method" in message:
                await self._forward_request(entry, message, session)
            else:
                # Notifications and client responses retain their original payload.
                await self._write_raw(entry, body)
        except _ProcessWriteError:
            return Response("MCP process is unavailable", status_code=503)
        return Response("Accepted", status_code=202)

    async def _drain_cleanup_tasks(self, entries):
        tasks = [entry.cleanup_task for entry in entries
                 if entry.cleanup_task is not None
                 and entry.cleanup_task is not asyncio.current_task()]
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        # A cleanup already in progress may have removed the entry from _entries.
        for entry in entries:
            if not entry.cleanup_done.is_set():
                await entry.cleanup_done.wait()

    async def _idle_reaper(self):
        try:
            while not self._closed:
                await asyncio.sleep(min(60.0, self.idle_timeout))
                async with self._lifecycle_lock:
                    now = time.monotonic()
                    for key, entry in list(self._pool.items()):
                        if entry.dead or now - entry.last_activity < self.idle_timeout:
                            continue
                        async with self._pool_lock:
                            if self._pool.get(key) is not entry:
                                continue
                            self._pool.pop(key, None)
                        self._mark_entry_dead(entry, schedule=False)
                        await self._cleanup_entry(entry)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.debug(f"MCP idle reaper failed: {type(exc).__name__}")

    async def restart(self):
        """Invalidate every process/session; the next SSE GET spawns afresh."""
        async with self._lifecycle_lock:
            if self._closed:
                raise RuntimeError("MCP proxy is closed")
            self.generation += 1
            entries = list(self._all_entries)
            self._pool.clear()
            for entry in entries:
                self._mark_entry_dead(entry, schedule=False)
            if entries:
                await asyncio.gather(
                    *(self._cleanup_entry(entry) for entry in entries),
                    return_exceptions=True,
                )
                await self._drain_cleanup_tasks(entries)
            self.sessions.clear()
            return {"restarted": True, "generation": self.generation}

    async def handle_restart(self, request: Request):
        try:
            return JSONResponse(await self.restart())
        except RuntimeError:
            return JSONResponse({"error": "MCP proxy is closed"}, status_code=503)

    async def close(self):
        """Stop reaping, close all sessions, and reap every child on shutdown."""
        async with self._lifecycle_lock:
            if self._closed:
                return
            self._closed = True
        reaper = self._reaper_task
        if reaper is not None and not reaper.done():
            reaper.cancel()
            await asyncio.gather(reaper, return_exceptions=True)
        entries = list(self._all_entries)
        self._pool.clear()
        for entry in entries:
            self._mark_entry_dead(entry, schedule=False)
        if entries:
            await asyncio.gather(
                *(self._cleanup_entry(entry) for entry in entries),
                return_exceptions=True,
            )
            await self._drain_cleanup_tasks(entries)
        self.sessions.clear()

    # A descriptive alias for callers that use shutdown terminology.
    shutdown = close
