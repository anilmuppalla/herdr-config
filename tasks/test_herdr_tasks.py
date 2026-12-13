"""Tests for Herdr's tasks daemon, unblock, critic verify, and reconciliation."""

from __future__ import annotations

import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from typing import Any

from herdr_git import commit_and_push_main, git, main_diff, run_tree_checks
from herdr_tasks import (
    RESUME,
    ActionDispatcher,
    Store,
    Tracker,
    _live_terminal_in,
    action_reconcile,
    action_unblock,
    action_verify,
    board,
    command_for,
    terminal_cwd,
)
from herdr_workers import _split_patch_by_file, parse_critic_reply, parse_goal_reply, parse_unblock_reply


def term(
    address: str,
    state: str | None,
    *,
    turn: int = 1,
    parent: str | None = None,
    session: str = "c1",
    title: str = "Fix login",
    status_ms: int = 500,
    kind: str | None = None,
    cwd: str = "/repo",
) -> dict[str, Any]:
    status = {"app": "claude-code", "state": state} if state else None
    if status and kind:
        status["kind"] = kind
    return {
        "address": address,
        "state": "live",
        "parent": parent,
        "turn": turn,
        "status": status,
        "status_ms": status_ms,
        "cwd": cwd,
        "title": "zsh",
        "labels": {"claude.session": session, "claude.title": title, "herdr.space": "sp1"},
    }


def status_event(address: str, state: str | None = None, kind: str | None = None) -> dict[str, Any]:
    data: dict[str, Any] = {}
    if state is not None:
        st: dict[str, Any] = {"state": state}
        if kind:
            st["kind"] = kind
        data["status"] = st
    return {"method": "event", "params": {"terminal": address, "type": "status", "data": data}}


def init_test_repo(root: Path) -> Path:
    repo = root / "herdr-app"
    repo.mkdir()
    git(repo, "init", "-b", "main")
    git(repo, "config", "user.name", "Test")
    git(repo, "config", "user.email", "test@example.com")
    (repo / "README.md").write_text("hello\n", encoding="utf-8")
    git(repo, "add", "-A")
    git(repo, "commit", "-m", "init")
    return repo


class TrackerTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.store = Store(Path(self.tmp.name) / "tasks.db")
        self.terminals: dict[str, dict[str, Any]] = {}
        self.now = 1000
        self.tracker = Tracker(self.store, lambda a: self.terminals.get(a), clock=lambda: self.now)

    def tearDown(self) -> None:
        self.store.db.close()
        self.tmp.cleanup()

    def change(self, t: dict[str, Any]) -> None:
        self.terminals[t["address"]] = t
        self.tracker.event(status_event(t["address"]))

    def task(self, address: str) -> Any:
        return self.store.by_terminal(address)

    def test_new_session_becomes_a_task_when_it_starts_working(self) -> None:
        self.change(term("t1", "idle", turn=0))
        self.assertIsNone(self.task("t1"), "an agent that has done nothing is not a task")
        self.change(term("t1", "working", turn=0))
        task = self.task("t1")
        self.assertEqual((task["status"], task["title"], task["folder"], task["conversation"]), ("working", "Fix login", "/repo", "c1"))

    def test_turn_end_marks_done_and_new_work_reopens_it(self) -> None:
        self.change(term("t1", "working"))
        self.now = 2000
        self.change(term("t1", "done"))
        self.assertEqual((self.task("t1")["status"], self.task("t1")["done_at"]), ("done", 2000))
        self.change(term("t1", "idle"))  # Anil looked at it
        self.assertEqual(self.task("t1")["done_at"], 2000)
        self.change(term("t1", "working", turn=2))
        self.assertEqual((self.task("t1")["status"], self.task("t1")["done_at"]), ("working", None))
        self.assertEqual(len(self.store.recent()), 1)

    def test_blocked_needs_you(self) -> None:
        self.change(term("t1", "blocked", kind="permission"))
        task = self.task("t1")
        self.assertEqual((task["status"], task["needs_you"]), ("blocked", "Waiting on your permission"))
        self.change(term("t1", "working"))
        self.assertIsNone(self.task("t1")["needs_you"])

    def test_sub_agents_are_not_tracked(self) -> None:
        self.change(term("t2", "working", parent="t1"))
        self.assertIsNone(self.task("t2"))

    def test_closed_terminal_ends_the_task(self) -> None:
        self.change(term("t1", "working"))
        self.tracker.event({"method": "event", "params": {"terminal": "t1", "type": "finished", "data": {}}})
        self.assertEqual((self.task("t1")["status"], self.task("t1")["note"]), ("closed", "Session closed"))
        self.assertEqual(board(self.store)["tasks"], [], "a closed session leaves the board")

    def test_closing_a_finished_session_takes_it_off_the_board(self) -> None:
        self.change(term("t1", "working"))
        self.change(term("t1", "done"))
        self.tracker.event({"method": "event", "params": {"terminal": "t1", "type": "removed", "data": {}}})
        self.assertEqual(self.task("t1")["status"], "closed")
        self.assertEqual(board(self.store)["tasks"], [])

    def test_agent_exit_ends_the_task(self) -> None:
        self.change(term("t1", "working"))
        self.change(term("t1", None))
        self.assertEqual((self.task("t1")["status"], self.task("t1")["note"]), ("closed", "Agent exited"))

    def test_new_conversation_in_same_terminal_is_a_new_task(self) -> None:
        self.change(term("t1", "working", session="c1"))
        self.change(term("t1", "done", session="c1"))
        self.change(term("t1", "working", session="c2", title="Second"))
        self.assertEqual(self.task("t1")["title"], "Second")
        self.assertEqual(len(self.store.recent()), 2)
        # board() keeps only the newest row per terminal so the sidebar never shows duplicates.
        self.assertEqual(len(board(self.store)["tasks"]), 1)
        self.assertEqual(board(self.store)["tasks"][0]["title"], "Second")

    def test_cursor_session_rotation_stays_one_task(self) -> None:
        def cursor_term(state: str, session: str) -> dict[str, Any]:
            return {
                "address": "t1",
                "state": "live",
                "parent": None,
                "turn": 1,
                "status": {"app": "cursor", "state": state},
                "status_ms": 500,
                "cwd": "/repo",
                "title": "Cursor",
                "labels": {"cursor.session": session, "herdr.space": "sp1"},
            }

        self.change(cursor_term("working", "u1"))
        self.change(cursor_term("done", "u1"))
        self.change(cursor_term("working", "u2"))
        self.assertEqual(len(self.store.recent()), 1)
        self.assertEqual(self.task("t1")["conversation"], "u2")

    def test_snapshot_tracks_running_agents_and_closes_lost_ones(self) -> None:
        self.change(term("gone", "working"))
        self.change(term("gone-done", "done"))
        self.tracker.snapshot([
            term("t1", "working"),
            term("t2", "idle", status_ms=300),
            term("t3", "idle", turn=0),
            term("t4", "working", parent="t1"),
            {"address": "t5", "state": "live", "status": None, "labels": {}},
        ])
        self.assertEqual(self.task("t1")["status"], "working")
        self.assertEqual((self.task("t2")["status"], self.task("t2")["done_at"]), ("done", 300),
                         "an idle agent's done time is its last status change, not now")
        self.assertIsNone(self.task("t3"))
        self.assertIsNone(self.task("t4"))
        self.assertIsNone(self.task("t5"))
        self.assertEqual(self.task("gone")["status"], "closed")
        self.assertEqual(self.task("gone-done")["status"], "closed", "a finished session whose terminal is gone closes too")

    def test_snapshot_twice_keeps_one_task_and_its_order(self) -> None:
        snap = [term("t1", "idle", status_ms=300)]
        self.tracker.snapshot(snap)
        self.now = 9000
        self.tracker.snapshot(snap)
        self.assertEqual(len(self.store.recent()), 1)
        self.assertEqual(self.task("t1")["updated_at"], 300)

    def test_board_marks_resumable_sessions(self) -> None:
        self.change(term("t1", "working"))
        data = board(self.store)
        self.assertTrue(data["tasks"][0]["resumable"])
        self.assertFalse(data["health"]["ok"])


