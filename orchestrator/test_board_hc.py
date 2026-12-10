"""Tests for board-hc's code-card worktrees, merge and push.

Each test builds a throwaway repo with a local bare origin, and puts fake `hc` and `herdr-app`
first on PATH, so nothing touches the real app, board or GitHub.

  python3 -I orchestrator/test_board_hc.py
"""

from __future__ import annotations

import contextlib
import importlib.machinery
import importlib.util
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
_loader = importlib.machinery.SourceFileLoader("board_hc", os.path.join(HERE, "board-hc"))
_spec = importlib.util.spec_from_loader("board_hc", _loader)
assert _spec
bhc = importlib.util.module_from_spec(_spec)
_loader.exec_module(bhc)
store = bhc.store

# Fakes: `herdr-app ls` lists one space (on $FAKE/space) and any in $FAKE/more-spaces, `do` starts terminal t1 (or fails when
# $FAKE/fail-do exists), `check` fails a mod folder holding a BROKEN file or missing main.js. Every call is logged.
FAKE_HERDR = """#!/usr/bin/env python3
import json, os, subprocess, sys
fake = os.environ["FAKE"]
with open(os.path.join(fake, "calls.jsonl"), "a") as f:
    f.write(json.dumps(["herdr-app", *sys.argv[1:]]) + "\\n")
cmd = sys.argv[1]
if cmd == "ls":
    folder = open(os.path.join(fake, "space")).read()
    more = os.path.join(fake, "more-spaces")  # extra spaces, as a JSON list
    extra = json.load(open(more)) if os.path.exists(more) else []
    print(json.dumps({"spaces": [{"id": "s1", "name": "app", "folder": folder, "tabs": []}, *extra]}))
elif cmd == "do":
    if os.path.exists(os.path.join(fake, "fail-do")):
        print(json.dumps({"error": "boom"})); sys.exit(1)
    print(json.dumps({"terminal": "t1", "space": "s2"}))
elif cmd == "check":
    during = os.path.join(fake, "commit-during-check")
    if os.path.exists(during):
        tree = open(during).read()
        open(os.path.join(tree, "late.txt"), "w").write("late")
        subprocess.run(["git", "-C", tree, "add", "-f", "late.txt"], check=True)
        subprocess.run(["git", "-C", tree, "-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-q", "-m", "late"], check=True)
    if os.path.exists(os.path.join(sys.argv[2], "BROKEN")) or not os.path.exists(os.path.join(sys.argv[2], "main.js")):
        print("check failed: " + sys.argv[2]); sys.exit(1)
    print("Check passed: " + sys.argv[2])
"""
FAKE_HC = """#!/usr/bin/env python3
import json, os, sys
with open(os.path.join(os.environ["FAKE"], "calls.jsonl"), "a") as f:
    f.write(json.dumps(["hc", *sys.argv[1:]]) + "\\n")
if sys.argv[1] == "ls":  # the terminals in $FAKE/terminals (a JSON list), else none
    terms = os.path.join(os.environ["FAKE"], "terminals")
    print(json.dumps({"terminals": json.load(open(terms)) if os.path.exists(terms) else []}))
elif sys.argv[1] == "get":  # a space agent of card c1 (an "other-*" one is c9's), idle unless $FAKE/state says otherwise
    t = sys.argv[-1]
    if os.path.exists(os.path.join(os.environ["FAKE"], "gone-" + t)):
        print("no such terminal", file=sys.stderr); sys.exit(1)
    state = os.path.join(os.environ["FAKE"], "state")
    labels = {"herdr.space": "s1", "herdr.board": "c9" if t.startswith("other") else "c1"}
    # free-*: no card's; global-*: the orchestrator; side-*: a side chat; loose-*: in no space;
    # shell-*: no agent status; dead-*: not live
    if t.startswith(("free", "global", "side", "loose", "shell", "dead")):
        labels.pop("herdr.board")
    if t.startswith("global"):
        labels["herdr.global"] = "1"
    if t.startswith("side"):
        labels["herdr.side"] = "1"
    if t.startswith("loose"):
        labels.pop("herdr.space")
    status = None if t.startswith("shell") else {"state": open(state).read() if os.path.exists(state) else "idle"}
    if status and "cursor" in t:  # free-cursor-*: a Cursor agent
        status["app"] = "cursor"
    print(json.dumps({"address": t, "state": "exited" if t.startswith("dead") else "live", "labels": labels, "status": status}))
"""


def run(cwd: str, *args: str) -> str:
    return subprocess.run(["git", "-C", cwd, *args], check=True, capture_output=True, text=True).stdout.strip()


