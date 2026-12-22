import asyncio
import json
import os
import sys
import types
import unittest

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from mcp_proxy import StdioToSSEProxy


class FakeStream:
    def __init__(self):
        self.lines = asyncio.Queue()

    async def readline(self):
        return await self.lines.get()

    def push(self, value):
        self.lines.put_nowait(value)

    def eof(self):
        self.lines.put_nowait(b"")


class FakeStdin:
    def __init__(self):
        self.writes = []
        self.failed = False
        self.drain_gate = None

    def write(self, data):
        if self.failed:
            raise BrokenPipeError("closed")
        self.writes.append(data)

    async def drain(self):
        await asyncio.sleep(0)
        if self.drain_gate is not None:
            await self.drain_gate.wait()


class FakeProcess:
    def __init__(self):
        self.returncode = None
        self.stdin = FakeStdin()
        self.stdout = FakeStream()
        self.stderr = FakeStream()
        self.terminated = False
        self.killed = False
        self._waiter = asyncio.get_running_loop().create_future()

    def terminate(self):
        self.terminated = True
        self.returncode = 0
        if not self._waiter.done():
            self._waiter.set_result(0)
        self.stdout.eof()
        self.stderr.eof()

    def kill(self):
        self.killed = True
        self.terminate()

    async def wait(self):
        return await self._waiter


class FakeRequest:
    def __init__(self, path="/qmd/sse", query_params=None, body=b""):
        self.query_params = dict(query_params or {})
        self.url = types.SimpleNamespace(path=path)
        self._body = body

    async def body(self):
        return self._body


