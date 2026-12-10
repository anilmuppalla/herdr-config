"""Review findings 2026-12-10 on the shared session finder (lib/agent_session.py), under the
feedback "any mod in herdr must work with the 3 agents":
  - the evals handed scripts ready-made sessions, so finding a terminal's session went untested;
  - the Codex header was matched by its exact spacing, not read as JSON;
  - a session became unreadable when its process couldn't be read (the agent exited, or lsof
    couldn't see Cursor's store), though the agents' hook had labelled it;
  - the board could take an answer from another session in the same terminal.

Passing: session() finds each agent's session from its process, and from the hook's labels
when the process can't be read; the board takes only the finished session's answer.
"""

from __future__ import annotations

import json
import os
import tempfile
import unittest
from unittest import mock

import sessions
from sessions import REPLY

import agent_session

BOARD = sessions.load("mods/my-board/store.py", "board_store_finder")

PIDS = {"claude": 101, "codex": 102, "cursor": 103}
PROGRAMS = {"claude": "/usr/local/bin/claude", "codex": "/usr/local/bin/codex", "cursor": "/Users/test/.local/bin/cursor-agent"}
APPS = {"claude": "claude-code", "codex": "codex", "cursor": "cursor"}


class SessionFinder(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = self.tmp.name
        self.found = sessions.make(self.home)
        os.makedirs(f"{self.home}/.claude/sessions")
        with open(f"{self.home}/.claude/sessions/{PIDS['claude']}.json", "w") as f:
            json.dump({"sessionId": "c1"}, f)
        self.terminals = {}  # address -> what `hc get <address> --json` prints
        self.open_files = {PIDS["codex"]: [self.found["codex"]["transcript"]], PIDS["cursor"]: [self.found["cursor"]["store"]]}
        patches = [mock.patch.object(agent_session, "HOME", self.home), mock.patch.object(agent_session, "_run", self.run_fake)]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)

    def tearDown(self):
        self.tmp.cleanup()

    def run_fake(self, cmd):
        if cmd[:2] == ["hc", "get"]:
            return json.dumps(self.terminals.get(cmd[2]))
        if cmd[0] == "lsof":
            return "".join(f"n{path}\n" for path in self.open_files.get(int(cmd[2]), []))
        return ""

    def agent_terminal(self, kind, labels=None):
        return {"foreground": {"argv": [PROGRAMS[kind]], "pid": PIDS[kind]}, "status": {"app": APPS[kind]}, "labels": labels or {}}

    def test_finds_each_agents_session_from_its_process(self):
        for kind in sessions.KINDS:
            with self.subTest(agent=kind):
                self.terminals["t"] = self.agent_terminal(kind)
                self.assertEqual(agent_session.session("t"), self.found[kind])

    def test_falls_back_to_the_hooks_labels_when_the_process_cant_be_read(self):
        for kind in sessions.KINDS:
            with self.subTest(agent=kind):
                found = self.found[kind]
                # The agent exited: the shell is in front, and only the labels are left. Cursor's
                # hook writes no transcript path.
                transcript = "" if kind == "cursor" else found["transcript"]
                self.terminals["t"] = {"foreground": {"argv": ["/bin/zsh"], "pid": 999},
                                       "labels": {"claude.session": found["id"], "claude.transcript": transcript}}
                self.assertEqual(agent_session.session("t"), found)

    def test_cursor_without_its_store_still_gives_the_transcripts_text(self):
        self.terminals["t"] = self.agent_terminal("cursor", {"claude.session": "k1", "claude.transcript": ""})
        self.open_files[PIDS["cursor"]] = []  # lsof can't see the store
        os.remove(self.found["cursor"]["store"])
        found = agent_session.session("t")
        self.assertEqual((found["kind"], found["id"], found["store"]), ("cursor", "k1", None))
        self.assertEqual(BOARD.last_answer(agent_session.events(found)), REPLY)

    def test_board_never_takes_an_answer_from_another_session(self):
        self.terminals["t"] = self.agent_terminal("claude")
        with mock.patch.object(BOARD, "set_session") as saved, mock.patch.object(BOARD.time, "sleep"):
            with self.assertRaises(KeyError):
                BOARD.store_answer("task", "t", "a-session-cleared-since", tries=2)
            saved.assert_not_called()
            BOARD.store_answer("task", "t", "c1", tries=1)
            self.assertEqual(saved.call_args.args[2]["answer"], REPLY)


if __name__ == "__main__":
    unittest.main()