def write(path: str, text: str) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as f:
        f.write(text)


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = os.path.realpath(tempfile.mkdtemp(prefix="board-hc-test-"))
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.fake = os.path.join(self.tmp, "fake")
        bin_ = os.path.join(self.tmp, "bin")
        for name, body in (("herdr-app", FAKE_HERDR), ("hc", FAKE_HC)):
            write(os.path.join(bin_, name), body)
            os.chmod(os.path.join(bin_, name), 0o755)
        env = {"FAKE": self.fake, "PATH": bin_ + os.pathsep + os.environ["PATH"],
               "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"}
        for k, v in env.items():
            self.addCleanup(os.environ.__setitem__, k, os.environ[k]) if k in os.environ else self.addCleanup(os.environ.pop, k, None)
            os.environ[k] = v

        self.origin = os.path.join(self.tmp, "origin.git")
        subprocess.run(["git", "init", "-q", "--bare", "-b", "main", self.origin], check=True)
        self.app = os.path.join(self.tmp, "herdr-app")
        subprocess.run(["git", "init", "-q", "-b", "main", self.app], check=True)
        run(self.app, "config", "user.name", "Test")
        run(self.app, "config", "user.email", "test@example.com")
        write(os.path.join(self.app, "mods/my-good/main.js"), "export const a = 1;\n")
        write(os.path.join(self.app, "mods/my-good/util.js"), "export const u = 1;\n")
        write(os.path.join(self.app, ".gitignore"), "/data/\n")
        write(os.path.join(self.app, "keys.json"), "{}\n")
        run(self.app, "add", ".")
        run(self.app, "commit", "-q", "-m", "start")
        run(self.app, "remote", "add", "origin", self.origin)
        run(self.app, "push", "-q", "origin", "main")
        write(os.path.join(self.fake, "space"), self.app)

        for name, value in (("APP", self.app), ("WORKTREES", os.path.join(self.tmp, "worktrees"))):
            self.addCleanup(setattr, bhc, name, getattr(bhc, name))
            setattr(bhc, name, value)
        data = os.path.join(self.tmp, "data")
        research = os.path.join(self.tmp, "research")
        os.makedirs(research)
        paths = {"DIR": data, "FILE": os.path.join(data, "tasks.json"), "THREADS": os.path.join(data, "threads"),
                 "MEMORY": os.path.join(data, "memory.jsonl"), "EXAMPLES": os.path.join(data, "examples.jsonl"),
                 "SETTINGS": os.path.join(data, "settings.json")}
        for name, value in paths.items():
            self.addCleanup(setattr, store, name, getattr(store, name))
            setattr(store, name, value)
        store.makedirs(data)
        write(paths["SETTINGS"], json.dumps({"default_folder": research}))
        self.research = research
        store.mutate(lambda tasks: tasks.append({"id": "c1", "text": "Make my-good return 2", "created": 1}))

    # helpers
    def call(self, fn, *args) -> tuple[int, str]:
        buf = io.StringIO()
        code = 0
        with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(io.StringIO()):
            try:
                fn(*args)
            except SystemExit as e:
                code = e.code if isinstance(e.code, int) else 1
        return code, buf.getvalue()

    def task(self) -> dict:
        return store.find(store.read(), "c1")

    def calls(self) -> list[list[str]]:
        try:
            with open(os.path.join(self.fake, "calls.jsonl")) as f:
                return [json.loads(line) for line in f]
        except FileNotFoundError:
            return []

    def head(self, ref: str = "main", repo: str | None = None) -> str:
        return run(repo or self.app, "rev-parse", ref)

    def start(self) -> str:
        code, _ = self.call(bhc.new, "c1", ["--space", "s1"])
        self.assertEqual(code, 0)
        return self.task()["worktree"]

    def commit_in(self, tree: str, path: str, text: str, message: str = "change") -> None:
        write(os.path.join(tree, path), text)
        run(tree, "add", "-A", "-f", path)
        run(tree, "-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-q", "-m", message)

    def done(self) -> None:
        store.set_fields("c1", {"done": 1})

    def merge(self, sha: str | None = None) -> tuple[int, dict]:
        code, text = self.call(bhc.merge, "c1", sha or self.head("board/c1"))
        return code, json.loads(text)

    def worktrees(self) -> int:
        return run(self.app, "worktree", "list", "--porcelain").count("worktree ")


class New(Base):
    def test_code_card_gets_its_own_worktree_and_branch(self):
        tree = self.start()
        t = self.task()
        self.assertEqual(t["branch"], "board/c1")
        self.assertEqual(t["base"], "main")
        self.assertEqual(t["repo"], self.app)
        self.assertEqual(tree, os.path.join(self.tmp, "worktrees", "herdr-app", "board-c1"))
        self.assertEqual(run(tree, "symbolic-ref", "--short", "HEAD"), "board/c1")
        do = next(c for c in self.calls() if c[:2] == ["herdr-app", "do"])
        self.assertEqual(do[2], "space.new")  # a space of its own, though routed to space s1
        args = json.loads(do[3])
        self.assertEqual(args["folder"], tree)
        self.assertIn(f"Work in the git worktree {tree}, on branch board/c1", args["task"])
        self.assertIn(f"mark the card ready to merge: python3 -I {bhc.STORE} ready-to-merge c1", args["task"])
        self.assertEqual(t["sessions"][-1]["folder"], tree)

    def test_card_outside_a_repo_gets_no_worktree(self):
        write(os.path.join(self.fake, "space"), self.research)
        self.call(bhc.new, "c1", ["--space", "s1"])
        self.assertNotIn("branch", self.task())
        do = next(c for c in self.calls() if c[:2] == ["herdr-app", "do"])
        self.assertEqual(do[2], "tab.new")

    def test_default_folder_gets_no_worktree_even_in_a_repo(self):
        write(store.SETTINGS, json.dumps({"default_folder": self.app}))
        self.call(bhc.new, "c1", ["--space", "s1"])
        self.assertNotIn("branch", self.task())

    def test_brief_follows_the_card_text(self):
        code, _ = self.call(bhc.new, "c1", ["--space", "s1", "--brief", "Plan the steps first; run the tests."])
        self.assertEqual(code, 0)
        do = next(c for c in self.calls() if c[:2] == ["herdr-app", "do"])
        task = json.loads(do[3])["task"]
        self.assertIn("Make my-good return 2\n\nOrchestrator's brief: Plan the steps first; run the tests.", task)
        self.assertIn("Orchestrator's brief:", bhc.thread("c1")[0]["text"])

    def test_empty_brief_is_refused(self):
        code, _ = self.call(bhc.new, "c1", ["--space", "s1", "--brief", "  "])
        self.assertNotEqual(code, 0)
        self.assertFalse(self.task().get("sessions"))

    def test_failed_launch_removes_worktree_and_branch(self):
        write(os.path.join(self.fake, "fail-do"), "")
        code, _ = self.call(bhc.new, "c1", ["--space", "s1"])
        self.assertNotEqual(code, 0)
        self.assertFalse(os.path.exists(os.path.join(self.tmp, "worktrees", "herdr-app", "board-c1")))
        self.assertEqual(run(self.app, "branch", "--list", "board/c1"), "")
        self.assertNotIn("branch", self.task())
        self.assertEqual(self.worktrees(), 1)