class ProxyTest(unittest.TestCase):
    def setUp(self):
        self.processes = []
        self.original_exec = asyncio.create_subprocess_exec

    def tearDown(self):
        asyncio.create_subprocess_exec = self.original_exec

    def install_exec(self):
        async def fake_exec(*command, **kwargs):
            process = FakeProcess()
            process.command = command
            process.env = kwargs["env"]
            self.processes.append(process)
            return process
        asyncio.create_subprocess_exec = fake_exec

    def run_async(self, coroutine):
        return asyncio.run(coroutine)

    async def close_proxy(self, proxy):
        await proxy.close()
        await asyncio.sleep(0)

    async def attach(self, proxy, params=None, path="/qmd/sse"):
        response = await proxy.handle_sse(FakeRequest(path, params))
        self.assertEqual(response.status_code, 200)
        generator = response.body_iterator
        first = await generator.__anext__()
        self.assertIn("event: endpoint", first)
        session_id = first.split("sessionId=", 1)[1].strip()
        return response, generator, session_id

    async def post(self, proxy, session_id, message):
        body = json.dumps(message).encode() if not isinstance(message, bytes) else message
        return await proxy.handle_messages(FakeRequest(
            "/qmd/messages", {"sessionId": session_id}, body
        ))

    def test_sequential_attach_reuses_process_and_detach_does_not_terminate(self):
        async def scenario():
            self.install_exec()
            proxy = StdioToSSEProxy(["fixture"], env={"MODE": True})
            first, gen1, sid1 = await self.attach(proxy)
            second, gen2, sid2 = await self.attach(proxy)
            self.assertEqual(len(self.processes), 1)
            self.assertNotEqual(sid1, sid2)
            await gen1.aclose()
            self.assertFalse(self.processes[0].terminated)
            self.assertEqual(len(proxy.sessions), 1)
            self.assertIn(sid2, proxy.sessions)
            await gen2.aclose()
            self.assertFalse(self.processes[0].terminated)
            await self.close_proxy(proxy)
            self.assertTrue(self.processes[0].terminated)

        self.run_async(scenario())

    def test_concurrent_first_attach_spawns_once(self):
        async def scenario():
            self.install_exec()
            proxy = StdioToSSEProxy(["fixture"])
            attached = await asyncio.gather(*(self.attach(proxy) for _ in range(5)))
            self.assertEqual(len(self.processes), 1)
            self.assertEqual(len({item[2] for item in attached}), 5)
            await self.close_proxy(proxy)

        self.run_async(scenario())

    def test_env_override_selects_configuration_and_unknown_key_does_not(self):
        async def scenario():
            self.install_exec()
            proxy = StdioToSSEProxy(["fixture"], env={"MODE": "default", "FLAG": False})
            _, _, _ = await self.attach(proxy)
            _, _, _ = await self.attach(proxy, {"env.MODE": "other", "env.UNKNOWN": "x"})
            _, _, _ = await self.attach(proxy, {"env.UNKNOWN": "x"})
            self.assertEqual(len(self.processes), 2)
            self.assertEqual(self.processes[0].env["MODE"], "default")
            self.assertEqual(self.processes[0].env["FLAG"], "False")
            self.assertEqual(self.processes[1].env["MODE"], "other")
            self.assertNotIn("UNKNOWN", self.processes[1].env)
            await self.close_proxy(proxy)

        self.run_async(scenario())

    def test_initialize_is_cached_and_notifications_are_not_forwarded(self):
        async def scenario():
            self.install_exec()
            proxy = StdioToSSEProxy(["fixture"])
            _, _, sid = await self.attach(proxy)
            entry = next(iter(proxy._entries))
            init = {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}}
            response = await self.post(proxy, sid, init)
            self.assertEqual(response.status_code, 202)
            self.assertEqual(len(entry.process.stdin.writes), 1)
            internal = json.loads(entry.process.stdin.writes[0])["id"]
            entry.process.stdout.push(json.dumps({
                "jsonrpc": "2.0", "id": internal, "result": {"protocolVersion": "test"}
            }).encode() + b"\n")
            await asyncio.sleep(0)
            await asyncio.sleep(0)
            first_response = entry.subscribers[sid].queue.get_nowait()
            self.assertEqual(first_response["id"], 1)
            self.assertEqual(first_response["result"], {"protocolVersion": "test"})

            second = dict(init, id=2)
            await self.post(proxy, sid, second)
            second_response = entry.subscribers[sid].queue.get_nowait()
            self.assertEqual(second_response["id"], 2)
            self.assertEqual(second_response["result"], {"protocolVersion": "test"})
            self.assertEqual(len(entry.process.stdin.writes), 1)
            await self.post(proxy, sid, {"jsonrpc": "2.0", "method": "notifications/initialized"})
            self.assertEqual(len(entry.process.stdin.writes), 2)
            await self.post(proxy, sid, {"jsonrpc": "2.0", "method": "notifications/initialized"})
            self.assertEqual(len(entry.process.stdin.writes), 2)
            await self.post(proxy, sid, {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {}})
            self.assertEqual(len(entry.process.stdin.writes), 3)
            await self.close_proxy(proxy)

        self.run_async(scenario())

    def test_preinitialize_notification_retains_legacy_passthrough(self):
        async def scenario():
            self.install_exec()
            proxy = StdioToSSEProxy(["fixture"])
            _, _, sid = await self.attach(proxy)
            entry = next(iter(proxy._entries))
            response = await self.post(
                proxy, sid, {"jsonrpc": "2.0", "method": "notifications/initialized"}
            )
            self.assertEqual(response.status_code, 202)
            self.assertEqual(len(entry.process.stdin.writes), 1)
            await self.close_proxy(proxy)

        self.run_async(scenario())

    def test_failed_initialize_evicts_entry_and_next_attach_respawns(self):
        async def scenario():
            self.install_exec()
            proxy = StdioToSSEProxy(["fixture"])
            _, _, sid = await self.attach(proxy)
            entry = next(iter(proxy._entries))
            queue = entry.subscribers[sid].queue
            await self.post(proxy, sid, {"jsonrpc": "2.0", "id": 1, "method": "initialize"})
            internal = json.loads(entry.process.stdin.writes[0])["id"]
            entry.process.stdout.push(json.dumps({
                "jsonrpc": "2.0", "id": internal,
                "error": {"code": -32602, "message": "unsupported version"},
            }).encode() + b"\n")
            await asyncio.sleep(0)
            await asyncio.sleep(0)
            self.assertEqual(queue.get_nowait()["error"]["code"], -32602)
            self.assertIn(entry, proxy._all_entries)  # cleanup task has not run yet
            await asyncio.sleep(0)
            await self.attach(proxy)
            self.assertEqual(len(self.processes), 2)
            await self.close_proxy(proxy)

        self.run_async(scenario())

    def test_concurrent_initialize_shares_result_and_gates_other_requests(self):
        async def scenario():
            self.install_exec()
            proxy = StdioToSSEProxy(["fixture"])
            proxy.initialization_timeout = 0.05
            _, gen1, sid1 = await self.attach(proxy)
            _, gen2, sid2 = await self.attach(proxy)
            entry = next(iter(proxy._entries))
            queue1 = entry.subscribers[sid1].queue
            queue2 = entry.subscribers[sid2].queue
            drain_gate = asyncio.Event()
            entry.process.stdin.drain_gate = drain_gate
            first = asyncio.create_task(self.post(
                proxy, sid1, {"jsonrpc": "2.0", "id": 1, "method": "initialize"}
            ))
            await asyncio.sleep(0)
            second = asyncio.create_task(self.post(
                proxy, sid2, {"jsonrpc": "2.0", "id": 2, "method": "initialize"}
            ))
            early_task = asyncio.create_task(self.post(
                proxy, sid2, {"jsonrpc": "2.0", "id": 3, "method": "tools/list"}
            ))
            await asyncio.sleep(0)
            self.assertEqual(len(entry.process.stdin.writes), 1)
            drain_gate.set()
            entry.process.stdin.drain_gate = None
            await asyncio.sleep(0)
            internal = json.loads(entry.process.stdin.writes[0])["id"]
            entry.process.stdout.push(json.dumps({
                "jsonrpc": "2.0", "id": internal, "result": {"protocolVersion": "test"}
            }).encode() + b"\n")
            self.assertEqual((await first).status_code, 202)
            self.assertEqual((await early_task).status_code, 202)
            self.assertEqual((await second).status_code, 202)
            self.assertEqual(queue1.get_nowait()["id"], 1)
            self.assertEqual(queue2.get_nowait()["id"], 2)
            methods = [json.loads(data).get("method")
                       for data in entry.process.stdin.writes]
            self.assertEqual(methods.count("initialize"), 1)
            self.assertEqual(methods.count("tools/list"), 1)
            self.assertEqual(len(entry.process.stdin.writes), 2)
            await self.close_proxy(proxy)

        self.run_async(scenario())

    def test_concurrent_initialize_wait_is_bounded(self):
        async def scenario():
            self.install_exec()
            proxy = StdioToSSEProxy(["fixture"])
            proxy.initialization_timeout = 0.01
            _, _, sid1 = await self.attach(proxy)
            _, _, sid2 = await self.attach(proxy)
            await self.post(proxy, sid1, {"jsonrpc": "2.0", "id": 1, "method": "initialize"})
            response = await self.post(
                proxy, sid2, {"jsonrpc": "2.0", "id": 2, "method": "initialize"}
            )
            self.assertEqual(response.status_code, 503)
            self.assertIn(b"timed out", response.body)
            await self.close_proxy(proxy)

        self.run_async(scenario())

    def test_responses_are_routed_by_internal_id_not_broadcast(self):
        async def scenario():
            self.install_exec()
            proxy = StdioToSSEProxy(["fixture"])
            _, _, sid1 = await self.attach(proxy)
            _, _, sid2 = await self.attach(proxy)
            entry = next(iter(proxy._entries))
            self.assertEqual(len(entry.subscribers), 2)
            queue1 = entry.subscribers[sid1].queue
            queue2 = entry.subscribers[sid2].queue
            await self.post(proxy, sid1, {"jsonrpc": "2.0", "id": 7, "method": "tools/call"})
            await self.post(proxy, sid2, {"jsonrpc": "2.0", "id": 7, "method": "tools/call"})
            self.assertEqual(len(entry.process.stdin.writes), 2)
            ids = [json.loads(data)["id"] for data in entry.process.stdin.writes]
            self.assertNotEqual(ids[0], ids[1])
            entry.process.stdout.push(json.dumps({"jsonrpc": "2.0", "id": ids[1], "result": {"who": 2}}).encode() + b"\n")
            await asyncio.sleep(0)
            await asyncio.sleep(0)
            self.assertTrue(queue1.empty())
            message = queue2.get_nowait()
            self.assertEqual(message["id"], 7)
            self.assertEqual(message["result"], {"who": 2})
            self.assertTrue(queue2.empty())
            await self.close_proxy(proxy)

        self.run_async(scenario())

    def test_server_request_response_is_first_response_wins(self):
        async def scenario():
            self.install_exec()
            proxy = StdioToSSEProxy(["fixture"])
            gen1, _, sid1 = await self.attach(proxy)
            gen2, _, sid2 = await self.attach(proxy)
            # Retain both generators for the duration of this test; otherwise Python may
            # garbage-collect an unreferenced StreamingResponse iterator and close it.
            self.assertIsNotNone(gen1)
            self.assertIsNotNone(gen2)
            entry = next(iter(proxy._entries))
            queue1 = entry.subscribers[sid1].queue
            queue2 = entry.subscribers[sid2].queue
            entry.process.stdout.push(json.dumps({
                "jsonrpc": "2.0", "id": "server-1", "method": "roots/list"
            }).encode() + b"\n")
            await asyncio.sleep(0)
            await asyncio.sleep(0)
            self.assertEqual(queue1.get_nowait()["method"], "roots/list")
            self.assertEqual(queue2.get_nowait()["method"], "roots/list")
            response = {"jsonrpc": "2.0", "id": "server-1", "result": {"roots": []}}
            self.assertEqual((await self.post(proxy, sid1, response)).status_code, 202)
            self.assertEqual((await self.post(proxy, sid2, response)).status_code, 202)
            self.assertEqual(len(entry.process.stdin.writes), 1)
            self.assertEqual(json.loads(entry.process.stdin.writes[0])["id"], "server-1")
            await self.close_proxy(proxy)

        self.run_async(scenario())

    def test_restart_invalidates_sessions_and_next_attach_respawns(self):
        async def scenario():
            self.install_exec()
            proxy = StdioToSSEProxy(["fixture"])
            _, _, old_sid = await self.attach(proxy)
            old = self.processes[0]
            result = await proxy.handle_restart(FakeRequest())
            payload = json.loads(result.body)
            self.assertEqual(payload["restarted"], True)
            self.assertEqual(payload["generation"], 1)
            self.assertTrue(old.terminated)
            self.assertEqual(proxy.sessions, {})
            response = await self.post(proxy, old_sid, {"jsonrpc": "2.0", "method": "x"})
            self.assertEqual(response.status_code, 400)
            await self.attach(proxy)
            self.assertEqual(len(self.processes), 2)
            await self.close_proxy(proxy)

        self.run_async(scenario())

    def test_eof_marks_dead_and_next_attach_recovers(self):
        async def scenario():
            self.install_exec()
            proxy = StdioToSSEProxy(["fixture"])
            _, _, sid = await self.attach(proxy)
            old = self.processes[0]
            old.stdout.eof()
            await asyncio.sleep(0)
            await asyncio.sleep(0)
            self.assertEqual(proxy.sessions, {})
            response = await self.post(proxy, sid, {"jsonrpc": "2.0", "method": "x"})
            self.assertEqual(response.status_code, 400)
            await self.attach(proxy)
            self.assertEqual(len(self.processes), 2)
            await self.close_proxy(proxy)

        self.run_async(scenario())

    def test_broken_stdin_returns_clean_error_and_respawns(self):
        async def scenario():
            self.install_exec()
            proxy = StdioToSSEProxy(["fixture"])
            _, _, sid = await self.attach(proxy)
            old = self.processes[0]
            old.stdin.failed = True
            response = await self.post(proxy, sid, {"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
            self.assertEqual(response.status_code, 503)
            self.assertNotIn(b"Traceback", response.body)
            await asyncio.sleep(0)
            await self.attach(proxy)
            self.assertEqual(len(self.processes), 2)
            await self.close_proxy(proxy)

        self.run_async(scenario())

    def test_idle_reap_and_close_clean_up_tasks(self):
        async def scenario():
            self.install_exec()
            proxy = StdioToSSEProxy(["fixture"], idle_timeout=0.02)
            await self.attach(proxy)
            await asyncio.sleep(0.05)
            self.assertTrue(self.processes[0].terminated)
            self.assertEqual(proxy._pool, {})
            await self.attach(proxy)
            entries = list(proxy._entries)
            await proxy.close()
            self.assertTrue(all(process.terminated for process in self.processes))
            # Pyodide's all_tasks() includes tasks from other event loops, so inspect
            # the current proxy's owned tasks directly rather than the global set.
            await asyncio.sleep(0)
            owned_tasks = [proxy._reaper_task]
            owned_tasks.extend(task for entry in entries
                               for task in (entry.stdout_task, entry.stderr_task,
                                            entry.wait_task, entry.cleanup_task)
                               if task is not None)
            self.assertTrue(all(task.done() for task in owned_tasks if task is not None))

        self.run_async(scenario())


if __name__ == "__main__":
    unittest.main()
