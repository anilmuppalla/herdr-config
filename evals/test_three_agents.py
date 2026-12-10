"""Feedback 2026-12-10: "I switch between the 3 coding agents very frequently, which means any
mod in herdr must work with the 3 agents." And: "the OPE-54 cursor session - PR view does not
show the new set of PRs in the side panel" (my-prs scanned only Claude terminals).

Passing: every mod script that reads a session gets the same answer from a Claude, a Codex and
a Cursor session telling the same story (see sessions.py).
"""

from __future__ import annotations

import tempfile
import unittest

import sessions
from sessions import KINDS, PR, PROMPT, REPLY, SPEC

import agent_session

PRS = sessions.load("mods/my-prs/scan.py", "prs_scan")
SOURCES = sessions.load("mods/my-sources/scan.py", "sources_scan")
BOARD = sessions.load("mods/my-board/store.py", "board_store")
REPLIES = sessions.load("mods/my-md-view/replies.py", "md_replies")


class ThreeAgents(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.found = sessions.make(cls.tmp.name)

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def test_session_reader_sees_prompt_command_result_and_reply(self):
        for kind, found in self.found.items():
            with self.subTest(agent=kind):
                # Progress notes (final: False) are kept but marked; the rest is the story.
                events = [e for e in agent_session.events(found) if e.get("final", True)]
                types = [(e["role"], e["type"]) for e in events]
                self.assertEqual(types, [("user", "text"), ("assistant", "tool_call"), ("tool", "tool_result"), ("assistant", "text")])
                self.assertEqual(events[0]["text"], PROMPT)
                self.assertIn("gh pr create", events[1]["command"])
                self.assertIn(PR, events[2]["output"])

    def test_prs_panel_lists_the_pr_the_agent_created(self):
        for kind, found in self.found.items():
            with self.subTest(agent=kind):
                created, _ = PRS.scan(agent_session.events(found))
                self.assertEqual(created, [PR])

    def test_sources_panel_lists_the_spec_link_and_leaves_prs_out(self):
        for kind, found in self.found.items():
            with self.subTest(agent=kind):
                links, _ = SOURCES.scan(agent_session.events(found))
                urls = [link[0] for link in links]
                self.assertIn(SPEC, urls)
                self.assertNotIn(PR, urls)

    def test_board_stores_the_agents_last_answer(self):
        for kind, found in self.found.items():
            with self.subTest(agent=kind):
                self.assertEqual(BOARD.last_answer(agent_session.events(found)), REPLY)

    def test_reply_viewer_shows_the_reply_under_its_prompt(self):
        for kind, found in self.found.items():
            with self.subTest(agent=kind):
                out = REPLIES.replies(found["transcript"], found["store"])
                self.assertEqual(out, [{"question": PROMPT, "text": REPLY}])


if __name__ == "__main__":
    unittest.main()