class Merge(Base):
    def test_merges_a_checked_branch_into_main(self):
        tree = self.start()
        self.commit_in(tree, "mods/my-good/main.js", "export const a = 2;\n")
        self.done()
        before, branch_tree = self.head(), run(self.app, "rev-parse", "board/c1^{tree}")
        code, res = self.merge()
        self.assertEqual(code, 0, res)
        self.assertTrue(res["merged"])
        self.assertEqual(res["checked"], ["mods/my-good"])
        self.assertEqual(self.head(), res["head"])
        self.assertEqual(run(self.app, "rev-list", "--parents", "-n1", "main").split(), [res["head"], before])  # squashed
        self.assertEqual(run(self.app, "rev-parse", "main^{tree}"), branch_tree)
        self.assertEqual(run(self.app, "log", "-1", "--format=%s"), "Card c1: Make my-good return 2")
        checks = [c for c in self.calls() if c[:2] == ["herdr-app", "check"]]
        self.assertEqual(len(checks), 1)
        self.assertNotEqual(os.path.dirname(os.path.dirname(checks[0][2])), self.app)  # checked in the scratch worktree
        self.assertEqual(self.task()["merged"], res["head"])
        # Cleaned up: the scratch and the card's worktrees are gone, the branch too, and its agent ended.
        self.assertTrue(res["cleaned"], res)
        self.assertEqual(self.worktrees(), 1)
        self.assertFalse(os.path.exists(tree))
        self.assertEqual(run(self.app, "branch", "--list", "board/c1"), "")
        self.assertEqual(res["ended"], ["t1"])
        self.assertIn(["hc", "kill", "--", "t1"], self.calls())

    def test_cleanup_ends_only_the_cards_live_agents(self):
        tree = self.start()
        for terminal in ("other-t2", "t3"):  # another card's agent, and one of this card's that is gone
            store.add_session("c1", {"terminal": terminal, "space": "s1", "folder": tree, "session": None, "started": 2})
        write(os.path.join(self.fake, "gone-t3"), "")
        self.commit_in(tree, "mods/my-good/main.js", "export const a = 2;\n")
        self.done()
        code, res = self.merge()
        self.assertEqual(code, 0, res)
        self.assertEqual(res["ended"], ["t1"])
        kills = [c for c in self.calls() if c[:2] == ["hc", "kill"]]
        self.assertEqual(kills, [["hc", "kill", "--", "t1"]])

    def test_a_worktree_git_wont_remove_is_kept_and_the_merge_stands(self):
        tree = self.start()
        self.commit_in(tree, "mods/my-good/main.js", "export const a = 2;\n")
        self.done()
        run(self.app, "worktree", "lock", tree)  # remove without --force refuses a locked worktree
        code, res = self.merge()
        self.assertEqual(code, 0, res)
        self.assertTrue(res["merged"])
        self.assertFalse(res["cleaned"])
        self.assertTrue(res["why_not_cleaned"])
        self.assertTrue(os.path.exists(tree))
        self.assertNotEqual(run(self.app, "branch", "--list", "board/c1"), "")
        self.assertEqual(res["ended"], ["t1"])  # the agent still ends

    def assert_refused(self, why: str) -> dict:
        before = self.head()
        code, res = self.merge()
        self.assertEqual(code, 1, res)
        self.assertFalse(res["merged"])
        self.assertIn(why, res["why"])
        self.assertEqual(self.head(), before)
        self.assertEqual(self.worktrees(), 2)
        self.assertFalse(os.path.exists(store.DIR + "/merge.json"))
        return res

    def test_conflict_leaves_main(self):
        tree = self.start()
        self.commit_in(tree, "mods/my-good/main.js", "export const a = 2;\n")
        self.commit_in(self.app, "mods/my-good/main.js", "export const a = 3;\n")
        self.done()
        res = self.assert_refused("conflicts")
        self.assertEqual(res["conflicts"], ["mods/my-good/main.js"])

    def test_failed_check_leaves_main(self):
        tree = self.start()
        self.commit_in(tree, "mods/my-good/BROKEN", "x\n")
        self.done()
        res = self.assert_refused("check failed")
        self.assertEqual(res["failures"][0]["mod"], "mods/my-good")

    def test_invalid_json_leaves_main(self):
        tree = self.start()
        self.commit_in(tree, "keys.json", "{oops\n")
        self.done()
        self.assertEqual(self.assert_refused("check failed")["failures"][0]["file"], "keys.json")

    def test_refuses_card_that_is_not_done(self):
        tree = self.start()
        self.commit_in(tree, "mods/my-good/main.js", "export const a = 2;\n")
        self.assert_refused("not done")

    def test_refuses_uncommitted_main(self):
        tree = self.start()
        self.commit_in(tree, "mods/my-good/main.js", "export const a = 2;\n")
        self.done()
        write(os.path.join(self.app, "keys.json"), '{"a": 1}\n')
        self.assert_refused("uncommitted changes")

    def test_refuses_uncommitted_card_worktree(self):
        tree = self.start()
        self.commit_in(tree, "mods/my-good/main.js", "export const a = 2;\n")
        write(os.path.join(tree, "mods/my-good/extra.js"), "x\n")
        self.done()
        self.assert_refused("worktree has uncommitted")

    def test_refuses_main_on_another_branch(self):
        tree = self.start()
        self.commit_in(tree, "mods/my-good/main.js", "export const a = 2;\n")
        self.done()
        run(self.app, "checkout", "-q", "-b", "other")
        code, res = self.merge()
        self.assertEqual(code, 1)
        self.assertIn("not on main", res["why"])

    def test_refuses_card_from_another_repo(self):
        self.start()
        self.done()
        other = os.path.join(self.tmp, "other")
        subprocess.run(["git", "clone", "-q", self.app, other], check=True)
        run(other, "branch", "board/c1")
        store.set_fields("c1", {"repo": other})
        self.assert_refused("only cards branched from main")

    def test_refuses_empty_branch(self):
        self.start()
        self.done()
        self.assert_refused("nothing that main lacks")

    def test_card_without_branch_fails(self):
        code, _ = self.call(bhc.merge, "c1", "0" * 40)
        self.assertEqual(code, 2)

    def test_refuses_a_branch_that_moved_after_review(self):
        tree = self.start()
        self.commit_in(tree, "mods/my-good/main.js", "export const a = 2;\n")
        reviewed = self.head("board/c1")
        self.commit_in(tree, "mods/my-good/main.js", "export const a = 666;\n")
        self.done()
        before = self.head()
        code, res = self.merge(reviewed)
        self.assertEqual(code, 1)
        self.assertIn("not the reviewed", res["why"])
        self.assertEqual(self.head(), before)

    def test_refuses_a_stored_branch_that_is_not_the_cards(self):
        self.start()
        self.done()
        store.set_fields("c1", {"branch": "main"})
        code, _ = self.call(bhc.merge, "c1", self.head())
        self.assertEqual(code, 2)

    def test_refuses_an_option_as_base(self):
        self.start()
        store.set_fields("c1", {"base": "--output=/tmp/x"})
        code, _ = self.call(bhc.diff, "c1")
        self.assertEqual(code, 2)

    def test_refuses_a_moved_card(self):
        tree = self.start()
        self.commit_in(tree, "mods/my-good/main.js", "export const a = 2;\n")
        self.done()
        store.add_session("c1", {"terminal": "t2", "folder": self.research})
        self.done()
        self.assert_refused("works somewhere else")

    def test_a_file_moved_between_mods_checks_both(self):
        tree = self.start()
        os.makedirs(os.path.join(tree, "mods/my-other"))
        run(tree, "mv", "mods/my-good/main.js", "mods/my-other/main.js")
        run(tree, "-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-q", "-m", "move")
        self.done()
        res = self.assert_refused("check failed")
        self.assertEqual(res["checked"], ["mods/my-good", "mods/my-other"])

    def test_refuses_a_branch_that_moved_during_the_check(self):
        tree = self.start()
        self.commit_in(tree, "mods/my-good/main.js", "export const a = 2;\n")
        self.done()
        write(os.path.join(self.fake, "commit-during-check"), tree)
        self.assert_refused("moved during the check")

    def test_refuses_a_card_already_merged(self):
        tree = self.start()
        self.commit_in(tree, "mods/my-good/main.js", "export const a = 2;\n")
        self.done()
        reviewed = self.head("board/c1")
        self.assertEqual(self.merge()[0], 0)
        before = self.head()
        code, res = self.merge(reviewed)
        self.assertEqual(code, 1)
        self.assertIn("already merged", res["why"])
        self.assertEqual(self.head(), before)

    def test_squash_ignores_merge_ff_false(self):
        run(self.app, "config", "merge.ff", "false")
        tree = self.start()
        self.commit_in(tree, "mods/my-good/main.js", "export const a = 2;\n")
        self.done()
        code, res = self.merge()
        self.assertEqual(code, 0, res)

    def test_refuses_a_symlink(self):
        tree = self.start()
        os.symlink("/etc/hosts", os.path.join(tree, "mods/my-good/hosts.json"))
        run(tree, "add", "-f", "mods/my-good/hosts.json")
        run(tree, "-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-q", "-m", "link")
        self.done()
        res = self.assert_refused("check failed")
        self.assertEqual(res["failures"], [{"file": "mods/my-good/hosts.json", "output": "a symlink"}])
        self.assertFalse([c for c in self.calls() if c[:2] == ["herdr-app", "check"]])  # no check ran

    def test_squash_leaves_out_history_the_net_change_lacks(self):
        tree = self.start()
        self.commit_in(tree, "secret.txt", "token\n")
        secret = self.head("board/c1")
        run(tree, "rm", "-q", "secret.txt")
        self.commit_in(tree, "mods/my-good/main.js", "export const a = 2;\n")
        self.done()
        code, res = self.merge()
        self.assertEqual(code, 0, res)
        self.assertNotIn(secret, run(self.app, "rev-list", "main").split())

    def test_never_overwrites_an_ignored_file(self):
        tree = self.start()
        write(os.path.join(self.app, "data/board.txt"), "the board\n")
        self.commit_in(tree, "data/board.txt", "replaced\n")  # force-added past .gitignore below
        self.done()
        before = self.head()
        code, res = self.merge()
        self.assertEqual(code, 1, res)
        self.assertEqual(self.head(), before)
        with open(os.path.join(self.app, "data/board.txt")) as f:
            self.assertEqual(f.read(), "the board\n")
        code, _ = self.call(bhc.push)  # the receipt is for a commit main never reached
        self.assertEqual(code, 1)


