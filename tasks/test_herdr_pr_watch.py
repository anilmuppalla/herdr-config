"""Unit tests for Herdr's PR CI & review watcher."""

from __future__ import annotations

import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from herdr_pr_watch import (
    MAX_ROUNDS_PER_SHA,
    action_pr_watch,
    build_agent_message,
    clean_review_body,
    extract_failed_log_snippet,
    get_pr_watch,
    parse_github_repo,
    parse_pr_evaluation,
    pr_watch_status,
    reset_pr_watch,
    set_pr_watch_paused,
)
from herdr_tasks import Store, board


def _make_pr_payload(
    *,
    number: int = 71687,
    state: str = "OPEN",
    is_draft: bool = False,
    head_sha: str = "7e946ff6d3cdeca8a9df7c51c05ed08c4e6ec399",
    mergeable: str = "MERGEABLE",
    merge_state: str = "CLEAN",
    author: str = "anilmuppalla",
    committed_date: str | None = None,
    contexts: list[dict[str, Any]] | None = None,
    reviews: list[dict[str, Any]] | None = None,
    threads: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    if committed_date is None:
        committed_date = (datetime.now(timezone.utc) - timedelta(minutes=10)).isoformat()
    return {
        "number": number,
        "title": "feat(create): open model selector for MIDI attachments (OPE-54)",
        "url": f"https://github.com/suno-ai/glockenspiel/pull/{number}",
        "state": state,
        "isDraft": is_draft,
        "headRefName": "anil/feat/ope-54-midi-model-selector",
        "headRefOid": head_sha,
        "baseRefName": "main",
        "mergeable": mergeable,
        "mergeStateStatus": merge_state,
        "reviewDecision": "REVIEW_REQUIRED",
        "author": {"login": author},
        "commits": {
            "nodes": [
                {
                    "commit": {
                        "oid": head_sha,
                        "committedDate": committed_date,
                        "statusCheckRollup": {
                            "state": "PENDING",
                            "contexts": {"nodes": contexts if contexts is not None else []},
                        },
                    }
                }
            ]
        },
        "reviews": {"nodes": reviews or []},
        "reviewThreads": {"nodes": threads or []},
    }


def _check_run(
    name: str,
    *,
    status: str = "COMPLETED",
    conclusion: str = "SUCCESS",
    db_id: int = 100,
    run_id: int = 500,
    workflow: str = "CI",
) -> dict[str, Any]:
    return {
        "__typename": "CheckRun",
        "databaseId": db_id,
        "name": name,
        "status": status,
        "conclusion": conclusion,
        "detailsUrl": f"https://github.com/suno-ai/glockenspiel/actions/runs/{run_id}/job/{db_id}",
        "title": "",
        "summary": "",
        "checkSuite": {"workflowRun": {"databaseId": run_id, "workflow": {"name": workflow}}},
    }


def _status_ctx(context: str, state: str = "SUCCESS", description: str = "") -> dict[str, Any]:
    return {
        "__typename": "StatusContext",
        "context": context,
        "state": state,
        "description": description,
        "targetUrl": f"https://example.com/{context}",
    }


def _thread(
    tid: str,
    *,
    author: str = "cursor",
    body: str = "### Bug\n\nFix this bug.",
    path: str = "src/app.ts",
    line: int = 42,
    resolved: bool = False,
    outdated: bool = False,
    reply_author: str | None = None,
) -> dict[str, Any]:
    comments = [{"id": f"{tid}-c1", "body": body, "createdAt": "2026-12-09T22:30:00Z", "author": {"login": author}}]
    if reply_author:
        comments.append(
            {"id": f"{tid}-c2", "body": "Handled", "createdAt": "2026-12-09T22:35:00Z", "author": {"login": reply_author}}
        )
    return {
        "id": tid,
        "isResolved": resolved,
        "isOutdated": outdated,
        "path": path,
        "line": line,
        "originalLine": line,
        "comments": {"nodes": comments},
    }


class PrWatchHelpersTest(unittest.TestCase):
    def test_parse_github_repo(self) -> None:
        self.assertEqual(parse_github_repo("git@github.com:suno-ai/glockenspiel.git"), "suno-ai/glockenspiel")
        self.assertEqual(parse_github_repo("https://github.com/suno-ai/glockenspiel.git"), "suno-ai/glockenspiel")
        self.assertEqual(parse_github_repo("ssh://git@github.com/owner/repo"), "owner/repo")
        self.assertIsNone(parse_github_repo("git@gitlab.com:owner/repo.git"))
        self.assertIsNone(parse_github_repo(""))

    def test_clean_review_body_strips_bot_chrome(self) -> None:
        raw = (
            "### Remount resets chosen MIDI model\n\n"
            "**Medium Severity**\n\n"
            "<!-- DESCRIPTION START -->\n"
            "State lives in a ref.\n"
            "<!-- DESCRIPTION END -->\n"
            "<div><a href='https://cursor.com/open'><img src='x'/></a></div>\n"
            "<sup>Reviewed by Cursor Bugbot</sup>\n"
        )
        cleaned = clean_review_body(raw)
        self.assertIn("Remount resets chosen MIDI model", cleaned)
        self.assertIn("State lives in a ref.", cleaned)
        self.assertNotIn("DESCRIPTION START", cleaned)
        self.assertNotIn("Reviewed by Cursor Bugbot", cleaned)
        self.assertNotIn("<div", cleaned)

    def test_extract_failed_log_snippet(self) -> None:
        raw = (
            "job\tstep\t2026-12-09T22:25:35.123456Z \x1b[31mError: TS2322 type mismatch\x1b[0m\n"
            "job\tstep\t2026-12-09T22:25:36.000000Z   at src/foo.ts:12\n"
        )
        snippet = extract_failed_log_snippet(raw)
        self.assertIn("Error: TS2322 type mismatch", snippet)
        self.assertNotIn("2026-12-09T", snippet)
        self.assertNotIn("\x1b[", snippet)

    def test_parse_pr_evaluation_dedups_reruns_and_filters_threads(self) -> None:
        pr = _make_pr_payload(
            mergeable="CONFLICTING",
            merge_state="DIRTY",
            contexts=[
                _check_run("typecheck", conclusion="FAILURE", db_id=100),
                _check_run("typecheck", conclusion="SUCCESS", db_id=200),  # newer rerun passed
                _check_run("unit-tests", conclusion="FAILURE", db_id=150),
                _status_ctx("Vercel – app", "PENDING"),
            ],
            reviews=[
                {"id": "r1", "state": "CHANGES_REQUESTED", "body": "Fix edge case", "author": {"login": "alice"}},
                {"id": "r2", "state": "APPROVED", "body": "LGTM", "author": {"login": "alice"}},
                {"id": "r3", "state": "CHANGES_REQUESTED", "body": "Please rename", "author": {"login": "bob"}},
            ],
            threads=[
                _thread("th1", author="cursor", body="Bug 1"),
                _thread("th2", author="cursor", body="Bug 2", resolved=True),
                _thread("th3", author="suno-talos", body="Old bug", outdated=True),
                _thread("th4", author="suno-talos", body="Replied bug", reply_author="anilmuppalla"),
            ],
        )
        ev = parse_pr_evaluation(pr, watch_reviews=True)
        self.assertTrue(ev["has_conflict"])
        self.assertEqual([c["short_name"] for c in ev["failed_checks"]], ["unit-tests"])
        self.assertEqual([c["short_name"] for c in ev["passed_checks"]], ["typecheck"])
        self.assertEqual([t["id"] for t in ev["actionable_threads"]], ["th1"])
        self.assertEqual([r["author"] for r in ev["changes_requested"]], ["bob"])
        self.assertFalse(ev["is_green"])
        self.assertTrue(ev["issue_fingerprint"])

        # With watch_reviews=False, threads and CHANGES_REQUESTED are excluded.
        ev_ci = parse_pr_evaluation(pr, watch_reviews=False)
        self.assertEqual(ev_ci["actionable_threads"], [])
        self.assertEqual(ev_ci["changes_requested"], [])

    def test_new_commit_with_zero_checks_is_not_falsely_green(self) -> None:
        fresh = datetime.now(timezone.utc).isoformat()
        pr = _make_pr_payload(contexts=[], committed_date=fresh)
        ev = parse_pr_evaluation(pr)
        self.assertTrue(ev["checks_starting"])
        self.assertFalse(ev["is_green"])


class PrWatchLoopTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.wt = self.root / "wt"
        self.wt.mkdir()
        self.store = Store(self.root / "tasks.db")
        self.now = 1_700_000_000_000

    def tearDown(self) -> None:
        self.store.db.close()
        self.tmp.cleanup()

    def _run_pass(
        self,
        *,
        term_state: str = "done",
        pr_payload: dict[str, Any],
        local_head: str | None = None,
        sent: list[tuple[str, str]],
        dry_run: bool = False,
        force: bool = False,
        watch_drafts: bool = False,
        log_text: str = "FAIL src/test.ts\nAssertionError: expected 1 to equal 2",
    ) -> dict[str, Any]:
        head = local_head or pr_payload["headRefOid"]
        term = {
            "address": "t1g1",
            "agent": "cursor",
            "cwd": str(self.wt),
            "state": "live",
            "status": term_state,
            "turn": 4,
        }
        term_detail = {
            "address": "t1g1",
            "state": "live",
            "parent": None,
            "cwd": str(self.wt),
            "status": {"app": "cursor", "state": term_state},
        }
        return action_pr_watch(
            self.store,
            dry_run=dry_run,
            force=force,
            watch_drafts=watch_drafts,
            list_terminals=lambda: [term],
            lookup_terminal=lambda a: term_detail if a == "t1g1" else None,
            sender=lambda addr, msg: sent.append((addr, msg)),
            inspect_git=lambda _: {
                "worktree": str(self.wt),
                "branch": pr_payload["headRefName"],
                "repo": "suno-ai/glockenspiel",
                "head_sha": head,
                "upstream": "origin/" + pr_payload["headRefName"],
            },
            find_pr_fn=lambda repo, br: {
                "number": pr_payload["number"],
                "url": pr_payload["url"],
                "title": pr_payload["title"],
                "state": pr_payload["state"],
                "isDraft": pr_payload["isDraft"],
                "headRefName": pr_payload["headRefName"],
                "headRefOid": pr_payload["headRefOid"],
                "baseRefName": pr_payload["baseRefName"],
            },
            fetch_pr_fn=lambda repo, num: pr_payload,
            fetch_log_fn=lambda repo, chk: log_text,
            clock=lambda: self.now,
        )

    def test_full_loop_notify_dedup_push_and_green(self) -> None:
        self.store.create(terminal="t1g1", status="done", title="OPE-54", folder=str(self.wt), agent="cursor")
        sent: list[tuple[str, str]] = []

        failing_pr = _make_pr_payload(
            head_sha="aaaa1111",
            mergeable="CONFLICTING",
            merge_state="DIRTY",
            contexts=[_check_run("unit-tests", conclusion="FAILURE", db_id=101)],
            threads=[_thread("th1", author="cursor", body="### Bug\nFix restore")],
        )

        # 1. Busy agent -> defers without sending.
        r_busy = self._run_pass(term_state="working", pr_payload=failing_pr, sent=sent)
        self.assertEqual(r_busy["results"][0]["action"], "deferred_busy")
        self.assertEqual(len(sent), 0)

        # 2. Agent finishes -> notifies with conflict + CI log + Bugbot thread.
        r1 = self._run_pass(term_state="done", pr_payload=failing_pr, sent=sent)
        self.assertEqual(r1["results"][0]["action"], "notified")
        self.assertEqual(len(sent), 1)
        self.assertIn("Merge conflict", sent[0][1])
        self.assertIn("unit-tests", sent[0][1])
        self.assertIn("AssertionError", sent[0][1])
        self.assertIn("Fix restore", sent[0][1])

        # 3. Same SHA & same issues on next tick -> deduped, zero spam.
        self.now += 60_000
        r2 = self._run_pass(term_state="done", pr_payload=failing_pr, sent=sent)
        self.assertEqual(r2["results"][0]["action"], "deduped")
        self.assertEqual(len(sent), 1)

        # 4. Agent pushes new SHA with checks still running -> pending, no message.
        pending_pr = _make_pr_payload(
            head_sha="bbbb2222",
            mergeable="MERGEABLE",
            merge_state="CLEAN",
            contexts=[_check_run("unit-tests", status="IN_PROGRESS", conclusion="", db_id=201)],
        )
        self.now += 60_000
        r3 = self._run_pass(term_state="done", pr_payload=pending_pr, sent=sent)
        self.assertEqual(r3["results"][0]["action"], "pending")
        self.assertEqual(len(sent), 1)

        # 5. New SHA fails a different check -> resets per-SHA round & notifies round 2!
        failing_pr2 = _make_pr_payload(
            head_sha="bbbb2222",
            mergeable="MERGEABLE",
            merge_state="CLEAN",
            contexts=[_check_run("lint", conclusion="FAILURE", db_id=202)],
        )
        self.now += 60_000
        r4 = self._run_pass(term_state="done", pr_payload=failing_pr2, sent=sent)
        self.assertEqual(r4["results"][0]["action"], "notified")
        self.assertEqual(r4["results"][0]["round"], 2)
        self.assertEqual(len(sent), 2)

        # 6. Agent pushes third SHA and everything passes -> green, no spam!
        green_pr = _make_pr_payload(
            head_sha="cccc3333",
            mergeable="MERGEABLE",
            merge_state="CLEAN",
            contexts=[_check_run("unit-tests", conclusion="SUCCESS", db_id=301), _check_run("lint", conclusion="SUCCESS", db_id=302)],
        )
        self.now += 60_000
        r5 = self._run_pass(term_state="done", pr_payload=green_pr, sent=sent)
        self.assertEqual(r5["results"][0]["action"], "green")
        self.assertEqual(len(sent), 2)

        row = get_pr_watch(self.store, "71687")
        self.assertIsNotNone(row)
        self.assertEqual(row["state"], "green")
        self.assertEqual(row["total_rounds"], 2)

        # board() exposes pr_watches for the sidebar.
        b = board(self.store)
        self.assertEqual(len(b["pr_watches"]), 1)
        self.assertEqual(b["pr_watches"][0]["state"], "green")
        self.assertTrue(b["pr_watch_enabled"])

    def test_waits_for_non_preview_ci_when_only_review_findings_exist(self) -> None:
        sent: list[tuple[str, str]] = []
        pr_ci_running = _make_pr_payload(
            contexts=[_check_run("unit-tests", status="IN_PROGRESS", conclusion="")],
            threads=[_thread("th1", author="cursor", body="Minor bug")],
        )
        r1 = self._run_pass(pr_payload=pr_ci_running, sent=sent)
        self.assertEqual(r1["results"][0]["action"], "waiting_ci")
        self.assertEqual(len(sent), 0)

        # Once only Vercel preview deploy is pending, notify immediately with review findings.
        pr_only_vercel = _make_pr_payload(
            contexts=[
                _check_run("unit-tests", conclusion="SUCCESS"),
                _status_ctx("Vercel – app", "PENDING"),
            ],
            threads=[_thread("th1", author="cursor", body="Minor bug")],
        )
        r2 = self._run_pass(pr_payload=pr_only_vercel, sent=sent)
        self.assertEqual(r2["results"][0]["action"], "notified")
        self.assertEqual(len(sent), 1)

    def test_pause_resume_draft_and_escalation(self) -> None:
        sent: list[tuple[str, str]] = []
        draft_pr = _make_pr_payload(is_draft=True, contexts=[_check_run("lint", conclusion="FAILURE")])
        r_draft = self._run_pass(pr_payload=draft_pr, sent=sent)
        self.assertEqual(r_draft["results"][0]["action"], "skipped_draft")
        self.assertEqual(len(sent), 0)

        # Pause prevents notifying on open failing PR.
        set_pr_watch_paused(self.store, "71687", True)
        open_fail = _make_pr_payload(is_draft=False, contexts=[_check_run("lint", conclusion="FAILURE", db_id=10)])
        r_paused = self._run_pass(pr_payload=open_fail, sent=sent)
        self.assertEqual(r_paused["results"][0]["action"], "paused")
        self.assertEqual(len(sent), 0)

        # Resume allows notifying; hitting MAX_ROUNDS_PER_SHA escalates cleanly.
        set_pr_watch_paused(self.store, "71687", False)
        for i in range(MAX_ROUNDS_PER_SHA):
            self.now += 200_000
            pr_i = _make_pr_payload(
                head_sha="same_sha",
                contexts=[_check_run(f"check-{i}", conclusion="FAILURE", db_id=10 + i)],
            )
            ri = self._run_pass(pr_payload=pr_i, sent=sent)
            self.assertEqual(ri["results"][0]["action"], "notified")

        self.now += 200_000
        pr_over = _make_pr_payload(
            head_sha="same_sha",
            contexts=[_check_run("check-extra", conclusion="FAILURE", db_id=99)],
        )
        r_esc = self._run_pass(pr_payload=pr_over, sent=sent)
        self.assertEqual(r_esc["results"][0]["action"], "escalated")
        self.assertEqual(len(sent), MAX_ROUNDS_PER_SHA)

        # Reset clears escalation and allows fresh notification.
        reset_pr_watch(self.store, "71687")
        st = pr_watch_status(self.store)
        self.assertEqual(st["watches"][0]["notify_rounds"], 0)
        self.assertEqual(st["watches"][0]["state"], "watching")

    def test_build_agent_message_format(self) -> None:
        pr = _make_pr_payload(
            mergeable="CONFLICTING",
            merge_state="DIRTY",
            contexts=[_check_run("jest", conclusion="FAILURE")],
        )
        ev = parse_pr_evaluation(pr)
        msg = build_agent_message("suno-ai/glockenspiel", 71687, ev, job_logs={"CI / jest": "FAIL foo.test.ts"}, round_num=1)
        self.assertIn("[herdr-pr-watch]", msg)
        self.assertIn("PR #71687", msg)
        self.assertIn("FAIL foo.test.ts", msg)


if __name__ == "__main__":
    unittest.main()
