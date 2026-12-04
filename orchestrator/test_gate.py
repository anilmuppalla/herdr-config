"""Tests for gate.py, the orchestrator's permission hook.

  python3 -I orchestrator/test_gate.py
"""

import json
import os
import subprocess
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import gate  # noqa: E402


def decide(kind: str, event: dict) -> str:
    r = subprocess.run([sys.executable, "-I", os.path.join(HERE, "gate.py"), kind],
                       input=json.dumps(event), capture_output=True, text=True, check=True)
    return json.loads(r.stdout)["permission"]


class Shell(unittest.TestCase):
    def test_allowed(self):
        for c in ["board-hc spaces", "board-hc push", "board-hc card get task-1", "board-hc new task-1 --space s1",
                  'board-hc send task-1 t9 "please rebase on main"', "board-hc neon task-1 t9", 'board-hc split task-1 "a" "b"',
                  'board-hc remember "no merges (ask first); ok"', "board-hc sweep",
                  'board-hc card add "Fix the login redirect"',
                  'board-hc card adopt t9 "Fix the login redirect"']:
            self.assertTrue(gate.shell_ok(c), c)

    def test_refused(self):
        for c in ["ls", "hc ls", "board-hc", "board-hc rm x", "board-hc spaces extra", "board-hc sweep now", "./board-hc spaces",
                  "FOO=1 board-hc spaces", "board-hc get t1 && ls", "board-hc get t1; ls", "board-hc read t1 | cat",
                  "board-hc get t1 > /tmp/x", "board-hc get t1#x; ls", "board-hc get t1 #; ls", 'board-hc remember "$(id)"', "board-hc remember `id`",
                  'board-hc remember "open', "board-hc get t1\nls"]:
            self.assertFalse(gate.shell_ok(c), c)


class Read(unittest.TestCase):
    def test_paths(self):
        self.assertTrue(gate.read_ok("~/Code/research/a.md"))
        self.assertTrue(gate.read_ok(os.path.join(gate.APP, "README.md")))
        for p in ["~/.zshrc", "~/.ssh/id_rsa", "~/Code/../.ssh/id_rsa", "~/.claude/projects/x/y.jsonl"]:
            self.assertFalse(gate.read_ok(p), p)


class Hook(unittest.TestCase):
    def test_tools(self):
        self.assertEqual(decide("tool", {"tool_name": "Shell", "tool_input": {"command": "board-hc spaces"}}), "allow")
        self.assertEqual(decide("tool", {"tool_name": "Shell", "tool_input": {"command": "ls"}}), "deny")
        self.assertEqual(decide("tool", {"tool_name": "Read", "tool_input": {"file_path": os.path.expanduser("~/.zshrc")}}), "deny")
        self.assertEqual(decide("tool", {"tool_name": "Grep", "tool_input": {"pattern": "x", "file_path": os.path.expanduser("~/.ssh")}}), "deny")
        self.assertEqual(decide("tool", {"tool_name": "Grep", "tool_input": {"pattern": "x"}}), "allow")
        self.assertEqual(decide("tool", {"tool_name": "Write", "tool_input": {"file_path": os.path.expanduser("~/Code/x")}}), "deny")
        self.assertEqual(decide("mcp", {"tool_name": "slack"}), "deny")


if __name__ == "__main__":
    unittest.main()