class Push(Base):
    def merged(self) -> str:
        tree = self.start()
        self.commit_in(tree, "mods/my-good/main.js", "export const a = 2;\n")
        self.done()
        code, res = self.merge()
        self.assertEqual(code, 0, res)
        return res["head"]

    def test_pushes_main_after_a_passing_merge(self):
        head = self.merged()
        code, text = self.call(bhc.push)
        self.assertEqual(code, 0, text)
        self.assertEqual(json.loads(text), {"pushed": True, "head": head})
        self.assertEqual(self.head("main", self.origin), head)
        self.assertEqual(run(self.origin, "for-each-ref", "--format=%(refname)"), "refs/heads/main")  # no card branch

    def test_refuses_without_a_merge(self):
        code, text = self.call(bhc.push)
        self.assertEqual(code, 1)
        self.assertFalse(json.loads(text)["pushed"])

    def test_refuses_when_main_moved_after_the_merge(self):
        self.merged()
        self.commit_in(self.app, "keys.json", '{"b": 1}\n')
        origin = self.head("main", self.origin)
        code, text = self.call(bhc.push)
        self.assertEqual(code, 1)
        self.assertIn("not the last merge", json.loads(text)["why"])
        self.assertEqual(self.head("main", self.origin), origin)

    def test_pushes_no_tags_even_with_follow_tags(self):
        head = self.merged()
        run(self.app, "config", "push.followTags", "true")
        run(self.app, "-c", "user.name=T", "-c", "user.email=t@example.com", "tag", "-a", "v1", "-m", "v1", head)
        code, text = self.call(bhc.push)
        self.assertEqual(code, 0, text)
        self.assertEqual(run(self.origin, "for-each-ref", "--format=%(refname)"), "refs/heads/main")

    def test_never_forces(self):
        self.merged()
        other = os.path.join(self.tmp, "other")
        subprocess.run(["git", "clone", "-q", self.origin, other], check=True)
        self.commit_in(other, "keys.json", '{"c": 1}\n')
        run(other, "push", "-q", "origin", "main")
        origin = self.head("main", self.origin)
        code, text = self.call(bhc.push)
        self.assertEqual(code, 1)
        self.assertIn("git push failed", json.loads(text)["why"])
        self.assertEqual(self.head("main", self.origin), origin)


