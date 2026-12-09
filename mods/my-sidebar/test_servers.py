"""Unit tests for servers.py."""

from __future__ import annotations

import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import servers  # noqa: E402


class TestServers(unittest.TestCase):
    def test_excludes_agent_internal_socket_and_detects_vite(self) -> None:
        terms = {
            "t1f4": {
                "pid": 42052,
                "reported": True,
                "status": {"app": "claude-code", "state": "done"},
                "foreground": {"pid": 42126, "name": "2.1.340"},
                "labels": {"claude.session": "sess-live-1"},
            },
            "t10n": {
                "pid": 1348,
                "reported": True,
                "status": {"app": "claude-code", "state": "idle"},
                "foreground": {"pid": 44315, "name": "2.1.337"},
                "labels": {},
            },
        }
        procs = {
            1: {"pid": 1, "ppid": 0, "comm": "/sbin/launchd", "args": "/sbin/launchd"},
            1221: {"pid": 1221, "ppid": 1, "comm": "herdr-core", "args": "herdr-core"},
            42052: {"pid": 42052, "ppid": 1221, "comm": "/bin/zsh", "args": "/bin/zsh -l"},
            42126: {"pid": 42126, "ppid": 42052, "comm": "claude", "args": "claude --resume x"},
            194: {"pid": 194, "ppid": 42126, "comm": "/bin/zsh", "args": "/bin/zsh -c pnpm dev"},
            214: {
                "pid": 214,
                "ppid": 194,
                "comm": "node",
                "args": "node /app/node_modules/.bin/../vite/bin/vite.js dev --port 5187",
            },
            236: {
                "pid": 236,
                "ppid": 214,
                "comm": "workerd",
                "args": "/app/node_modules/workerd serve",
            },
            1348: {"pid": 1348, "ppid": 1221, "comm": "/bin/zsh", "args": "/bin/zsh -l"},
            44315: {"pid": 44315, "ppid": 1348, "comm": "claude", "args": "claude"},
        }
        listeners = [
            {"pid": 42126, "cmd": "2.1.340", "ports": [58090]},
            {"pid": 44315, "cmd": "2.1.337", "ports": [54743]},
            {"pid": 214, "cmd": "node", "ports": [9232, 62554, 62555, 5187]},
            {"pid": 236, "cmd": "workerd", "ports": [62556, 62557]},
        ]

        found = servers.match_servers(terms, procs, listeners)
        self.assertEqual(list(found.keys()), ["t1f4"])
        self.assertEqual(len(found["t1f4"]), 1)
        self.assertEqual(found["t1f4"][0]["port"], 5187)
        self.assertEqual(found["t1f4"][0]["name"], "vite")
        self.assertEqual(found["t1f4"][0]["pid"], 214)

    def test_multiple_servers_and_port_ranking(self) -> None:
        terms = {
            "t1dt": {
                "pid": 18741,
                "reported": True,
                "status": {"app": "cursor", "state": "done"},
                "foreground": {"pid": 18848, "name": "node"},
                "labels": {},
            },
        }
        procs = {
            18741: {"pid": 18741, "ppid": 1221, "comm": "/bin/zsh", "args": "/bin/zsh -l"},
            18848: {"pid": 18848, "ppid": 18741, "comm": "cursor-agent", "args": "/bin/cursor-agent"},
            48630: {"pid": 48630, "ppid": 18848, "comm": "node", "args": "node /app/vite/bin/vite.js dev"},
            48642: {"pid": 48642, "ppid": 48630, "comm": "workerd", "args": "workerd serve"},
            53933: {"pid": 53933, "ppid": 18848, "comm": "node", "args": "node scripts/hc-bridge.mjs"},
        }
        listeners = [
            {"pid": 48630, "cmd": "node", "ports": [59492, 5173, 9230, 59489]},
            {"pid": 48642, "cmd": "workerd", "ports": [59499, 59500]},
            {"pid": 53933, "cmd": "node", "ports": [5179]},
        ]

        found = servers.match_servers(terms, procs, listeners)
        self.assertEqual([s["port"] for s in found["t1dt"]], [5173, 5179])
        self.assertEqual([s["name"] for s in found["t1dt"]], ["vite", "hc-bridge.mjs"])

    def test_detached_claude_task_matched_only_for_live_session(self) -> None:
        terms = {
            "t1": {
                "pid": 100,
                "reported": True,
                "status": {"app": "claude-code", "state": "idle"},
                "foreground": {"pid": 101, "name": "claude"},
                "labels": {"claude.session": "aaaa1111-2222-3333-4444-555566667777"},
            }
        }
        procs = {
            1: {"pid": 1, "ppid": 0, "comm": "/sbin/launchd", "args": "/sbin/launchd"},
            500: {"pid": 500, "ppid": 1, "comm": "python3", "args": "python3 -m http.server 8000"},
            600: {"pid": 600, "ppid": 1, "comm": "node", "args": "node vite.js dev --port 5180"},
        }
        listeners = [
            {"pid": 500, "cmd": "python3", "ports": [8000]},
            {"pid": 600, "cmd": "node", "ports": [5180]},
        ]
        detached_fds = {
            500: ["/private/tmp/claude-502/-Users-a/aaaa1111-2222-3333-4444-555566667777/tasks/b1.output"],
            600: ["/private/tmp/claude-502/-Users-a/dead9999-0000-0000-0000-000000000000/tasks/b2.output"],
        }

        found = servers.match_servers(terms, procs, listeners, detached_fds)
        self.assertEqual(list(found.keys()), ["t1"])
        self.assertEqual(found["t1"][0]["port"], 8000)
        self.assertEqual(found["t1"][0]["name"], "http.server")

    def test_non_agent_shell_running_foreground_server(self) -> None:
        terms = {
            "t_shell": {
                "pid": 200,
                "reported": False,
                "status": None,
                "foreground": {"pid": 201, "name": "node"},
                "labels": {},
            }
        }
        procs = {
            200: {"pid": 200, "ppid": 1221, "comm": "/bin/zsh", "args": "/bin/zsh -l"},
            201: {"pid": 201, "ppid": 200, "comm": "node", "args": "node server.js"},
        }
        listeners = [{"pid": 201, "cmd": "node", "ports": [3000]}]

        found = servers.match_servers(terms, procs, listeners)
        self.assertEqual(found["t_shell"][0]["port"], 3000)
        self.assertEqual(found["t_shell"][0]["name"], "server.js")

    def test_ephemeral_only_server_still_detected(self) -> None:
        self.assertEqual(servers.pick_primary_port([54321, 55000], "node test.js"), 54321)

    def test_parse_lsof_listeners(self) -> None:
        sample = "\n".join([
            "p214",
            "cnode",
            "n127.0.0.1:9232",
            "n[::1]:5187",
            "n*:5187",
            "p999",
            "cempty",
        ])
        parsed = servers.parse_lsof_listeners(sample)
        self.assertEqual(parsed, [{"pid": 214, "cmd": "node", "ports": [9232, 5187]}])


if __name__ == "__main__":
    unittest.main()