class DispatcherAndParsersTest(unittest.TestCase):
    def test_command_for_transitions(self) -> None:
        self.assertEqual(command_for("working", "done"), "verify")
        self.assertEqual(command_for("working", "idle"), "verify")
        self.assertEqual(command_for("done", "idle"), None)
        self.assertEqual(command_for("working", "blocked"), "unblock")
        self.assertEqual(command_for("blocked", "blocked"), None)

    def test_dispatcher_serializes_per_terminal_and_debounces(self) -> None:
        started: list[list[str]] = []

        class FakeProc:
            def __init__(self) -> None:
                self.done = False

            def poll(self) -> int | None:
                return 0 if self.done else None

        procs: list[FakeProc] = []
        now = [100.0]

        def fake_spawn(args: list[str]) -> FakeProc:
            p = FakeProc()
            if args == ["settle"]:  # every status change also starts the settle job, in its own lane
                p.done = True
                return p
            started.append(args)
            procs.append(p)
            return p

        d = ActionDispatcher(spawn=fake_spawn, clock=lambda: now[0])
        d.handle_event(status_event("t1", "working"), lambda _: None)
        d.handle_event(status_event("t1", "done"), lambda _: None)
        self.assertEqual(started, [["verify", "--terminal", "t1"]])
        # While running, a blocked event queues behind it in lane t1.
        d.handle_event(status_event("t1", "blocked", kind="question"), lambda _: None)
        self.assertEqual(len(started), 1)
        procs[0].done = True
        d.drain()
        self.assertEqual(started, [["verify", "--terminal", "t1"], ["unblock", "--terminal", "t1", "--kind", "question"]])

    def test_parsers(self) -> None:
        self.assertEqual(parse_unblock_reply("ANSWER\nUse SQLite"), {"answer": "Use SQLite", "why": ""})
        self.assertEqual(parse_unblock_reply("NO_ANSWER\nPick A or B"), {"answer": None, "why": "Pick A or B"})
        p = parse_critic_reply("PASS\nAdd task reconciler\nAll checks clean.")
        self.assertEqual(p["verdict"], "PASS")
        self.assertEqual(p["commit_title"], "Add task reconciler")
        f = parse_critic_reply("FIX\n- Missing null guard")
        self.assertEqual(f["verdict"], "FIX")
        patch = "diff --git a/a.js b/a.js\n+1\ndiff --git a/b.js b/b.js\n+2\n"
        chunks = _split_patch_by_file(patch, max_chars=35)
        self.assertEqual(len(chunks), 2)
        self.assertEqual("".join(chunks), patch)
        self.assertEqual(parse_goal_reply("READY\nAll done")["verdict"], "READY")
        self.assertEqual(parse_goal_reply("ASK_AGENT\nPlease confirm tests ran")["verdict"], "ASK_AGENT")
        self.assertEqual(parse_goal_reply("OBSOLETE\nSuperseded by main")["verdict"], "OBSOLETE")


class ActionsTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.store = Store(self.root / "tasks.db")
        self.repo = init_test_repo(self.root)

    def tearDown(self) -> None:
        self.store.db.close()
        self.tmp.cleanup()

    def test_unblock_escalates_permission_and_answers_question(self) -> None:
        self.store.create(terminal="t1", status="blocked", title="Edit config", folder=str(self.repo), agent="claude-code")
        perm = term("t1", "blocked", kind="permission", cwd=str(self.repo))
        res = action_unblock(self.store, "t1", lookup=lambda _: perm, reader=lambda *_: "question")
        self.assertTrue(res["escalated"])

        sent: list[tuple[str, str]] = []
        q_term = term("t1", "blocked", kind="question", cwd=str(self.repo))
        res2 = action_unblock(
            self.store,
            "t1",
            lookup=lambda _: q_term,
            reader=lambda *_: "Should I keep keys.json sorted?",
            sender=lambda addr, msg: sent.append((addr, msg)),
            unblocker=lambda *_: {"answer": "Yes, keep keys.json sorted.", "why": ""},
        )
        self.assertTrue(res2["answered"])
        self.assertEqual(sent, [("t1", "Yes, keep keys.json sorted.")])
        # Calling again with identical screen is skipped via fingerprint.
        res3 = action_unblock(
            self.store,
            "t1",
            lookup=lambda _: q_term,
            reader=lambda *_: "Should I keep keys.json sorted?",
            sender=lambda addr, msg: sent.append((addr, msg)),
            unblocker=lambda *_: {"answer": "Duplicate", "why": ""},
        )
        self.assertTrue(res3["skipped"])

    def test_reconcile_defers_when_agent_working_and_commits_when_idle(self) -> None:
        (self.repo / "keys.json").write_text('{"global": {}}\n', encoding="utf-8")
        working = [{"address": "t1", "state": "live", "status": "working", "cwd": str(self.repo)}]
        deferred = action_reconcile(self.store, repo=self.repo, push=False, list_terminals=lambda: working)
        self.assertEqual(deferred["main"]["status"], "deferred")

        idle = [{"address": "t1", "state": "live", "status": "done", "cwd": str(self.repo)}]
        res = action_reconcile(
            self.store,
            repo=self.repo,
            push=False,
            list_terminals=lambda: idle,
            critic_fn=lambda **_: {"verdict": "PASS", "commit_title": "Add keys.json", "summary": "Looks good.", "reviewer": "test"},
        )
        self.assertEqual(res["main"]["status"], "committed")
        self.assertFalse(main_diff(self.repo)["dirty"])
        log_out = git(self.repo, "log", "-1", "--pretty=%s").stdout.strip()
        self.assertEqual(log_out, "Add keys.json")

    def test_reconcile_catches_bad_json_and_sends_fix_on_verify(self) -> None:
        (self.repo / "broken.json").write_text("{not json\n", encoding="utf-8")
        self.store.create(terminal="t1", status="done", title="Edit json", folder=str(self.repo), agent="claude-code")
        sent: list[tuple[str, str]] = []
        res = action_verify(
            self.store,
            "t1",
            repo=self.repo,
            lookup=lambda _: term("t1", "done", cwd=str(self.repo)),
            list_terminals=lambda: [],
            reader=lambda *_: "Done editing broken.json",
            sender=lambda addr, msg: sent.append((addr, msg)),
            goal_check_fn=lambda **_: {"verdict": "READY", "message": "Goal done", "reviewer": "test"},
            push=False,
        )
        self.assertEqual(res["status"], "fix_sent")
        self.assertEqual(len(sent), 1)
        self.assertIn("broken.json", sent[0][1])

    def test_verify_checks_with_agent_before_merging_branch(self) -> None:
        wt_dir = self.repo / ".claude" / "worktrees" / "feat-check"
        wt_dir.parent.mkdir(parents=True)
        git(self.repo, "worktree", "add", "-b", "feat-check", str(wt_dir), "main")
        (wt_dir / "note.json").write_text('{"ok": true}\n', encoding="utf-8")
        git(wt_dir, "add", "-A")
        git(wt_dir, "commit", "-m", "WIP note.json")

        self.store.create(terminal="t8", status="done", title="Finish note feature", folder=str(wt_dir), agent="cursor")
        sent: list[tuple[str, str]] = []
        res = action_verify(
            self.store,
            "t8",
            repo=self.repo,
            lookup=lambda _: term("t8", "done", cwd=str(wt_dir)),
            list_terminals=lambda: [],
            reader=lambda *_: "Step 1 done, stopping here for now.",
            sender=lambda addr, msg: sent.append((addr, msg)),
            goal_check_fn=lambda **_: {"verdict": "ASK_AGENT", "message": "Step 2 still pending — confirm if done.", "reviewer": "claude"},
            push=False,
        )
        self.assertEqual(res["status"], "checking_with_agent")
        self.assertEqual(len(sent), 1)
        self.assertIn("feat-check", sent[0][1])
        # Branch must NOT have been merged while awaiting confirmation from the agent.
        self.assertFalse((self.repo / "note.json").exists())
        self.assertTrue(wt_dir.exists())
        # Same fingerprint + same terminal output hits cache instead of nagging again.
        res_cached = action_verify(
            self.store,
            "t8",
            repo=self.repo,
            lookup=lambda _: term("t8", "done", cwd=str(wt_dir)),
            list_terminals=lambda: [],
            reader=lambda *_: "Step 1 done, stopping here for now.",
            sender=lambda addr, msg: sent.append((addr, msg)),
            goal_check_fn=lambda **_: self.fail("should hit cache when screen and git are unchanged"),
            push=False,
        )
        self.assertTrue(res_cached.get("cached"))
        self.assertEqual(len(sent), 1)
        # New commit resets rounds so the agent can be checked again on fresh work.
        (wt_dir / "note.json").write_text('{"ok": true, "v": 2}\n', encoding="utf-8")
        git(wt_dir, "add", "-A")
        git(wt_dir, "commit", "-m", "Step 2 note.json")
        res_new = action_verify(
            self.store,
            "t8",
            repo=self.repo,
            lookup=lambda _: term("t8", "done", cwd=str(wt_dir)),
            list_terminals=lambda: [],
            reader=lambda *_: "Step 2 done, need anything else?",
            sender=lambda addr, msg: sent.append((addr, msg)),
            goal_check_fn=lambda **_: {"verdict": "ASK_AGENT", "message": "Confirm tests ran.", "reviewer": "claude"},
            push=False,
        )
        self.assertEqual(res_new["status"], "checking_with_agent")
        self.assertEqual(res_new["ask_rounds"], 1)
        self.assertEqual(len(sent), 2)

    def test_verify_squash_merges_worktree_branch_and_cleans_up(self) -> None:
        wt_dir = self.repo / ".claude" / "worktrees" / "feat-test"
        wt_dir.parent.mkdir(parents=True)
        git(self.repo, "worktree", "add", "-b", "feat-test", str(wt_dir), "main")
        (wt_dir / "note.json").write_text('{"ok": true}\n', encoding="utf-8")
        git(wt_dir, "add", "-A")
        git(wt_dir, "commit", "-m", "Add note.json")

        self.store.create(terminal="t9", status="done", title="Add note", folder=str(wt_dir), agent="cursor")
        res = action_verify(
            self.store,
            "t9",
            repo=self.repo,
            lookup=lambda _: term("t9", "done", cwd=str(wt_dir)),
            list_terminals=lambda: [],
            reader=lambda *_: "Finished Add note, all checks pass, ready to merge.",
            goal_check_fn=lambda **_: {"verdict": "READY", "message": "Confirmed complete.", "reviewer": "claude"},
            critic_fn=lambda **_: {"verdict": "PASS", "commit_title": "Add note.json", "summary": "Clean.", "reviewer": "claude"},
            push=False,
        )
        self.assertEqual(res["status"], "merged")
        self.assertTrue((self.repo / "note.json").is_file())
        self.assertFalse(wt_dir.exists())

    def test_reconcile_assesses_and_caches_obsolete_worktree_branch(self) -> None:
        wt_dir = self.root / "legacy-wt"
        git(self.repo, "worktree", "add", "-b", "board/old-task", str(wt_dir), "main")
        (wt_dir / "old.txt").write_text("legacy\n", encoding="utf-8")
        git(wt_dir, "add", "-A")
        git(wt_dir, "commit", "-m", "Old board change")

        calls = [0]

        def fake_goal(**_: Any) -> dict[str, Any]:
            calls[0] += 1
            return {"verdict": "OBSOLETE", "message": "Retired board feature.", "reviewer": "claude"}

        r1 = action_reconcile(self.store, repo=self.repo, push=False, list_terminals=lambda: [], goal_check_fn=fake_goal)
        self.assertEqual(r1["worktrees"][0]["status"], "obsolete")
        self.assertEqual(calls[0], 1)
        # Second reconcile uses cached assessment without calling LLM again.
        r2 = action_reconcile(self.store, repo=self.repo, push=False, list_terminals=lambda: [], goal_check_fn=fake_goal)
        self.assertEqual(r2["worktrees"][0]["status"], "obsolete")
        self.assertTrue(r2["worktrees"][0].get("cached"))
        self.assertEqual(calls[0], 1)

    def test_reconcile_handles_unrelated_history_branch_with_agent(self) -> None:
        wt_dir = self.root / "orphan-wt"
        git(self.repo, "worktree", "add", "--orphan", "-b", "teamwork/orphan", str(wt_dir))
        (wt_dir / "x.txt").write_text("orphan\n", encoding="utf-8")
        git(wt_dir, "add", "-A")
        git(wt_dir, "commit", "-m", "Orphan snapshot")

        r = action_reconcile(
            self.store,
            repo=self.repo,
            push=False,
            list_terminals=lambda: [],
            goal_check_fn=lambda **_: {"verdict": "NEEDS_USER", "message": "Orphan branch; decide to port or drop.", "reviewer": "claude"},
        )
        self.assertEqual(r["worktrees"][0]["status"], "needs_user")
        self.assertIn("no merge base", r["worktrees"][0]["why"])

    def test_run_tree_checks_refuses_symlinks(self) -> None:
        link = self.repo / "bad-link"
        os.symlink("/etc/hosts", link)
        _, failures = run_tree_checks(self.repo, ["bad-link"])
        self.assertEqual(len(failures), 1)
        self.assertIn("symlink", failures[0]["output"])

    def test_live_terminal_in_skips_shells_and_blocked_agents(self) -> None:
        terms = [
            {"address": "t1", "state": "live", "agent": "zsh", "status": None, "cwd": str(self.repo)},
            {"address": "t2", "state": "live", "agent": "claude-code", "status": "blocked", "cwd": str(self.repo)},
            {"address": "t3", "state": "live", "agent": "claude-code", "status": "working", "cwd": str(self.repo)},
            {"address": "t4", "state": "live", "agent": "claude-code", "status": "done", "cwd": str(self.repo)},
        ]
        self.assertEqual(_live_terminal_in(self.repo, terms), "t4")
        self.assertIsNone(_live_terminal_in(self.repo, terms, ignore_terminal="t4"))

    def test_hc_skill_conventions(self) -> None:
        self.assertEqual(terminal_cwd({"cwd": "/launch", "foreground": {"cwd": "/live"}}), "/live")
        self.assertEqual(terminal_cwd({"cwd": "/launch"}), "/launch")
        self.assertIn("--no-daemon", RESUME["codex"]("conv-1"))


if __name__ == "__main__":
    unittest.main()