class Send(Base):
    def setUp(self):
        super().setUp()
        write(os.path.join(self.fake, "space"), self.research)  # no worktree: send doesn't need one
        self.assertEqual(self.call(bhc.new, "c1", ["--space", "s1"])[0], 0)

    def send(self, text: str = "Run the tests", terminal: str = "t1") -> int:
        return self.call(bhc.send, "c1", terminal, text)[0]

    def test_types_into_the_latest_agent_and_logs_it(self):
        self.done()
        turn = self.task()["turn"]
        self.assertEqual(self.send(), 0)
        self.assertIn(["hc", "send", "--", "t1", "[orchestrator] Run the tests"], self.calls())
        t = self.task()
        self.assertEqual(t["turn"], turn + 1)  # a finished event from before can't mark it done
        self.assertNotIn("done", t)
        self.assertEqual(bhc.thread("c1")[-1]["text"], "[orchestrator] Run the tests")

    def test_never_types_into_a_working_or_blocked_agent(self):
        for state in ("working", "blocked"):
            write(os.path.join(self.fake, "state"), state)
            self.assertEqual(self.send(), 2)
        self.assertFalse(any(c[:2] == ["hc", "send"] for c in self.calls()))

    def test_refuses_an_older_session(self):
        store.add_session("c1", {"terminal": "t2", "folder": self.research, "session": None, "started": 2})
        self.assertEqual(self.send(terminal="t1"), 2)
        self.assertEqual(self.send(terminal="t2"), 0)

    def test_refuses_after_three_follow_ups(self):
        for _ in range(3):
            self.assertEqual(self.send(), 0)
        self.assertEqual(self.send(), 2)
        self.assertEqual(sum(c[:2] == ["hc", "send"] for c in self.calls()), 3)

    def test_refuses_empty_text(self):
        self.assertEqual(self.send("  "), 2)


class Split(Base):
    def test_makes_child_cards_that_route_as_new(self):
        store.set_fields("c1", {"agent": {"key": "codex"}, "files": ["/tmp/spec.md"]})
        code, text = self.call(bhc.split, "c1", ["Do A", "Do B"])
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(text)["children"], ["c1-1", "c1-2"])
        tasks = {t["id"]: t for t in store.read()}
        self.assertEqual(tasks["c1"]["children"], ["c1-1", "c1-2"])
        for cid, want in (("c1-1", "Do A"), ("c1-2", "Do B")):
            child = tasks[cid]
            self.assertEqual((child["text"], child["parent"], child["sessions"]), (want, "c1", []))
            self.assertEqual((child["agent"], child["files"]), ({"key": "codex"}, ["/tmp/spec.md"]))

    def test_refuses_a_card_with_an_agent(self):
        store.add_session("c1", {"terminal": "t1", "folder": self.research, "session": None, "started": 1})
        self.assertEqual(self.call(bhc.split, "c1", ["Do A", "Do B"])[0], 2)
        self.assertEqual(len(store.read()), 1)

    def test_refuses_one_subtask_and_a_second_split(self):
        self.assertEqual(self.call(bhc.split, "c1", ["Do A"])[0], 2)
        self.assertEqual(self.call(bhc.split, "c1", ["Do A", "Do B"])[0], 0)
        self.assertEqual(self.call(bhc.split, "c1-1", ["Do C", "Do D"])[0], 2)  # no nested splits
        self.assertEqual(self.call(bhc.split, "c1", ["Do A", "Do B"])[0], 2)

    def test_parent_card_get_shows_children_and_answers(self):
        self.call(bhc.split, "c1", ["Do A", "Do B"])
        store.add_session("c1-1", {"terminal": "t1", "folder": self.research, "session": None, "started": 1, "answer": "A is done"})
        store.set_fields("c1-1", {"done": 5})
        code, text = self.call(bhc.card_command, ["get", "c1"])
        self.assertEqual(code, 0)
        got = json.loads(text)
        self.assertNotIn("examples", got)  # a split card is never routed
        kids = {k["id"]: k for k in got["children"]}
        self.assertEqual((kids["c1-1"]["done"], kids["c1-1"]["answer"]), (5, "A is done"))
        self.assertNotIn("done", kids["c1-2"])


class Neon(Base):
    def setUp(self):
        super().setUp()
        write(os.path.join(self.fake, "space"), self.research)
        self.assertEqual(self.call(bhc.new, "c1", ["--space", "s1"])[0], 0)
        self.addCleanup(setattr, bhc, "ask_neon", bhc.ask_neon)
        self.asked = []

    def neon(self, reply, why: str = "", terminal: str = "t1") -> tuple[int, dict]:
        bhc.ask_neon = lambda prompt, folder: (self.asked.append((prompt, folder)), (reply, why))[1]
        code, text = self.call(bhc.neon, "c1", terminal)
        return code, json.loads(text) if code == 0 else {}

    def test_returns_neons_answer_and_sends_nothing(self):
        self.assertEqual(self.neon("ANSWER\nUse option B."), (0, {"answer": "Use option B."}))
        self.assertFalse(any(c[:2] == ["hc", "send"] for c in self.calls()))
        prompt, folder = self.asked[0]
        self.assertIn("Make my-good return 2", prompt)
        self.assertEqual(folder, self.research)

    def test_no_answer_gives_why(self):
        self.assertEqual(self.neon("NO_ANSWER\nAnil's taste")[1], {"answer": None, "why": "Anil's taste"})

    def test_a_reply_out_of_form_is_no_answer(self):
        self.assertIsNone(self.neon("Sure, use B")[1]["answer"])

    def test_a_failed_call_is_no_answer(self):
        self.assertEqual(self.neon(None, "timed out")[1], {"answer": None, "why": "timed out"})

    def test_refuses_an_older_session(self):
        store.add_session("c1", {"terminal": "t2", "folder": self.research, "session": None, "started": 2})
        self.assertEqual(self.neon("ANSWER\nB", terminal="t1")[0], 2)

    def test_an_unknown_folder_is_no_answer_without_asking(self):
        store.mutate(lambda tasks: store.sessions(store.find(tasks, "c1"))[-1].update(folder=os.path.join(self.tmp, "gone")))
        self.assertEqual(self.neon("ANSWER\nB")[1], {"answer": None, "why": "the agent's folder is unknown"})
        self.assertEqual(self.asked, [])

    def test_a_timeout_is_no_answer(self):
        def slow(*a, **k):
            raise subprocess.TimeoutExpired("cursor-agent", 1)
        self.addCleanup(setattr, bhc.subprocess, "run", bhc.subprocess.run)
        bhc.subprocess.run = slow
        reply, why = bhc.ask_neon("q", self.research)
        self.assertIsNone(reply)
        self.assertIn("didn't answer", why)


class NeedsYou(Base):
    def test_takes_a_done_card_out_of_done(self):
        self.done()
        self.call(bhc.card_command, ["needs-you", "c1", "merge refused"])
        t = self.task()
        self.assertNotIn("done", t)
        self.assertEqual(t["needs"]["reason"], "merge refused")


