"""Feedback 2026-12-10: "I don't think the mods are reliable to work seamless across the 3
coding agents" and "most of the mods should be code that can be debugged". Each mod had its
own way to find an agent's session and its own test of which agent ran, and each covered a
different set of agents.

Passing: no mod or task script reads an agent's session files itself (lib/agent_session.py
does, for all three), and no code singles out one agent without naming the other two nearby.
A line that rightly names one agent goes in ALLOWED with the reason, a whole file in
ALLOWED_FILES.
"""

from __future__ import annotations

import os
import re
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
HELPER = "lib/agent_session.py"

# Where Claude Code, Codex and Cursor keep sessions. Only HELPER may read these.
SESSION_FILES = re.compile(r"\.claude/(sessions|projects)|\.cursor/(chats|projects)|agent-transcripts|\.codex/sessions|rollout-")
# (file, text on the line): why a line there may name where an agent keeps sessions.
SESSION_ALLOWED = {
    ("mods/my-reopen/reopen.js", 'path.includes("/rollout-")'): "tells which agent wrote the hook's label from its path; opens no file",
}
# Code that names one agent's app or program.
ONE_AGENT = re.compile(r"""["'](claude-code|claude|codex|cursor|cursor-agent)["']""")
AGENTS = (re.compile(r"claude", re.I), re.compile(r"codex", re.I), re.compile(r"cursor", re.I))
NEARBY = 3  # lines either side that must name the other agents

# (file, text on the line): why a line there may name one agent.
ALLOWED = {
    ("mods/my-board/main.js", 'tint: key === "cursor"'): "Cursor's icon is one color; the others are pictures",
    ("mods/my-board/main.js", 'this.agent = "claude"'): "the agent picker starts on Claude; Codex and Cursor can be picked",
    ("mods/my-board/main.js", '?? "claude"'): "cards made before the agent picker were all Claude",
    ("mods/my-board/main.js", '?? ["claude"]'): "cards made before the agent picker were all Claude",
    ("mods/my-board/route.py", '["claude", "-p"'): "routing a card is one model call, not the card's agent",
    ("mods/my-reopen/reopen.js", 'e.agent ?? "claude"'): "tabs saved before the agent was recorded were all Claude",
    ("mods/my-sidebar/servers.py", '"cursor-agent" in args'): "cursor-agent runs as node, so its name is only in its arguments",
    ("mods/my-schedules/main.js", '"cursor"'): "Cursor automations live on cursor.com; nothing on this machine to read",
    ("mods/my-schedules/scan.py", '"codex": codex_tasks()'): "Cursor automations live on cursor.com; nothing on this machine to read",
    ("tasks/herdr_tasks.py", 'info["agent"] != "cursor"'): "Cursor changes its session id every turn (said in the code above it)",
}
# file: why the whole file may name one agent.
ALLOWED_FILES = {
    HELPER: "the shared helper reads each agent's own format",
    "tasks/herdr_workers.py": "picks which model reviews or unblocks work, not which agent is running",
}


def code_files():
    for top in ("mods", "tasks", "lib"):
        for folder, dirs, files in os.walk(os.path.join(ROOT, top)):
            rel = os.path.relpath(folder, ROOT)
            parts = rel.split(os.sep)
            if top == "mods" and len(parts) > 1 and not (parts[1].startswith("my-") or parts[1] in ("claude-worktree", "spaces-pr")):
                continue
            dirs[:] = [d for d in dirs if d not in ("__pycache__", "node_modules")]
            for name in files:
                if name.endswith((".js", ".py", ".mjs")) and ".bak-" not in name and not name.endswith(".d.ts"):
                    yield os.path.join(rel, name)


def lines(path):
    with open(os.path.join(ROOT, path), errors="replace") as f:
        return f.read().splitlines()


def is_test(path):
    name = os.path.basename(path)
    return name.startswith("test_") or name.endswith((".test.js", ".test.mjs"))


class AgentCodeInOnePlace(unittest.TestCase):
    def test_only_the_shared_helper_reads_agent_session_files(self):
        found = [f"{path}:{n}: {text.strip()}" for path in code_files() if path != HELPER and not is_test(path)
                 for n, text in enumerate(lines(path), 1) if SESSION_FILES.search(text)
                 and not any(file == path and part in text for file, part in SESSION_ALLOWED)]
        self.assertEqual(found, [], "find sessions through lib/agent_session.py instead")

    def test_no_code_singles_out_one_agent(self):
        found = []
        for path in code_files():
            if is_test(path) or path in ALLOWED_FILES:
                continue
            text = lines(path)
            for n, line in enumerate(text, 1):
                if not ONE_AGENT.search(line) or any(file == path and part in line for file, part in ALLOWED):
                    continue
                around = "\n".join(text[max(0, n - 1 - NEARBY):n + NEARBY])
                if not all(agent.search(around) for agent in AGENTS):
                    found.append(f"{path}:{n}: {line.strip()}")
        self.assertEqual(found, [], "handle Claude, Codex and Cursor alike, or add the line to ALLOWED with a reason")


if __name__ == "__main__":
    unittest.main()
