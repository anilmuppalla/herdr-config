"""Feedback 2026-12-12: auto-settle ran in the sidebar, so it stopped whenever Herdr was closed
("thats bad design"), and settled state lived only in one Herdr window. Anil: "herdr-task should
be doing the auto-settle, perhaps a different task".

Passing: `herdr-task settle` (tasks/herdr_settle.py) keeps T3Code's rules on herdr-core's own
terminals, so they hold with the app closed. A thread is a Herdr tab: the terminals labeled
herdr.tab=<id>. Settled means every one of them carries herdr.settled=<ms>.
  - A tab with an agent and no agent activity for 7 days settles, unless an agent is working,
    blocked, or finished unseen, or another program runs in it. Shell-only tabs never do: core
    has no activity time for them.
  - New agent activity after settling un-settles it (T3: "any new message reactivates it").
  - A tab only partly labeled (a terminal joined it) is active, and its stray labels go.
  - The daemon runs the job on a timer and on every status change.
"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "tasks"))

import herdr_settle  # noqa: E402
from herdr_settle import SETTLED, plan  # noqa: E402

DAY = 86_400_000
NOW = 1_800_000_000_000


def agent(address, tab, state="idle", at=NOW - 8 * DAY, turn=3, seen=None, labels=None):
    return {
        "address": address, "state": "live", "reported": True, "turn": turn,
        "status": {"app": "claude-code", "state": state}, "status_ms": at, "created_ms": at - DAY,
        "foreground": {"name": "node"},
        "labels": {"herdr.tab": tab, "herdr.seen": str(turn if seen is None else seen), **(labels or {})},
    }


def shell(address, tab, name="zsh", created=NOW - 30 * DAY, labels=None):
    return {
        "address": address, "state": "live", "reported": False, "turn": None, "status": None,
        "status_ms": None, "created_ms": created, "foreground": {"name": name},
        "labels": {"herdr.tab": tab, **(labels or {})},
    }


class AutoSettle(unittest.TestCase):
    def test_quiet_agent_tab_settles_every_terminal(self):
        ts = [agent("t1", "A"), shell("t2", "A")]
        self.assertEqual(plan(ts, NOW), [("t1", str(NOW)), ("t2", str(NOW))])

    def test_recent_activity_stays(self):
        self.assertEqual(plan([agent("t1", "A", at=NOW - 6 * DAY)], NOW), [])

    def test_working_blocked_or_unseen_done_stays(self):
        for t in (agent("t1", "A", "working"), agent("t1", "A", "blocked"), agent("t1", "A", "done", turn=4, seen=3)):
            with self.subTest(state=t["status"]["state"]):
                self.assertEqual(plan([t], NOW), [])
        self.assertEqual(plan([agent("t1", "A", "done", turn=4, seen=4)], NOW), [("t1", str(NOW))], "seen done is quiet")

    def test_a_running_program_keeps_the_tab(self):
        self.assertEqual(plan([agent("t1", "A"), shell("t2", "A", name="vite")], NOW), [])

    def test_shell_only_tabs_never_auto_settle(self):
        self.assertEqual(plan([shell("t1", "A")], NOW), [])

    def test_terminals_outside_herdr_tabs_are_left_alone(self):
        t = agent("t1", "A")
        del t["labels"]["herdr.tab"]
        self.assertEqual(plan([t], NOW), [])

    def test_settled_tab_with_nothing_new_is_left_alone(self):
        s = {SETTLED: str(NOW - DAY)}
        self.assertEqual(plan([agent("t1", "A", labels=s), shell("t2", "A", labels=s)], NOW), [])

    def test_new_activity_after_settling_unsettles(self):
        s = {SETTLED: str(NOW - DAY)}
        ts = [agent("t1", "A", "working", at=NOW - 60_000, labels=s), shell("t2", "A", labels=s)]
        self.assertEqual(plan(ts, NOW), [("t1", ""), ("t2", "")])

    def test_partly_labeled_tab_is_active_and_loses_stray_labels(self):
        ts = [agent("t1", "A", at=NOW - DAY, labels={SETTLED: str(NOW - DAY)}), shell("t2", "A")]
        self.assertEqual(plan(ts, NOW), [("t1", "")])

    def test_run_writes_labels_through_hc_and_settles_once(self):
        live = {t["address"]: t for t in (agent("t1", "A"), agent("t9", "B", at=NOW - DAY))}
        writes = []

        def label(address, value):
            writes.append((address, value))
            live[address]["labels"][SETTLED] = value

        herdr_settle.run(lambda: list(live.values()), label, now=NOW)
        herdr_settle.run(lambda: list(live.values()), label, now=NOW)
        self.assertEqual(writes, [("t1", str(NOW))])


class Daemon(unittest.TestCase):
    def test_daemon_starts_the_settle_job_on_status_changes(self):
        import herdr_tasks

        started = []
        d = herdr_tasks.ActionDispatcher(spawn=lambda args: started.append(args))
        d.handle_event({"params": {"terminal": "t1", "type": "status", "data": {"status": {"app": "claude-code", "state": "working"}}}}, lambda _a: None)
        self.assertIn(["settle"], started)

    def test_settle_is_its_own_command(self):
        import herdr_tasks

        calls = []
        orig = herdr_settle.main_run
        herdr_settle.main_run = lambda: calls.append(True) or {"settled": [], "unsettled": []}
        try:
            herdr_tasks.main(["settle", "--quiet"])
        finally:
            herdr_settle.main_run = orig
        self.assertEqual(calls, [True])


class ReviewFindings(unittest.TestCase):
    """Review 2026-12-12 (Codex) on the first build."""

    def test_same_tab_id_on_two_machines_are_two_tabs(self):
        ts = [agent("t1", "A"), agent("devbox/t1", "A", "working", at=NOW - 1000)]
        self.assertEqual(plan(ts, NOW), [("t1", str(NOW))])

    def test_activity_that_ended_before_the_scan_still_unsettles(self):
        s = {SETTLED: str(NOW - DAY)}
        self.assertEqual(plan([agent("t1", "A", "idle", at=NOW - 60_000, labels=s)], NOW), [("t1", "")])

    def test_unsettle_restarts_the_seven_days(self):
        u = {herdr_settle.UNSETTLED: str(NOW - DAY)}
        self.assertEqual(plan([agent("t1", "A", labels=u)], NOW), [])
        self.assertEqual(plan([agent("t1", "A", labels=u)], NOW + 7 * DAY), [("t1", str(NOW + 7 * DAY))])

    def test_events_inside_the_debounce_get_one_more_scan(self):
        import herdr_tasks

        started, now = [], [100.0]
        d = herdr_tasks.ActionDispatcher(spawn=lambda args: started.append(args), clock=lambda: now[0])
        d.settle()
        d.settle()
        self.assertEqual(started, [["settle"]])
        now[0] += herdr_tasks.DEBOUNCE_SEC + 1
        d.drain()
        self.assertEqual(started, [["settle"], ["settle"]])
        d.drain()
        self.assertEqual(len(started), 2, "once")


if __name__ == "__main__":
    unittest.main()