class ReadyToMerge(Base):
    def setUp(self):
        super().setUp()
        self.tree = self.start()
        self.commit_in(self.tree, "mods/my-good/main.js", "export const a = 2;\n")

    def mark(self) -> None:
        store.ready_to_merge("c1")
        self.assertIn("ready", self.task())

    def test_store_command_marks_the_card_and_card_get_shows_it(self):
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            store.main(["ready-to-merge", "c1"])
        self.assertEqual(buf.getvalue().strip(), "Card c1 is ready to merge.")
        code, text = self.call(bhc.card_command, ["get", "c1"])
        self.assertEqual(code, 0)
        self.assertIn("ready", json.loads(text))

    def test_done_clears_it(self):
        self.mark()
        store.finish("c1", self.task()["turn"])
        self.assertNotIn("ready", self.task())

    def test_follow_up_clears_it(self):
        self.mark()
        store.follow_up("c1", self.task()["turn"])
        self.assertNotIn("ready", self.task())

    def test_needs_you_clears_it(self):
        self.mark()
        self.call(bhc.card_command, ["needs-you", "c1", "review failed"])
        self.assertNotIn("ready", self.task())

    def test_send_clears_it(self):
        self.mark()
        self.assertEqual(self.call(bhc.send, "c1", "t1", "Drop the extra file")[0], 0)
        self.assertNotIn("ready", self.task())

    def test_merge_clears_it(self):
        self.mark()
        self.done()
        store.set_fields("c1", {"ready": 1})  # a mark left on a done card
        code, result = self.merge()
        self.assertEqual(code, 0, result)
        self.assertNotIn("ready", self.task())


class Sweep(Base):
    def setUp(self):
        super().setUp()
        self.tree = self.start()
        # The space `new` opened on the card's worktree.
        write(os.path.join(self.fake, "more-spaces"), json.dumps([{"id": "s2", "name": "c1", "folder": self.tree, "tabs": []}]))

    def sweep(self) -> dict:
        code, text = self.call(bhc.sweep)
        self.assertEqual(code, 0, text)
        return json.loads(text)

    def assert_kept(self, res: dict, why: str) -> None:
        self.assertEqual(res["swept"], [])
        self.assertEqual([s["card"] for s in res["skipped"]], ["c1"])
        self.assertIn(why, res["skipped"][0]["why"])
        self.assertTrue(os.path.isdir(self.tree))
        self.assertNotEqual(run(self.app, "branch", "--list", "board/c1"), "")
        self.assertFalse(any(c[2:3] == ["space.close"] for c in self.calls() if c[:2] == ["herdr-app", "do"]))
        self.assertNotIn("swept", self.task())

    def assert_swept(self, res: dict) -> None:
        self.assertEqual(res["skipped"], [])
        self.assertEqual(res["swept"], [{"card": "c1", "closed_spaces": ["s2"], "ended": ["t1"], "removed": True}])
        self.assertIn(["herdr-app", "do", "space.close", json.dumps({"id": "s2", "confirmed": True})], self.calls())
        self.assertFalse(os.path.exists(self.tree))
        self.assertEqual(run(self.app, "branch", "--list", "board/c1"), "")
        self.assertEqual(self.worktrees(), 1)
        self.assertIn("swept", self.task())

    def test_sweeps_a_done_card_with_no_commits(self):
        self.done()
        self.assert_swept(self.sweep())
        self.assertEqual(self.sweep(), {"swept": [], "skipped": [], "swept_spaces": [], "skipped_spaces": [],
                                        "pruned": []})  # once only

    def test_sweeps_a_branch_squashed_into_main(self):
        self.commit_in(self.tree, "mods/my-good/main.js", "export const a = 2;\n")
        run(self.app, "merge", "--squash", "board/c1")
        run(self.app, "commit", "-q", "-m", "squash")
        self.done()
        self.assert_swept(self.sweep())

    def test_sweeps_a_branch_merged_into_main(self):
        self.commit_in(self.tree, "mods/my-good/main.js", "export const a = 2;\n")
        run(self.app, "merge", "-q", "--no-ff", "-m", "merge", "board/c1")
        self.done()
        self.assert_swept(self.sweep())

    def test_keeps_a_branch_with_unmerged_commits(self):
        self.commit_in(self.tree, "mods/my-good/main.js", "export const a = 2;\n")
        self.done()
        self.assert_kept(self.sweep(), "has changes main lacks")

    def squash_and_record(self) -> None:
        """main gets the branch squashed in, as board-hc merge does, then a later commit that conflicts with it."""
        self.commit_in(self.tree, "mods/my-good/main.js", "export const a = 2;\n")
        run(self.app, "merge", "--squash", "board/c1")
        run(self.app, "commit", "-q", "-m", "squash")
        store.set_fields("c1", {"merged": self.head()})
        self.commit_in(self.app, "mods/my-good/main.js", "export const a = 3;\n", "later")
        self.done()

    def test_sweeps_a_merged_card_that_now_conflicts_with_main(self):
        self.squash_and_record()
        self.assert_swept(self.sweep())

    def test_keeps_a_merged_card_with_commits_after_the_merge(self):
        self.squash_and_record()
        self.commit_in(self.tree, "mods/my-good/util.js", "export const u = 2;\n")
        self.assert_kept(self.sweep(), "has changes main lacks")

    def test_keeps_a_merged_card_whose_merge_main_lacks(self):
        self.squash_and_record()
        merged = self.task()["merged"]
        run(self.app, "reset", "-q", "--hard", f"{merged}~1")
        self.commit_in(self.app, "mods/my-good/main.js", "export const a = 3;\n", "rewritten")
        self.assert_kept(self.sweep(), "has changes main lacks")

    def test_keeps_a_dirty_worktree(self):
        write(os.path.join(self.tree, "notes.txt"), "untracked work")
        self.done()
        self.assert_kept(self.sweep(), "uncommitted changes")

    def test_keeps_an_open_card(self):
        self.assert_kept(self.sweep(), "not done")

    def test_keeps_a_card_whose_agent_is_working(self):
        write(os.path.join(self.fake, "terminals"), json.dumps([{"address": "t1", "status": "working"}]))
        self.done()
        self.assert_kept(self.sweep(), "working")

    def test_closes_the_space_of_a_card_merge_already_cleaned(self):
        self.done()
        run(self.app, "worktree", "remove", self.tree)
        run(self.app, "branch", "-D", "board/c1")
        res = self.sweep()
        self.assertEqual(res["swept"], [{"card": "c1", "closed_spaces": ["s2"], "ended": ["t1"], "removed": True}])

    def test_keeps_a_detached_head_with_its_own_commit(self):
        run(self.tree, "checkout", "-q", "--detach")
        self.commit_in(self.tree, "mods/my-good/main.js", "export const a = 3;\n")
        self.done()
        self.assert_kept(self.sweep(), "not on board/c1")

    def test_leaves_a_space_shared_with_another_card(self):
        store.mutate(lambda tasks: tasks.append({"id": "c9", "text": "other", "created": 2,
                                                 "sessions": [{"terminal": "other-t2", "space": "s2"}]}))
        tabs = [{"name": "1", "terminals": [{"terminal": "t1", "status": "idle"}, {"terminal": "other-t2", "status": "idle"}]}]
        write(os.path.join(self.fake, "more-spaces"), json.dumps([{"id": "s2", "name": "c1", "folder": self.tree, "tabs": tabs}]))
        self.done()
        res = self.sweep()
        self.assertEqual(res["swept"][0]["closed_spaces"], [])
        self.assertFalse(os.path.exists(self.tree))
        self.assertNotIn(["hc", "kill", "--", "other-t2"], self.calls())

    def test_keeps_a_branch_that_moves_during_the_sweep(self):
        def commit_while_ending(task, problems):
            self.commit_in(self.tree, "late.txt", "late")
            return []
        self.addCleanup(setattr, bhc, "end_agents", bhc.end_agents)
        bhc.end_agents = commit_while_ending
        self.done()
        res = self.sweep()
        self.assertIn("moved during the sweep", res["swept"][0]["why_not_cleaned"][0])
        self.assertFalse(res["swept"][0]["removed"])
        self.assertTrue(os.path.isdir(self.tree))
        self.assertNotEqual(run(self.app, "branch", "--list", "board/c1"), "")
        self.assertNotIn("swept", self.task())

    def test_prunes_only_after_a_sweep(self):
        stale = os.path.join(self.tmp, "stale")
        run(self.app, "worktree", "add", "-q", "--detach", stale)
        shutil.rmtree(stale)
        self.assertEqual(self.sweep()["pruned"], [])  # c1 is open: nothing swept
        self.assertEqual(self.worktrees(), 3)

    def test_prunes_stale_worktrees(self):
        stale = os.path.join(self.tmp, "stale")
        run(self.app, "worktree", "add", "-q", "--detach", stale)
        shutil.rmtree(stale)
        self.done()
        self.assertEqual(self.sweep()["pruned"], [self.app])
        self.assertEqual(self.worktrees(), 1)


class SweepClaudeWorktrees(Base):
    """Spaces on Claude Code's own worktrees (.claude/worktrees/<name>), which no board card made."""
    def setUp(self):
        super().setUp()
        self.tree = os.path.join(self.app, ".claude", "worktrees", "x")
        run(self.app, "worktree", "add", "-q", "-b", "claude/x", self.tree)
        self.space(["cw1"])

    def space(self, terminals: list[str], status: str = "idle") -> None:
        tabs = [{"name": "1", "terminals": [{"terminal": t, "status": status} for t in terminals]}]
        write(os.path.join(self.fake, "more-spaces"), json.dumps([{"id": "s3", "name": "x", "folder": self.tree, "tabs": tabs}]))

    def sweep(self) -> dict:
        code, text = self.call(bhc.sweep)
        self.assertEqual(code, 0, text)
        return json.loads(text)

    def closed(self) -> bool:
        return ["herdr-app", "do", "space.close", json.dumps({"id": "s3", "confirmed": True})] in self.calls()

    def assert_swept(self, res: dict) -> None:
        self.assertEqual(res["skipped_spaces"], [])  # s1, on the main checkout, is no candidate
        self.assertEqual(res["swept_spaces"], [{"spaces": ["s3"], "folder": self.tree, "branch": "claude/x",
                                                "closed_spaces": ["s3"], "removed": True}])
        self.assertEqual(res["pruned"], [self.app])
        self.assertTrue(self.closed())
        self.assertFalse(os.path.exists(self.tree))
        self.assertEqual(run(self.app, "branch", "--list", "claude/x"), "")

    def assert_kept(self, res: dict, why: str) -> None:
        self.assertEqual(res["swept_spaces"], [])
        self.assertEqual([(s["spaces"], s["folder"]) for s in res["skipped_spaces"]], [(["s3"], self.tree)])
        self.assertIn(why, res["skipped_spaces"][0]["why"])
        self.assertFalse(self.closed())
        self.assertTrue(os.path.isdir(self.tree))

    def test_sweeps_a_branch_with_no_commits(self):
        self.assert_swept(self.sweep())

    def test_sweeps_a_branch_merged_into_main(self):
        self.commit_in(self.tree, "mods/my-good/main.js", "export const a = 2;\n")
        run(self.app, "merge", "-q", "--no-ff", "-m", "merge", "claude/x")
        self.assert_swept(self.sweep())

    def test_sweeps_a_branch_squashed_into_main(self):
        self.commit_in(self.tree, "mods/my-good/main.js", "export const a = 2;\n")
        run(self.app, "merge", "--squash", "claude/x")
        run(self.app, "commit", "-q", "-m", "squash")
        self.assert_swept(self.sweep())

    def test_keeps_a_branch_with_unmerged_commits(self):
        self.commit_in(self.tree, "mods/my-good/main.js", "export const a = 2;\n")
        self.assert_kept(self.sweep(), "has changes main lacks")

    def test_keeps_a_dirty_worktree(self):
        write(os.path.join(self.tree, "notes.txt"), "untracked work")
        self.assert_kept(self.sweep(), "uncommitted changes")

    def test_keeps_a_detached_worktree(self):
        run(self.tree, "checkout", "-q", "--detach")
        self.assert_kept(self.sweep(), "not on a branch")

    def test_keeps_a_worktree_on_main(self):
        run(self.app, "checkout", "-q", "-b", "other")
        run(self.tree, "checkout", "-q", "main")
        self.assert_kept(self.sweep(), "on main")

    def test_keeps_a_space_with_a_working_or_blocked_agent(self):
        for status in ("working", "blocked"):
            self.space(["cw1"], status)
            self.assert_kept(self.sweep(), "working or blocked")

    def test_keeps_a_space_where_an_open_card_has_an_agent(self):
        store.set_fields("c1", {"sessions": [{"terminal": "cw1", "space": "s3"}]})
        self.assert_kept(self.sweep(), "open card")

    def test_a_done_cards_agent_does_not_keep_it(self):
        store.set_fields("c1", {"sessions": [{"terminal": "cw1", "space": "s3"}], "done": 1})
        self.assert_swept(self.sweep())

    def test_keeps_the_worktree_when_its_space_wont_close(self):
        write(os.path.join(self.fake, "fail-do"), "")
        res = self.sweep()
        self.assertFalse(res["swept_spaces"][0]["removed"])
        self.assertIn("couldn't close space s3", res["swept_spaces"][0]["why_not_cleaned"][0])
        self.assertTrue(os.path.isdir(self.tree))
        self.assertNotEqual(run(self.app, "branch", "--list", "claude/x"), "")


class Visibility(Base):
    """get and read reach any live agent in a local space; send stays on cards."""

    def setUp(self):
        super().setUp()
        self.addCleanup(os.environ.pop, "HC_TERMINAL_ID", None)
        os.environ["HC_TERMINAL_ID"] = "global-me"

    def main(self, *argv: str) -> tuple[int, str]:
        return self.call(bhc.main, list(argv))

    def test_gets_and_reads_an_agent_no_card_follows(self):
        code, text = self.main("get", "free-1")
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(text)["address"], "free-1")
        self.assertEqual(self.main("read", "free-1", "--lines", "50")[0], 0)
        self.assertIn(["hc", "read", "--lines", "50", "--", "free-1"], self.calls())

    def test_refuses_the_orchestrator_side_chats_and_terminals_outside_spaces(self):
        for t in ("global-1", "side-1", "loose-1", "shell-1", "dead-1", "host/t1"):
            self.assertEqual(self.main("get", t)[0], 2, t)
            self.assertEqual(self.main("read", t)[0], 2, t)
        self.assertFalse(any(c[:2] == ["hc", "read"] for c in self.calls()))

    def test_send_neon_and_wait_stay_on_card_agents(self):
        write(os.path.join(self.fake, "space"), self.research)
        self.assertEqual(self.call(bhc.new, "c1", ["--space", "s1"])[0], 0)
        self.assertEqual(self.main("send", "c1", "free-1", "hi")[0], 2)
        self.assertEqual(self.main("neon", "c1", "free-1")[0], 2)
        self.assertEqual(self.main("wait", "free-1")[0], 2)
        self.assertFalse(any(c[:2] in (["hc", "send"], ["hc", "wait"]) for c in self.calls()))


class CardAdd(Base):
    def test_adds_a_card_to_route(self):
        code, text = self.call(bhc.card_command, ["add", "  Fix the login redirect "])
        self.assertEqual(code, 0)
        cid = json.loads(text)["id"]
        self.assertRegex(cid, r"^task-[0-9a-z]+$")
        t = store.find(store.read(), cid)
        self.assertEqual((t["text"], t["sessions"], t["note"]), ("Fix the login redirect", [], None))
        self.assertNotIn("fallback", t)  # the watcher announces it to the orchestrator

    def test_two_cards_in_the_same_millisecond_get_their_own_ids(self):
        self.addCleanup(setattr, store, "now_ms", store.now_ms)
        store.now_ms = lambda: 1000
        ids = [json.loads(self.call(bhc.card_command, ["add", text])[1])["id"] for text in ("A", "B")]
        self.assertEqual(len(set(ids)), 2)

    def test_refuses_empty_text(self):
        self.assertEqual(self.call(bhc.card_command, ["add", "  "])[0], 2)
        self.assertEqual(len(store.read()), 1)


class CardAdopt(Base):
    """card adopt puts an agent Anil started on the board, as the card's own session."""

    def setUp(self):
        super().setUp()
        self.addCleanup(os.environ.pop, "HC_TERMINAL_ID", None)
        os.environ["HC_TERMINAL_ID"] = "global-me"

    def adopt(self, t: str, title: str = "Fix the login redirect") -> tuple[int, str]:
        return self.call(bhc.main, ["card", "adopt", t, title])

    def test_adopts_an_agent_no_card_follows(self):
        code, text = self.adopt("free-1", "  Fix the   login redirect ")
        self.assertEqual(code, 0)
        cid = json.loads(text)["id"]
        t = store.find(store.read(), cid)
        self.assertEqual(t["text"], "Fix the login redirect")
        self.assertEqual([(s["terminal"], s["space"], s["folder"]) for s in t["sessions"]], [("free-1", "s1", self.app)])
        self.assertEqual(t["turn"], 1)
        self.assertIn(["hc", "label", "free-1", f"herdr.board={cid}"], self.calls())
        self.assertFalse(any(c[:2] == ["herdr-app", "do"] for c in self.calls()))  # no new agent
        self.assertEqual(bhc.cards_by_terminal()["free-1"], cid)

    def test_records_the_adopted_agent_so_its_session_reopens_with_it(self):
        cid = json.loads(self.adopt("free-cursor-1")[1])["id"]
        self.assertEqual(store.find(store.read(), cid)["agent"], {"key": "cursor", "argv": ["agent"]})
        cid = json.loads(self.adopt("free-1")[1])["id"]
        self.assertNotIn("agent", store.find(store.read(), cid))  # no app reported: my-board's default

    def test_refuses_a_cards_agent(self):
        self.assertEqual(self.adopt("c1-agent")[0], 2)  # labeled herdr.board=c1
        store.mutate(lambda tasks: store.sessions(store.find(tasks, "c1")).append({"terminal": "free-2"}))
        self.assertEqual(self.adopt("free-2")[0], 2)  # recorded in a card's sessions
        self.assertEqual(len(store.read()), 1)

    def test_refuses_the_orchestrator_side_chats_shells_and_empty_titles(self):
        for t in ("global-1", "side-1", "loose-1", "shell-1", "dead-1", "host/t1"):
            self.assertEqual(self.adopt(t)[0], 2, t)
        self.assertEqual(self.adopt("free-1", "  ")[0], 2)
        self.assertEqual(len(store.read()), 1)
        self.assertFalse(any(c[:2] == ["hc", "label"] for c in self.calls()))


if __name__ == "__main__":
    unittest.main()
