"""Herdr's task daemon: tracks agent sessions, unblocks questions, verifies and merges Herdr changes.

The daemon follows `hc events --json` and keeps one task per agent session: working while
the agent works, blocked while it waits on Anil, done when its turn ends, and closed (off
the board) when its terminal closes or its agent exits.

On agent events and periodic reconciliation, detached `herdr-task` workers:
  - `unblock`: escalate permission/auth prompts to Anil, or ask Neon to answer clear questions.
  - `verify`: run deterministic checks (`herdr-app check`, JSON/Python checks, unit tests) and
    an independent cross-model critic on changes in `~/.config/herdr-app` (worktree branches
    or directly on `main`), sending `FIX` feedback back to the agent or committing/merging &
    pushing on `PASS`.
  - `reconcile`: reconcile any unmerged changes in `~/.config/herdr-app` once no agent is
    actively editing them.
"""

from __future__ import annotations

import argparse
import json
import os
import queue
import sqlite3
import subprocess
import sys
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Callable

from herdr_git import (
    HERDR_REPO,
    branch_diff,
    commit_and_push_main,
    default_commit_subject,
    find_bin,
    git,
    list_worktrees,
    main_diff,
    ref_sha,
    repo_context,
    run_tree_checks,
    squash_merge_branch,
)
from herdr_pr_watch import (
    PR_WATCH_SEC,
    action_pr_watch,
    init_pr_watch_schema,
    is_pr_watch_enabled,
    notify_anil,
    list_pr_watches,
    pr_watch_status,
    reset_pr_watch,
    set_pr_watch_paused,
    watch_pr,
)
from herdr_workers import (
    ask_neon_unblock,
    check_branch_goal,
    looks_like_permission_prompt,
    question_fingerprint,
    run_critic,
)

DB_PATH = Path(os.environ.get("HERDR_TASKS_DB") or Path.home() / ".local" / "share" / "herdr-app" / "tasks.db")
HERDR_TASK_BIN = str(Path(__file__).resolve().parent / "herdr-task")
DAEMON_LABEL = "com.anil.herdr-task-daemon"
HEARTBEAT_SEC = 15
STALE_SEC = 120
DEBOUNCE_SEC = 15
RECONCILE_SEC = 60
SETTLE_SEC = 300  # `herdr-task settle` also runs on every status change
RECONNECT_SEC = 5
MAX_CRITIC_ROUNDS = 2
MAX_GOAL_CHECK_ROUNDS = 2
ACTIVE = ("working", "blocked")
ALL_CMDS = ("unblock", "verify")
NEEDS = {
    "permission": "Waiting on your permission",
    "question": "Asked you a question",
    "auth": "Needs you to log in",
}
# How each agent resumes a conversation, from the label or argv that names it.
# Codex must run with --no-daemon so its commands stay inside hc (see `hc --skill`).
RESUME = {
    "claude-code": lambda cid: ["claude", "--resume", cid],
    "codex": lambda cid: ["codex", "--no-daemon", "resume", cid],
    "cursor": lambda cid: ["cursor-agent", "--resume", cid],
}


def now_ms() -> int:
    return int(time.time() * 1000)


def log(msg: str) -> None:
    print(f"{time.strftime('%Y-%m-%d %H:%M:%S')} [herdr-tasks] {msg}", flush=True)


def find_hc() -> str:
    found = find_bin("hc")
    if not found:
        raise FileNotFoundError("hc (herdr-core) not found on PATH or in ~/.local/bin")
    return found


# ---- store ----------------------------------------------------------------------------

SCHEMA = """
create table if not exists tasks (
  id text primary key,
  terminal text,
  space text,
  title text not null,
  agent text,
  conversation text,
  folder text,
  status text not null,
  needs_you text,
  note text,
  created_at integer not null,
  updated_at integer not null,
  done_at integer,
  neon_asked_hash text,
  critic_rounds integer default 0,
  reviewed_fingerprint text,
  merged_sha text,
  goal_check_rounds integer default 0,
  goal_checked_fingerprint text
);
create index if not exists tasks_terminal on tasks(terminal);
create table if not exists meta (key text primary key, value text);
"""

MIGRATIONS = (
    ("neon_asked_hash", "text"),
    ("critic_rounds", "integer default 0"),
    ("reviewed_fingerprint", "text"),
    ("merged_sha", "text"),
    ("goal_check_rounds", "integer default 0"),
    ("goal_checked_fingerprint", "text"),
)


class Store:
    def __init__(self, path: Path = DB_PATH) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(str(path), timeout=15.0)
        self.db.row_factory = sqlite3.Row
        self.db.executescript(SCHEMA)
        existing = {row["name"] for row in self.db.execute("pragma table_info(tasks)").fetchall()}
        for col, spec in MIGRATIONS:
            if col not in existing:
                self.db.execute(f"alter table tasks add column {col} {spec}")
        self.db.commit()
        init_pr_watch_schema(self.db)

    def by_terminal(self, terminal: str) -> dict[str, Any] | None:
        row = self.db.execute(
            "select * from tasks where terminal = ? order by created_at desc, rowid desc limit 1", (terminal,)
        ).fetchone()
        return dict(row) if row else None

    def get(self, task_id: str) -> dict[str, Any] | None:
        row = self.db.execute("select * from tasks where id = ?", (task_id,)).fetchone()
        return dict(row) if row else None

    def create(self, **fields: Any) -> dict[str, Any]:
        at = fields.pop("at", None) or now_ms()
        task = {"id": "t-" + uuid.uuid4().hex[:8], "created_at": at, "updated_at": at, **fields}
        cols = ", ".join(task)
        self.db.execute(f"insert into tasks ({cols}) values ({', '.join('?' for _ in task)})", tuple(task.values()))
        self.db.commit()
        return task

    def update(self, task_id: str, **fields: Any) -> None:
        fields.setdefault("updated_at", now_ms())
        sets = ", ".join(f"{k} = ?" for k in fields)
        self.db.execute(f"update tasks set {sets} where id = ?", (*fields.values(), task_id))
        self.db.commit()

    def open(self, terminal: str | None = None) -> list[dict[str, Any]]:
        """Tasks not closed yet: all of them, or those on one terminal."""
        if terminal is None:
            rows = self.db.execute("select * from tasks where status != 'closed'").fetchall()
        else:
            rows = self.db.execute(
                "select * from tasks where status != 'closed' and terminal = ?", (terminal,)
            ).fetchall()
        return [dict(r) for r in rows]

    def recent(self, limit: int = 200) -> list[dict[str, Any]]:
        rows = self.db.execute("select * from tasks order by updated_at desc, rowid desc limit ?", (limit,)).fetchall()
        return [dict(r) for r in rows]

    def get_meta(self, key: str) -> str | None:
        row = self.db.execute("select value from meta where key = ?", (key,)).fetchone()
        return row["value"] if row else None

    def set_meta(self, key: str, value: str) -> None:
        self.db.execute("insert or replace into meta (key, value) values (?, ?)", (key, value))
        self.db.commit()

    def del_meta(self, key: str) -> None:
        self.db.execute("delete from meta where key = ?", (key,))
        self.db.commit()


# ---- terminal facts & hc helpers -------------------------------------------------------


def is_agent(t: dict[str, Any]) -> bool:
    """A local agent session Anil started: it reports a status and no agent started it."""
    return bool((t.get("status") or {}).get("app")) and not t.get("parent") and t.get("state", "live") == "live"


def terminal_cwd(t: dict[str, Any] | None) -> str | None:
    """Live folder of a terminal: `hc get` reports current folder in `foreground.cwd`, falling back to launch `cwd`."""
    if not t:
        return None
    return (t.get("foreground") or {}).get("cwd") or t.get("cwd")


def facts(t: dict[str, Any]) -> dict[str, Any]:
    """What a task keeps from its terminal: title, space, folder, agent and conversation."""
    labels = t.get("labels") or {}
    app = (t.get("status") or {}).get("app")
    conversation = labels.get("claude.session") or labels.get("cursor.session") or _argv_conversation(t)
    return {
        "title": labels.get("claude.title") or t.get("title") or labels.get("where") or t.get("address", ""),
        "space": labels.get("herdr.space"),
        "folder": terminal_cwd(t),
        "agent": app,
        "conversation": conversation,
    }


def _argv_conversation(t: dict[str, Any]) -> str | None:
    argv = (t.get("foreground") or {}).get("argv") or []
    for flag in ("--resume", "resume"):
        if flag in argv and argv.index(flag) + 1 < len(argv):
            return argv[argv.index(flag) + 1]
    return None


def hc_ls() -> list[dict[str, Any]]:
    try:
        r = subprocess.run([find_hc(), "ls", "--json"], capture_output=True, text=True, timeout=15)
    except (OSError, subprocess.SubprocessError):
        return []
    if r.returncode != 0:
        return []
    try:
        data = json.loads(r.stdout)
    except ValueError:
        return []
    if isinstance(data, list):
        return data
    if isinstance(data, dict) and isinstance(data.get("terminals"), list):
        return data["terminals"]
    return []


def hc_get(address: str) -> dict[str, Any] | None:
    try:
        r = subprocess.run([find_hc(), "get", address, "--json"], capture_output=True, text=True, timeout=15)
    except (OSError, subprocess.SubprocessError):
        return None
    if r.returncode != 0:
        return None
    try:
        return json.loads(r.stdout)
    except ValueError:
        return None


def hc_read(address: str, lines: int = 90) -> str:
    r = subprocess.run([find_hc(), "read", address, "--lines", str(lines)], capture_output=True, text=True, timeout=20)
    if r.returncode != 0:
        raise RuntimeError((r.stderr or r.stdout).strip() or f"hc read {address} failed")
    return r.stdout


def hc_send(address: str, text: str, *, force: bool = False) -> None:
    """Send text to a terminal via `hc send`. Timeout >= 75s allows hc's 60s draft-wait pause."""
    cmd = [find_hc(), "send"]
    if force:
        cmd.append("--force")
    cmd += [address, text]
    r = subprocess.run(cmd, capture_output=True, text=True, timeout=75)
    if r.returncode != 0:
        raise RuntimeError((r.stderr or r.stdout).strip() or f"hc send {address} failed")


def hc_send_blocked(address: str, text: str) -> None:
    """Answer a non-permission question on a `blocked` terminal (`hc send` requires `--force` when blocked)."""
    hc_send(address, text, force=True)


# ---- tracker ---------------------------------------------------------------------------


class Tracker:
    """Applies terminal facts to tasks. `lookup(address)` returns a terminal's full record."""

    def __init__(self, store: Store, lookup: Callable[[str], dict[str, Any] | None], clock: Callable[[], int] = now_ms) -> None:
        self.store = store
        self.lookup = lookup
        self.clock = clock

    def snapshot(self, terminals: list[dict[str, Any]]) -> None:
        """On start and reconnect: track every live agent session that has done anything,
        and close tasks whose session is gone."""
        agents = {t["address"]: t for t in terminals if is_agent(t)}
        for t in agents.values():
            self.apply(t, at=t.get("status_ms"))
        for task in self.store.open():
            if task["terminal"] not in agents:
                self.close(task, "Session closed")

    def event(self, msg: dict[str, Any]) -> None:
        ev = msg.get("params") or {}
        address, kind = ev.get("terminal"), ev.get("type")
        if not address:
            return
        if kind in ("finished", "removed", "lost"):
            for task in self.store.open(address):
                self.close(task, "Session closed")
            return
        if kind == "status":
            t = self.lookup(address)
            if t is None:
                return
            if not (t.get("status") or {}).get("app"):  # the agent exited; the shell is back
                for task in self.store.open(address):
                    self.close(task, "Agent exited")
                return
            if is_agent(t):
                self.apply(t)

    def apply(self, t: dict[str, Any], at: int | None = None) -> None:
        status = t.get("status") or {}
        state = status.get("state")
        info = facts(t)
        task = self.store.by_terminal(t["address"])
        # A new conversation in the same terminal is a new task once the old one ended.
        # Cursor rotates cursor.session UUIDs across turns in the same session, so update it in place.
        if (
            task
            and info["agent"] != "cursor"
            and task["status"] not in ACTIVE
            and info["conversation"]
            and task["conversation"] not in (None, info["conversation"])
        ):
            task = None
        if task is None:
            # An agent that has done nothing yet (opened, no prompt) is not a task.
            if state not in ACTIVE and int(t.get("turn") or 0) < 1:
                return
            task = self.store.create(terminal=t["address"], status="working", at=at or self.clock(), **info)
            log(f"tracking {t['address']} as {task['id']}: {info['title']}")
        when = at or self.clock()
        fields: dict[str, Any] = {k: v for k, v in info.items() if v}
        if state == "working":
            fields.update(status="working", needs_you=None, note="Working", done_at=None)
        elif state == "blocked":
            fields.update(status="blocked", needs_you=NEEDS.get(status.get("kind") or "", "Needs you"), note=None, done_at=None)
        elif state == "error":
            fields.update(status="blocked", needs_you="Stopped with an error", note=None, done_at=None)
        elif state in ("done", "idle") and task["status"] != "done":
            fields.update(status="done", needs_you=None, note="Finished", done_at=when)
        # Only a change of status moves a task up the list; a new title alone does not.
        changed = fields.get("status") not in (None, task["status"])
        self.store.update(task["id"], updated_at=when if changed else task["updated_at"], **fields)

    def close(self, task: dict[str, Any], note: str) -> None:
        self.store.update(task["id"], status="closed", needs_you=None, note=note, done_at=self.clock())


# ---- action dispatcher & daemon --------------------------------------------------------


def command_for(prev: str | None, state: str | None) -> str | None:
    """Action worker command for a terminal state transition."""
    if state == prev:
        return None
    if state == "blocked":
        return "unblock"
    if state in ("done", "idle") and prev in ACTIVE:
        return "verify"
    return None


class ActionDispatcher:
    """Queues detached `herdr-task` workers per terminal lane with debouncing and serialization."""

    def __init__(
        self,
        spawn: Callable[[list[str]], Any] | None = None,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self.spawn = spawn or self._spawn
        self.clock = clock
        self.status: dict[str, str | None] = {}
        self.turns: dict[str, int] = {}
        self.in_flight: dict[str, float] = {}
        self.running: dict[str, Any] = {}
        self.waiting: dict[str, list[list[str]]] = {}
        self.settle_again = False

    @staticmethod
    def _spawn(args: list[str]) -> subprocess.Popen[bytes]:
        return subprocess.Popen(
            [HERDR_TASK_BIN, *args, "--quiet"],
            stdin=subprocess.DEVNULL,
            start_new_session=True,
        )

    def start(self, key: str, args: list[str], lane: str | None = None) -> bool:
        now = self.clock()
        if key in self.in_flight and now - self.in_flight[key] < DEBOUNCE_SEC:
            return False
        self.in_flight[key] = now
        lane = lane or key
        queued = self.waiting.setdefault(lane, [])
        if not queued or queued[-1] != args:
            queued.append(args)
        self.drain()
        return True

    def _busy(self, lane: str) -> bool:
        worker = self.running.get(lane)
        if worker is not None and worker.poll() is None:
            return True
        self.running.pop(lane, None)
        return False

    def drain(self) -> None:
        if self.settle_again and self.clock() - self.in_flight.get("settle", 0) >= DEBOUNCE_SEC:
            self.settle()
        for lane in list(self.waiting):
            while self.waiting.get(lane) and not self._busy(lane):
                args = self.waiting[lane].pop(0)
                try:
                    worker = self.spawn(args)
                except OSError as e:
                    log(f"failed to start {' '.join(args)}: {e}")
                    continue
                if worker is not None:
                    self.running[lane] = worker
            if not self.waiting.get(lane):
                self.waiting.pop(lane, None)

    def reconcile(self) -> None:
        self.start("reconcile", ["reconcile"])

    def pr_watch(self) -> None:
        self.start("pr-watch", ["pr-watch", "run"])

    def settle(self) -> None:
        # A change inside the debounce still gets one scan once it ends.
        self.settle_again = not self.start("settle", ["settle"])

    def dispatch(self, address: str, prev: str | None, status: dict[str, Any], *, new_turn: bool = False) -> None:
        state = status.get("state")
        if state == "working":
            for other in ALL_CMDS:
                self.in_flight.pop(f"{other}:{address}", None)
            return
        cmd = command_for(prev, state)
        if not cmd:
            return
        for other in ALL_CMDS:
            if other != cmd or new_turn:
                self.in_flight.pop(f"{other}:{address}", None)
        args = [cmd, "--terminal", address]
        if cmd == "unblock" and status.get("kind"):
            args += ["--kind", str(status["kind"])]
        if self.start(f"{cmd}:{address}", args, lane=address):
            log(f"{state} on {address} -> {cmd}")

    def snapshot(self, terminals: list[dict[str, Any]], store: Store) -> None:
        for t in terminals:
            if not is_agent(t):
                continue
            address = t["address"]
            status = t.get("status") or {}
            state = status.get("state")
            turn = int(t.get("turn") or 0)
            stopped = state in ("done", "idle", "blocked")
            if address in self.status:
                gap_turn = stopped and turn > self.turns.get(address, turn)
                prev = "working" if gap_turn else self.status[address]
                self.dispatch(address, prev, status, new_turn=gap_turn)
                continue
            stored = store.by_terminal(address)
            if stored and stored["status"] == "working" and stopped and turn >= 1:
                self.dispatch(address, "working", status)
        self.status = {t["address"]: (t.get("status") or {}).get("state") for t in terminals if is_agent(t)}
        self.turns = {t["address"]: int(t.get("turn") or 0) for t in terminals if is_agent(t)}

    def handle_event(self, msg: dict[str, Any], lookup: Callable[[str], dict[str, Any] | None]) -> None:
        ev = msg.get("params") or {}
        address, kind, data = ev.get("terminal"), ev.get("type"), ev.get("data") or {}
        if not address:
            return
        if kind in ("finished", "removed", "lost"):
            self.status.pop(address, None)
            self.turns.pop(address, None)
            self.reconcile()
            return
        if kind == "turn" and "turn" in data:
            self.turns[address] = int(data["turn"])
            return
        if kind != "status":
            return
        status = data.get("status") or {}
        if not status:
            t = lookup(address)
            if not t or not is_agent(t):
                self.status.pop(address, None)
                return
            status = t.get("status") or {}
        prev = self.status.get(address)
        self.status[address] = status.get("state")
        self.settle()  # new activity can un-settle a thread at once
        self.dispatch(address, prev, status)


# ---- action workers: unblock, verify, reconcile ---------------------------------------


def _format_failures(failures: list[dict[str, str]]) -> str:
    return "\n".join(f"- {f['target']}: {f['output'][:400]}" for f in failures[:5])


def _active_terminals_in(
    worktree_path: str | Path,
    terminals: list[dict[str, Any]],
    *,
    ignore_terminal: str | None = None,
) -> list[str]:
    """Return addresses of live agents currently `working` inside `worktree_path`."""
    target = os.path.realpath(str(worktree_path))
    busy: list[str] = []
    for t in terminals:
        addr = t.get("address")
        if not addr or addr == ignore_terminal:
            continue
        if t.get("state", "live") != "live" or t.get("parent"):
            continue
        # `hc ls --json` uses string `status` ("working"), whereas `hc get` uses dict `{"state": "working"}`.
        st = t.get("status")
        state = st.get("state") if isinstance(st, dict) else st
        if state != "working":
            continue
        cwd = terminal_cwd(t)
        if not cwd or not os.path.isdir(cwd):
            continue
        real_cwd = os.path.realpath(cwd)
        if real_cwd == target or real_cwd.startswith(target + os.sep):
            busy.append(addr)
    return busy


def action_unblock(
    store: Store,
    terminal: str,
    *,
    kind: str | None = None,
    lookup: Callable[[str], dict[str, Any] | None] = hc_get,
    reader: Callable[[str, int], str] = hc_read,
    sender: Callable[[str, str], None] = hc_send_blocked,
    unblocker: Callable[[str, str, str], dict[str, Any]] = ask_neon_unblock,
) -> dict[str, Any]:
    """Handle a blocked agent: escalate permission/auth prompts; ask Neon on genuine questions."""
    task = store.by_terminal(terminal)
    t = lookup(terminal)
    if not t or not is_agent(t):
        return {"handled": False, "why": "terminal is not a live agent"}
    status = t.get("status") or {}
    eff_kind = status.get("kind") or kind

    if eff_kind in ("permission", "auth"):
        reason = NEEDS.get(eff_kind, "Needs your approval")
        if task:
            store.update(task["id"], status="blocked", needs_you=reason, note=reason)
        return {"handled": False, "escalated": True, "why": reason}

    try:
        output_tail = reader(terminal, 90)
    except RuntimeError as e:
        return {"handled": False, "why": str(e)}

    if looks_like_permission_prompt(output_tail):
        reason = "Permission or trust prompt waiting for your approval"
        if task:
            store.update(task["id"], status="blocked", needs_you=reason, note=reason)
        return {"handled": False, "escalated": True, "why": reason}

    fp = question_fingerprint(output_tail)
    if task and fp == task.get("neon_asked_hash"):
        return {"handled": False, "skipped": True, "why": "already asked Neon for this question"}

    folder = (task or {}).get("folder") or terminal_cwd(t) or ""
    title = (task or {}).get("title") or facts(t)["title"]
    if task:
        store.update(task["id"], neon_asked_hash=fp, note="Asking Neon to unblock…")

    res = unblocker(title, folder, output_tail)

    fresh = lookup(terminal)
    if not fresh or (fresh.get("status") or {}).get("state") != "blocked":
        return {"handled": False, "why": "terminal is no longer blocked"}

    if res.get("answer"):
        answer = res["answer"]
        try:
            current_tail = reader(terminal, 90)
            if question_fingerprint(current_tail) != fp:
                return {"handled": False, "why": "screen changed while Neon was answering"}
            sender(terminal, answer)
        except RuntimeError as e:
            if task:
                store.update(task["id"], status="blocked", needs_you=f"Neon answered but send failed: {e}")
            return {"handled": False, "why": str(e)}
        if task:
            store.update(task["id"], status="working", needs_you=None, note=f"Neon answered: {answer[:140]}")
        log(f"unblocked {terminal} via Neon")
        return {"handled": True, "answered": True, "answer": answer}

    why = res.get("why") or "Needs your decision"
    if task:
        store.update(task["id"], status="blocked", needs_you=why[:240], note=f"Needs you: {why[:140]}")
    return {"handled": True, "answered": False, "escalated": True, "why": why}


def _branch_assessments(store: Store) -> dict[str, dict[str, Any]]:
    raw = store.get_meta("branch_assessments")
    if not raw:
        return {}
    try:
        data = json.loads(raw)
        return data if isinstance(data, dict) else {}
    except ValueError:
        return {}


def _save_branch_assessment(store: Store, branch: str, record: dict[str, Any]) -> None:
    all_records = _branch_assessments(store)
    all_records[branch] = record
    store.set_meta("branch_assessments", json.dumps(all_records))


SHELLS = {"zsh", "bash", "sh", "fish", "dash", "ksh", "tcsh", "csh", "pwsh"}


def _live_terminal_in(
    worktree_path: str | Path,
    terminals: list[dict[str, Any]],
    *,
    ignore_terminal: str | None = None,
) -> str | None:
    """Return the first live, idle/done agent terminal (never a shell or blocked agent) inside `worktree_path`."""
    target = os.path.realpath(str(worktree_path))
    for t in terminals:
        addr = t.get("address")
        if not addr or addr == ignore_terminal or t.get("state", "live") != "live" or t.get("parent"):
            continue
        st = t.get("status")
        if isinstance(st, dict):
            app, state = st.get("app"), st.get("state")
        else:
            app, state = t.get("agent"), st
        if not app or str(app).lower() in SHELLS or state not in ("done", "idle"):
            continue
        cwd = terminal_cwd(t)
        if not cwd or not os.path.isdir(cwd):
            continue
        real_cwd = os.path.realpath(cwd)
        if real_cwd == target or real_cwd.startswith(target + os.sep):
            return addr
    return None


def _check_goal_before_finish(
    store: Store,
    *,
    repo: Path,
    branch: str,
    folder: str,
    title: str,
    author: str,
    stat: str,
    commits: str,
    dirty: bool,
    fingerprint: str,
    trigger_terminal: str | None = None,
    force: bool = False,
    reader: Callable[[str, int], str] = hc_read,
    sender: Callable[[str, str], None] = hc_send,
    goal_check_fn: Callable[..., dict[str, Any]] = check_branch_goal,
) -> dict[str, Any]:
    """Check with an agent before declaring a branch's goal finished and merging it."""
    task = store.by_terminal(trigger_terminal) if trigger_terminal else None
    output_tail: str | None = None
    if trigger_terminal:
        try:
            output_tail = reader(trigger_terminal, 120)
        except RuntimeError:
            output_tail = None

    cache_key = f"{fingerprint}:{question_fingerprint(output_tail or '')}"
    cached = _branch_assessments(store).get(branch)
    if not force and cached and cached.get("cache_key") == cache_key:
        verdict = cached.get("verdict", "NEEDS_USER")
        status_map = {"READY": "ready", "OBSOLETE": "obsolete", "NEEDS_USER": "needs_user", "ASK_AGENT": "needs_user"}
        return {"ok": verdict == "READY", "status": status_map.get(verdict, "needs_user"), "cached": True, **cached}

    # Reset ask rounds whenever the branch's git state (fingerprint) moves forward.
    prev_fp = cached.get("fingerprint") if cached else None
    prior_rounds = int(cached.get("ask_rounds") or 0) if (cached and prev_fp == fingerprint) else 0
    if task and prev_fp != fingerprint:
        store.update(task["id"], goal_check_rounds=0)

    if task:
        store.update(task["id"], note=f"Checking if goal for {branch} is complete…")

    recent = git(repo, "log", "-n", "10", "--oneline", "--no-color", check=False).stdout.strip()
    res = goal_check_fn(
        author=author or (task or {}).get("agent") or "",
        branch=branch,
        title=title or f"Branch {branch}",
        folder=folder,
        stat=stat,
        commits=commits,
        dirty=dirty,
        recent_commits=recent,
        output_tail=output_tail,
    )
    verdict = res.get("verdict", "NEEDS_USER")
    message = res.get("message") or ""
    reviewer = res.get("reviewer", "agent")
    record: dict[str, Any] = {
        "verdict": verdict,
        "message": message,
        "reviewer": reviewer,
        "fingerprint": fingerprint,
        "cache_key": cache_key,
        "ask_rounds": prior_rounds,
        "checked_at": now_ms(),
    }

    if verdict == "READY":
        record["ask_rounds"] = 0
        _save_branch_assessment(store, branch, record)
        if task:
            store.update(task["id"], goal_check_rounds=0, goal_checked_fingerprint=cache_key)
        return {"ok": True, **record}

    if verdict == "ASK_AGENT":
        if trigger_terminal and prior_rounds < MAX_GOAL_CHECK_ROUNDS:
            next_round = prior_rounds + 1
            prompt = (
                f"[herdr-task] Before I merge `{branch}`, please check your goal for this branch "
                f"(check {next_round}/{MAX_GOAL_CHECK_ROUNDS}):\n"
                f"{message}\n\n"
                f"If anything remains, finish and commit it now; otherwise reply confirming the goal is complete and ready to merge."
            )
            try:
                sender(trigger_terminal, prompt)
                record["ask_rounds"] = next_round
                _save_branch_assessment(store, branch, record)
                if task:
                    store.update(
                        task["id"],
                        status="working",
                        goal_check_rounds=next_round,
                        goal_checked_fingerprint=cache_key,
                        needs_you=None,
                        note=f"Checked with agent on {branch} ({next_round}/{MAX_GOAL_CHECK_ROUNDS})",
                    )
                log(f"asked {trigger_terminal} to confirm goal for {branch}")
                return {"ok": False, "status": "checking_with_agent", **record}
            except RuntimeError:
                pass
        _save_branch_assessment(store, branch, record)
        if task:
            store.update(task["id"], goal_checked_fingerprint=cache_key, needs_you=f"Goal unconfirmed ({branch}): {message[:180]}")
        return {"ok": False, "status": "needs_user", **record}

    _save_branch_assessment(store, branch, record)
    if verdict == "OBSOLETE":
        if task:
            store.update(task["id"], goal_checked_fingerprint=cache_key, note=f"Obsolete: {message[:140]}")
        return {"ok": False, "status": "obsolete", **record}

    if task:
        store.update(task["id"], goal_checked_fingerprint=cache_key, needs_you=f"Needs you ({branch}): {message[:180]}")
    return {"ok": False, "status": "needs_user", **record}


def reconcile_main_repo(
    store: Store,
    *,
    repo: Path = HERDR_REPO,
    force: bool = False,
    ignore_terminal: str | None = None,
    trigger_terminal: str | None = None,
    author: str = "",
    context: str = "",
    skip_critic: bool = False,
    skip_goal_check: bool = False,
    push: bool = True,
    list_terminals: Callable[[], list[dict[str, Any]]] = hc_ls,
    reader: Callable[[str, int], str] = hc_read,
    sender: Callable[[str, str], None] = hc_send,
    critic_fn: Callable[..., dict[str, Any]] = run_critic,
    goal_check_fn: Callable[..., dict[str, Any]] = check_branch_goal,
) -> dict[str, Any]:
    """Verify, review, commit, and push dirty changes directly on `main` in `~/.config/herdr-app`."""
    if not force:
        busy = _active_terminals_in(repo, list_terminals(), ignore_terminal=ignore_terminal)
        if busy:
            return {"status": "deferred", "why": f"agent working in main checkout ({', '.join(busy)})"}

    info = main_diff(repo)
    if not info["dirty"]:
        store.del_meta("main_last_error")
        return {"status": "clean"}

    fp = info["fingerprint"]
    if not force and fp == store.get_meta("main_reviewed_fingerprint"):
        return {"status": "skipped", "why": "unchanged dirty state already reviewed"}

    task = store.by_terminal(trigger_terminal) if trigger_terminal else None

    if trigger_terminal and not skip_goal_check:
        goal = _check_goal_before_finish(
            store,
            repo=repo,
            branch="main",
            folder=str(repo),
            title=context or (task or {}).get("title") or "Changes on main",
            author=author or (task or {}).get("agent") or "",
            stat=info["stat"],
            commits="(uncommitted changes on main)",
            dirty=True,
            fingerprint=fp,
            trigger_terminal=trigger_terminal,
            force=force,
            reader=reader,
            sender=sender,
            goal_check_fn=goal_check_fn,
        )
        if not goal.get("ok"):
            return goal

    if task:
        store.update(task["id"], note="Checking Herdr changes…")

    checked, failures = run_tree_checks(repo, info["all_files"])
    if failures:
        summary = _format_failures(failures)
        store.set_meta("main_reviewed_fingerprint", fp)
        store.set_meta("main_last_error", f"Checks failed: {failures[0]['target']}")
        if trigger_terminal and task and int(task.get("critic_rounds") or 0) < MAX_CRITIC_ROUNDS:
            rounds = int(task.get("critic_rounds") or 0) + 1
            msg = (
                f"[herdr-task] Verification checks failed on ~/.config/herdr-app (round {rounds}/{MAX_CRITIC_ROUNDS}):\n"
                f"{summary}\n\nFix these failures so herdr-task can commit and push cleanly."
            )
            try:
                sender(trigger_terminal, msg)
                store.update(task["id"], status="working", critic_rounds=rounds, needs_you=None, note=f"Sent check failures (round {rounds})")
                return {"status": "fix_sent", "checked": checked, "failures": failures}
            except RuntimeError:
                pass
        if task:
            store.update(task["id"], needs_you=f"Checks failed: {failures[0]['target']}", note=summary[:160])
        return {"status": "check_failed", "checked": checked, "failures": failures}

    commit_subject = default_commit_subject(info["all_files"])
    commit_body = ""
    reviewer = "deterministic"

    if not skip_critic:
        if task:
            store.update(task["id"], note="Running independent review…")
        recent = git(repo, "log", "-n", "6", "--oneline", "--no-color", check=False).stdout.strip()
        review = critic_fn(
            author=author or (task or {}).get("agent") or "",
            context=context or (task or {}).get("title") or f"Reconciling {len(info['all_files'])} changed files on main",
            folder=str(repo),
            stat=info["stat"],
            commits="(uncommitted changes on main)",
            patch=info["patch"],
            recent_commits=recent,
        )
        verdict = review.get("verdict", "ESCALATE")
        reviewer = review.get("reviewer", "critic")
        review_summary = review.get("summary") or ""

        if verdict == "FIX":
            store.set_meta("main_reviewed_fingerprint", fp)
            store.set_meta("main_last_error", f"Critic requested fixes: {review_summary[:120]}")
            if trigger_terminal and task and int(task.get("critic_rounds") or 0) < MAX_CRITIC_ROUNDS:
                rounds = int(task.get("critic_rounds") or 0) + 1
                msg = (
                    f"[herdr-task] Independent review ({reviewer}) found issues (round {rounds}/{MAX_CRITIC_ROUNDS}):\n"
                    f"{review_summary}\n\nApply minimal fixes so herdr-task can commit and push cleanly."
                )
                try:
                    sender(trigger_terminal, msg)
                    store.update(task["id"], status="working", critic_rounds=rounds, needs_you=None, note=f"Critic requested fixes (round {rounds})")
                    return {"status": "fix_sent", "verdict": "FIX", "reviewer": reviewer, "summary": review_summary}
                except RuntimeError:
                    pass
            if task:
                store.update(task["id"], needs_you=f"Review requested fixes: {review_summary[:180]}", note=f"Critic FIX ({reviewer})")
            return {"status": "fix_needed", "verdict": "FIX", "reviewer": reviewer, "summary": review_summary}

        if verdict != "PASS":
            store.set_meta("main_reviewed_fingerprint", fp)
            store.set_meta("main_last_error", f"Review escalated: {review_summary[:120]}")
            if task:
                store.update(task["id"], needs_you=f"Review escalated: {review_summary[:180]}", note=f"Escalated ({reviewer})")
            return {"status": "escalated", "verdict": verdict, "reviewer": reviewer, "summary": review_summary}

        if review.get("commit_title"):
            commit_subject = review["commit_title"]
        commit_body = review_summary

    res = commit_and_push_main(
        repo,
        commit_subject,
        commit_body,
        expected_fingerprint=fp,
        push=push,
    )
    if res.get("committed"):
        head = res["head"]
        store.del_meta("main_reviewed_fingerprint")
        store.del_meta("main_last_error")
        store.set_meta("main_last_commit", head)
        note = f"Committed {head[:7]}" + (" and pushed" if res.get("pushed") else "")
        if res.get("push_error"):
            note += f" (push failed: {res['push_error'][:80]})"
            store.set_meta("main_last_error", f"Push failed: {res['push_error'][:120]}")
        if task:
            store.update(task["id"], merged_sha=head, needs_you=None, note=note, critic_rounds=0)
        log(f"main reconciled: {note} ({reviewer})")
        return {"status": "committed", "reviewer": reviewer, **res}

    return {"status": "not_committed", **res}


def _reconcile_worktree(
    store: Store,
    ctx: dict[str, Any],
    *,
    trigger_terminal: str | None = None,
    author: str = "",
    title: str = "",
    skip_critic: bool = False,
    skip_goal_check: bool = False,
    allow_merge: bool = True,
    force: bool = False,
    push: bool = True,
    reader: Callable[[str, int], str] = hc_read,
    sender: Callable[[str, str], None] = hc_send,
    critic_fn: Callable[..., dict[str, Any]] = run_critic,
    goal_check_fn: Callable[..., dict[str, Any]] = check_branch_goal,
) -> dict[str, Any]:
    """Check goal completion with an agent, verify, squash-merge, and push one worktree branch."""
    repo, base, branch, worktree = ctx["repo"], ctx["base_branch"], ctx["branch"], ctx["worktree"]
    if not branch:
        return {"status": "skipped", "why": "detached HEAD worktree"}
    task = store.by_terminal(trigger_terminal) if trigger_terminal else None

    try:
        diff = branch_diff(repo, base, branch, worktree)
    except RuntimeError as e:
        # Unrelated history or missing ref: still consult the branch agent so Anil sees a real verdict.
        err = str(e)
        if not skip_goal_check:
            wt_status = git(worktree, "status", "--porcelain", check=False).stdout.strip() if os.path.isdir(worktree) else ""
            wt_log = git(worktree, "log", "-n", "5", "--oneline", "--no-color", check=False).stdout.strip() if os.path.isdir(worktree) else ""
            head_ref = ref_sha(repo, f"refs/heads/{branch}^{{commit}}") or "unknown"
            goal = _check_goal_before_finish(
                store,
                repo=Path(repo),
                branch=branch,
                folder=worktree,
                title=title or f"Branch {branch} ({err})",
                author=author,
                stat=f"({err})\n{wt_status}",
                commits=wt_log or f"({err})",
                dirty=bool(wt_status),
                fingerprint=f"{head_ref}:{question_fingerprint(wt_status)}",
                trigger_terminal=trigger_terminal,
                force=force,
                reader=reader,
                sender=sender,
                goal_check_fn=goal_check_fn,
            )
            return {"status": goal.get("status", "skipped"), "why": err, "assessment": goal}
        return {"status": "skipped", "why": err}

    if not diff["commits"] and not diff["patch"].strip() and not diff["dirty"]:
        _save_branch_assessment(
            store,
            branch,
            {"verdict": "OBSOLETE", "message": f"Already in {base} (0 commits ahead, clean worktree)", "reviewer": "git", "checked_at": now_ms()},
        )
        return {"status": "no_commits", "why": f"branch {branch} has no commits ahead of {base}"}

    head_sha = diff["head_sha"]
    dirty_fp = question_fingerprint(diff["dirty"]) if diff["dirty"] else "clean"

    if not skip_goal_check:
        goal = _check_goal_before_finish(
            store,
            repo=Path(repo),
            branch=branch,
            folder=worktree,
            title=title or f"Branch {branch}",
            author=author or (task or {}).get("agent") or "",
            stat=diff["stat"] or diff["dirty"],
            commits=diff["commits"],
            dirty=bool(diff["dirty"]),
            fingerprint=f"{head_sha}:{dirty_fp}",
            trigger_terminal=trigger_terminal,
            force=force,
            reader=reader,
            sender=sender,
            goal_check_fn=goal_check_fn,
        )
        if not goal.get("ok"):
            return goal

    if not allow_merge:
        return {"status": "ready_for_approval", "head_sha": head_sha, "why": "goal check passed; awaiting approval to merge legacy branch"}

    if diff["dirty"]:
        if trigger_terminal and task and int(task.get("critic_rounds") or 0) < MAX_CRITIC_ROUNDS:
            rounds = int(task.get("critic_rounds") or 0) + 1
            msg = (
                f"[herdr-task] Worktree `{worktree}` has uncommitted changes on `{branch}`.\n"
                f"Commit your intended changes on `{branch}` so herdr-task can review and merge them into `{base}`."
            )
            try:
                sender(trigger_terminal, msg)
                store.update(task["id"], status="working", critic_rounds=rounds, needs_you=None, note="Asked agent to commit branch")
                return {"status": "fix_sent", "why": "dirty worktree"}
            except RuntimeError:
                pass
        if task:
            store.update(task["id"], needs_you=f"Uncommitted changes in worktree on {branch}")
        return {"status": "dirty_worktree", "why": "worktree has uncommitted changes"}

    if task and task.get("reviewed_fingerprint") == head_sha:
        return {"status": "skipped", "why": f"commit {head_sha[:7]} already reviewed"}

    checked, failures = run_tree_checks(worktree, diff["changed_files"])
    if failures:
        summary = _format_failures(failures)
        if task:
            store.update(task["id"], reviewed_fingerprint=head_sha)
        if trigger_terminal and task and int(task.get("critic_rounds") or 0) < MAX_CRITIC_ROUNDS:
            rounds = int(task.get("critic_rounds") or 0) + 1
            msg = (
                f"[herdr-task] Verification checks failed on `{branch}` (round {rounds}/{MAX_CRITIC_ROUNDS}):\n"
                f"{summary}\n\nFix these failures and commit on `{branch}`."
            )
            try:
                sender(trigger_terminal, msg)
                store.update(task["id"], status="working", critic_rounds=rounds, needs_you=None, note=f"Sent check failures (round {rounds})")
                return {"status": "fix_sent", "checked": checked, "failures": failures}
            except RuntimeError:
                pass
        if task:
            store.update(task["id"], needs_you=f"Checks failed on {branch}: {failures[0]['target']}")
        return {"status": "check_failed", "checked": checked, "failures": failures}

    subject = title or default_commit_subject(diff["changed_files"])
    reviewer = "deterministic"
    if not skip_critic:
        recent = git(repo, "log", "-n", "6", "--oneline", "--no-color", check=False).stdout.strip()
        review = critic_fn(
            author=author or (task or {}).get("agent") or "",
            context=title or f"Branch {branch}",
            folder=worktree,
            stat=diff["stat"],
            commits=diff["commits"],
            patch=diff["patch"],
            recent_commits=recent,
        )
        verdict = review.get("verdict", "ESCALATE")
        reviewer = review.get("reviewer", "critic")
        review_summary = review.get("summary") or ""
        if verdict == "FIX":
            if task:
                store.update(task["id"], reviewed_fingerprint=head_sha)
            if trigger_terminal and task and int(task.get("critic_rounds") or 0) < MAX_CRITIC_ROUNDS:
                rounds = int(task.get("critic_rounds") or 0) + 1
                msg = (
                    f"[herdr-task] Independent review ({reviewer}) found issues on `{branch}` "
                    f"(round {rounds}/{MAX_CRITIC_ROUNDS}):\n{review_summary}\n\n"
                    f"Apply minimal fixes and commit on `{branch}`."
                )
                try:
                    sender(trigger_terminal, msg)
                    store.update(task["id"], status="working", critic_rounds=rounds, needs_you=None, note=f"Critic requested fixes (round {rounds})")
                    return {"status": "fix_sent", "verdict": "FIX", "reviewer": reviewer}
                except RuntimeError:
                    pass
            if task:
                store.update(task["id"], needs_you=f"Review requested fixes on {branch}: {review_summary[:180]}")
            return {"status": "fix_needed", "verdict": "FIX", "reviewer": reviewer, "summary": review_summary}
        if verdict != "PASS":
            if task:
                store.update(task["id"], reviewed_fingerprint=head_sha, needs_you=f"Review escalated: {review_summary[:180]}")
            return {"status": "escalated", "verdict": verdict, "reviewer": reviewer, "summary": review_summary}
        if review.get("commit_title"):
            subject = review["commit_title"]

    res = squash_merge_branch(
        repo,
        base,
        branch,
        worktree,
        subject,
        expected_sha=head_sha,
        push=push,
        remove_after=True,
    )
    if res.get("merged"):
        new_head = res["head"]
        note = f"Merged {new_head[:7]}" + (" and pushed" if res.get("pushed") else "")
        if res.get("push_error"):
            note += f" (push failed: {res['push_error'][:80]})"
        if task:
            store.update(task["id"], merged_sha=new_head, reviewed_fingerprint=head_sha, needs_you=None, note=note, critic_rounds=0)
        log(f"merged {branch} -> {new_head[:7]} ({reviewer})")
        return {"status": "merged", "reviewer": reviewer, **res}

    if task:
        store.update(task["id"], reviewed_fingerprint=head_sha, needs_you=f"Merge refused ({branch}): {res.get('why', 'unknown')}")
    return {"status": "merge_refused", **res}


def action_verify(
    store: Store,
    terminal: str,
    *,
    repo: Path = HERDR_REPO,
    lookup: Callable[[str], dict[str, Any] | None] = hc_get,
    list_terminals: Callable[[], list[dict[str, Any]]] = hc_ls,
    reader: Callable[[str, int], str] = hc_read,
    sender: Callable[[str, str], None] = hc_send,
    critic_fn: Callable[..., dict[str, Any]] = run_critic,
    goal_check_fn: Callable[..., dict[str, Any]] = check_branch_goal,
    skip_critic: bool = False,
    skip_goal_check: bool = False,
    push: bool = True,
) -> dict[str, Any]:
    """Check goal completion with an agent, verify & merge/commit after a Herdr agent finishes a turn."""
    t = lookup(terminal)
    task = store.by_terminal(terminal)
    folder = terminal_cwd(t) or (task or {}).get("folder")
    ctx = repo_context(folder, managed_repo=repo)
    if not ctx:
        return {"status": "ignored", "why": "terminal is not in ~/.config/herdr-app"}

    author = ((t or {}).get("status") or {}).get("app") or (task or {}).get("agent") or ""
    title = (task or {}).get("title") or (facts(t)["title"] if t else "")

    if ctx["is_main"]:
        return reconcile_main_repo(
            store,
            repo=Path(ctx["repo"]),
            ignore_terminal=terminal,
            trigger_terminal=terminal,
            author=author,
            context=title,
            skip_critic=skip_critic,
            skip_goal_check=skip_goal_check,
            push=push,
            list_terminals=list_terminals,
            reader=reader,
            sender=sender,
            critic_fn=critic_fn,
            goal_check_fn=goal_check_fn,
        )

    return _reconcile_worktree(
        store,
        ctx,
        trigger_terminal=terminal,
        author=author,
        title=title,
        skip_critic=skip_critic,
        skip_goal_check=skip_goal_check,
        push=push,
        reader=reader,
        sender=sender,
        critic_fn=critic_fn,
        goal_check_fn=goal_check_fn,
    )


def action_reconcile(
    store: Store,
    *,
    repo: Path = HERDR_REPO,
    force: bool = False,
    ignore_terminal: str | None = None,
    skip_critic: bool = False,
    skip_goal_check: bool = False,
    include_legacy: bool = False,
    push: bool = True,
    list_terminals: Callable[[], list[dict[str, Any]]] = hc_ls,
    reader: Callable[[str, int], str] = hc_read,
    sender: Callable[[str, str], None] = hc_send,
    critic_fn: Callable[..., dict[str, Any]] = run_critic,
    goal_check_fn: Callable[..., dict[str, Any]] = check_branch_goal,
) -> dict[str, Any]:
    """Reconcile unmerged changes on `main` and check each worktree branch with an agent before merging."""
    terminals = list_terminals()
    main_res = reconcile_main_repo(
        store,
        repo=repo,
        force=force,
        ignore_terminal=ignore_terminal,
        skip_critic=skip_critic,
        skip_goal_check=skip_goal_check,
        push=push,
        list_terminals=lambda: terminals,
        reader=reader,
        sender=sender,
        critic_fn=critic_fn,
        goal_check_fn=goal_check_fn,
    )

    worktree_results: list[dict[str, Any]] = []
    skipped_worktrees: list[dict[str, Any]] = []
    tracked_folders = {
        os.path.realpath(t["folder"])
        for t in store.recent(200)
        if t.get("folder") and os.path.isdir(t["folder"])
    }
    claude_wt_root = os.path.realpath(str(repo / ".claude" / "worktrees"))

    wts = list_worktrees(repo)
    base_branch = (wts[0]["branch"] if wts else None) or "main"
    for wt in wts[1:]:
        wt_path = wt["path"]
        branch = wt["branch"]
        real_wt = os.path.realpath(wt_path)
        if not branch:
            skipped_worktrees.append({"worktree": wt_path, "why": "detached HEAD"})
            continue
        busy = _active_terminals_in(wt_path, terminals, ignore_terminal=ignore_terminal)
        if busy and not force:
            skipped_worktrees.append({"worktree": wt_path, "branch": branch, "why": f"agent working ({', '.join(busy)})"})
            continue
        is_claude_wt = real_wt.startswith(claude_wt_root + os.sep)
        is_tracked = any(f == real_wt or f.startswith(real_wt + os.sep) for f in tracked_folders)
        allow_merge = bool(is_claude_wt or is_tracked or include_legacy)
        live_term = _live_terminal_in(wt_path, terminals, ignore_terminal=ignore_terminal) if allow_merge else None
        ctx = {"repo": str(repo), "base_branch": base_branch, "worktree": wt_path, "branch": branch, "is_main": False}
        res = _reconcile_worktree(
            store,
            ctx,
            trigger_terminal=live_term,
            skip_critic=skip_critic,
            skip_goal_check=skip_goal_check,
            allow_merge=allow_merge,
            force=force,
            push=push,
            reader=reader,
            sender=sender,
            critic_fn=critic_fn,
            goal_check_fn=goal_check_fn,
        )
        worktree_results.append({"worktree": wt_path, "branch": branch, **res})

    summary = {"main": main_res, "worktrees": worktree_results, "skipped_worktrees": skipped_worktrees}
    store.set_meta("reconcile_at", str(now_ms()))
    store.set_meta("reconcile_status", main_res.get("status", "unknown"))
    return summary


# ---- daemon loop -----------------------------------------------------------------------


def _read_events(q: "queue.Queue[dict[str, Any] | None]") -> None:
    try:
        proc = subprocess.Popen([find_hc(), "events", "--json"], stdout=subprocess.PIPE, text=True)
        assert proc.stdout is not None
        for line in proc.stdout:
            try:
                q.put(json.loads(line))
            except ValueError:
                continue
        proc.wait()
    except OSError as e:
        log(f"could not read hc events: {e}")
    finally:
        q.put(None)


def run_daemon() -> None:
    store = Store()
    tracker = Tracker(store, hc_get)
    dispatcher = ActionDispatcher()
    log("started (tracking sessions, Neon unblock, critic verify, Herdr reconcile, PR CI watch & thread settling)")
    while True:
        q: "queue.Queue[dict[str, Any] | None]" = queue.Queue()
        threading.Thread(target=_read_events, args=(q,), daemon=True).start()
        next_beat = 0.0
        next_reconcile = time.time() + 5.0  # reconcile shortly after boot/reconnect
        next_pr_watch = time.time() + 10.0  # check open PR CI shortly after boot/reconnect
        next_settle = time.time() + 15.0
        while True:
            dispatcher.drain()
            now = time.time()
            if now >= next_beat:
                store.set_meta("heartbeat", str(now_ms()))
                next_beat = now + HEARTBEAT_SEC
            if now >= next_reconcile:
                dispatcher.reconcile()
                next_reconcile = now + RECONCILE_SEC
            if now >= next_pr_watch:
                dispatcher.pr_watch()
                next_pr_watch = now + PR_WATCH_SEC
            if now >= next_settle:
                dispatcher.settle()
                next_settle = now + SETTLE_SEC
            try:
                next_wakeup = min(next_beat, next_reconcile, next_pr_watch, next_settle)
                msg = q.get(timeout=max(0.1, min(1.0, next_wakeup - time.time())))
            except queue.Empty:
                continue
            if msg is None:
                break
            store.set_meta("heartbeat", str(now_ms()))
            try:
                if "terminals" in msg:
                    tracker.snapshot(msg["terminals"])
                    dispatcher.snapshot(msg["terminals"], store)
                elif msg.get("method") == "event":
                    tracker.event(msg)
                    dispatcher.handle_event(msg, hc_get)
            except Exception as e:  # one bad event must not stop the daemon
                log(f"error handling event: {e!r}")
        log(f"event stream ended; reconnecting in {RECONNECT_SEC}s")
        time.sleep(RECONNECT_SEC)


# ---- CLI -------------------------------------------------------------------------------


def health(store: Store) -> dict[str, Any]:
    beat = int(store.get_meta("heartbeat") or 0)
    age = int(time.time() - beat / 1000) if beat else None
    ok = age is not None and age <= STALE_SEC
    if ok:
        err = store.get_meta("main_last_error")
        if err:
            return {"ok": True, "summary": f"Daemon ok · {err[:60]}"}
        return {"ok": True, "summary": "Monitoring & reconciling Herdr tasks"}
    return {"ok": False, "summary": "Task daemon not running" if age is None else f"Task daemon silent for {age // 60}m"}


def board(store: Store) -> dict[str, Any]:
    tasks = []
    seen_terminals: set[str] = set()
    for task in store.recent():
        if task["status"] == "closed":
            continue
        term_id = task.get("terminal")
        if term_id:
            if term_id in seen_terminals:
                continue
            seen_terminals.add(term_id)
        resume = RESUME.get(task["agent"] or "")
        tasks.append({**task, "resumable": bool(resume and task["conversation"])})
    return {
        "tasks": tasks,
        "health": health(store),
        "pr_watches": list_pr_watches(store),
        "pr_watch_enabled": is_pr_watch_enabled(store),
    }


def wake(store: Store, task_id: str, focus: bool) -> dict[str, Any]:
    """Reopen a task's conversation in a new tab of its space."""
    task = store.get(task_id)
    if not task:
        raise SystemExit(f"no task {task_id}")
    resume = RESUME.get(task["agent"] or "")
    if not (resume and task["conversation"]):
        raise SystemExit("this session can't be resumed")
    args = ["do", "tab.new", "--argv", json.dumps(resume(task["conversation"])), "--focus", json.dumps(focus)]
    if task.get("title"):
        args += ["--name", " ".join(task["title"].split())[:48]]
    if task["space"]:
        args += ["--space", task["space"]]
    if task["folder"]:
        args += ["--folder", task["folder"]]
    exe = find_bin("herdr-app") or str(Path.home() / ".local" / "bin" / "herdr-app")
    r = subprocess.run([exe, *args], capture_output=True, text=True, timeout=60)
    out = json.loads(r.stdout or "{}") if r.stdout.strip().startswith("{") else {}
    if r.returncode != 0 or "error" in out:
        raise SystemExit(out.get("error") or r.stderr.strip() or "could not open a tab")
    # The new terminal carries the task on; the daemon marks it working once the agent starts.
    store.update(task_id, terminal=out.get("terminal"), note="Reopened")
    return {"woken": True, "terminal": out.get("terminal")}


def status_report(store: Store, repo: Path = HERDR_REPO) -> dict[str, Any]:
    info = main_diff(repo) if repo.is_dir() else {"dirty": False, "all_files": []}
    wts = list_worktrees(repo) if repo.is_dir() else []
    base = (wts[0]["branch"] if wts else None) or "main"
    assessments = _branch_assessments(store)
    wt_summary = []
    for wt in wts[1:]:
        branch = wt["branch"]
        ahead = None
        if branch:
            base_sha = ref_sha(repo, f"refs/heads/{base}^{{commit}}")
            head_sha = ref_sha(repo, f"refs/heads/{branch}^{{commit}}")
            if base_sha and head_sha:
                r = subprocess.run(
                    ["git", "-C", str(repo), "rev-list", "--count", f"{base_sha}..{head_sha}"],
                    capture_output=True, text=True, timeout=15,
                )
                ahead = int(r.stdout.strip()) if r.returncode == 0 and r.stdout.strip().isdigit() else None
        saved = assessments.get(branch or "")
        wt_summary.append({
            "path": wt["path"],
            "branch": branch,
            "ahead": ahead,
            "assessment": {"verdict": saved["verdict"], "message": saved["message"]} if saved else None,
        })
    return {
        "health": health(store),
        "repo": str(repo),
        "main_dirty": info["dirty"],
        "main_changed_count": len(info["all_files"]),
        "main_last_commit": store.get_meta("main_last_commit"),
        "main_last_error": store.get_meta("main_last_error"),
        "reconcile_status": store.get_meta("reconcile_status"),
        "open_tasks": len(store.open()),
        "worktrees": wt_summary,
        "pr_watch": pr_watch_status(store),
    }


def main(argv: list[str] | None = None) -> None:
    p = argparse.ArgumentParser(prog="herdr-task", description="Herdr's task daemon and change reconciler")
    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("daemon", help="Follow Herdr's terminals, track tasks, and dispatch workers (run by launchd)")
    sub.add_parser("board-data", help="Tasks and daemon health, for the sidebar")
    sub.add_parser("status", help="Show daemon health, Herdr repo dirty state, and worktrees")
    p_settle = sub.add_parser("settle", help="Settle threads quiet for 7 days and un-settle ones with new activity (T3Code's rules)")
    p_settle.add_argument("--quiet", action="store_true", help="Suppress JSON stdout (keep log lines)")

    p_wake = sub.add_parser("wake", help="Reopen a closed session in a new tab")
    p_wake.add_argument("id")
    p_wake.add_argument("--focus", action="store_true")

    p_unblock = sub.add_parser("unblock", help="Handle a blocked agent terminal (escalate or ask Neon)")
    p_unblock.add_argument("--terminal", required=True)
    p_unblock.add_argument("--kind", default=None)
    p_unblock.add_argument("--quiet", action="store_true", help="Suppress JSON stdout (keep log lines)")

    p_verify = sub.add_parser("verify", help="Verify, review, and merge/commit changes from a finished terminal")
    p_verify.add_argument("--terminal", required=True)
    p_verify.add_argument("--skip-critic", action="store_true")
    p_verify.add_argument("--no-push", action="store_true")
    p_verify.add_argument("--quiet", action="store_true", help="Suppress JSON stdout (keep log lines)")

    p_rec = sub.add_parser("reconcile", help="Verify, review, and reconcile unmerged changes in ~/.config/herdr-app")
    p_rec.add_argument("--force", action="store_true", help="Ignore active agents and previous review fingerprint")
    p_rec.add_argument("--ignore-terminal", default=None, help="Ignore a specific terminal when checking active agents")
    p_rec.add_argument("--include-legacy", action="store_true", help="Allow merging legacy worktrees whose goal check returns READY")
    p_rec.add_argument("--skip-critic", action="store_true", help="Run deterministic checks only (skip LLM review)")
    p_rec.add_argument("--no-push", action="store_true", help="Commit/merge locally without pushing to origin")
    p_rec.add_argument("--quiet", action="store_true", help="Suppress JSON stdout (keep log lines)")

    p_pr = sub.add_parser("pr-watch", help="Watch open PR CI & reviews tied to live Herdr agent sessions")
    pr_sub = p_pr.add_subparsers(dest="pr_cmd")
    p_pr_run = pr_sub.add_parser("run", help="Run one PR discovery & CI check pass")
    p_pr_run.add_argument("--dry-run", action="store_true", help="Inspect PRs and print planned messages without sending")
    p_pr_run.add_argument("--force", action="store_true", help="Ignore deduplication/cooldown and notify if actionable")
    p_pr_run.add_argument("--pr", default=None, help="Restrict to a single PR (number or owner/repo#number)")
    p_pr_run.add_argument("--terminal", default=None, help="Restrict to a single live terminal address")
    p_pr_run.add_argument("--no-reviews", action="store_true", help="Only watch CI checks and merge conflicts (skip review threads)")
    p_pr_run.add_argument("--no-comments", action="store_true", help="Skip PR conversation and review summary comments")
    p_pr_run.add_argument("--watch-drafts", action="store_true", help="Also auto-notify on draft PRs")
    p_pr_run.add_argument("--quiet", action="store_true", help="Suppress JSON stdout (keep log lines)")

    p_pr_st = pr_sub.add_parser("status", help="Show tracked PR watches and settings")
    p_pr_st.add_argument("--all", action="store_true", help="Include closed/merged PRs")

    p_pr_pause = pr_sub.add_parser("pause", help="Pause auto-notifications for a PR")
    p_pr_pause.add_argument("pr", help="PR number or owner/repo#number")

    p_pr_resume = pr_sub.add_parser("resume", help="Resume auto-notifications for a PR")
    p_pr_resume.add_argument("pr", help="PR number or owner/repo#number")

    p_pr_watch = pr_sub.add_parser("watch", help="Start watching a PR by URL or owner/repo#number")
    p_pr_watch.add_argument("pr", help="PR URL or owner/repo#number")
    p_pr_watch.add_argument("--terminal", default=None, help="Optional Herdr terminal address to notify")

    p_pr_reset = pr_sub.add_parser("reset", help="Reset dedup & round counters for a PR")
    p_pr_reset.add_argument("pr", help="PR number or owner/repo#number")

    pr_sub.add_parser("enable", help="Enable automatic PR CI watching globally")
    pr_sub.add_parser("disable", help="Pause automatic PR CI watching globally")

    p_pr_rev = pr_sub.add_parser("reviews", help="Toggle watching Bugbot/Talos/review threads globally")
    p_pr_rev.add_argument("mode", choices=["on", "off"])

    p_pr_com = pr_sub.add_parser("comments", help="Toggle watching PR conversation & review comments globally")
    p_pr_com.add_argument("mode", choices=["on", "off"])

    args = p.parse_args(argv)
    if args.cmd == "settle":  # needs no task store
        import herdr_settle

        out = herdr_settle.main_run()
        if out["settled"] or out["unsettled"]:
            log(f"settle: settled {out['settled']}, unsettled {out['unsettled']}")
        if not args.quiet:
            print(json.dumps(out))
        return
    store = Store()
    if args.cmd == "daemon":
        run_daemon()
    elif args.cmd == "board-data":
        print(json.dumps(board(store)))
    elif args.cmd == "status":
        print(json.dumps(status_report(store), indent=2))
    elif args.cmd == "wake":
        print(json.dumps(wake(store, args.id, args.focus)))
    elif args.cmd == "unblock":
        out = action_unblock(store, args.terminal, kind=args.kind)
        if not args.quiet:
            print(json.dumps(out))
    elif args.cmd == "verify":
        out = action_verify(store, args.terminal, skip_critic=args.skip_critic, push=not args.no_push)
        if not args.quiet:
            print(json.dumps(out))
    elif args.cmd == "reconcile":
        out = action_reconcile(
            store,
            force=args.force,
            ignore_terminal=args.ignore_terminal,
            include_legacy=args.include_legacy,
            skip_critic=args.skip_critic,
            push=not args.no_push,
        )
        if not args.quiet:
            print(json.dumps(out, indent=2))
    elif args.cmd == "pr-watch":
        pr_cmd = args.pr_cmd or "status"
        if pr_cmd == "run":
            out = action_pr_watch(
                store,
                dry_run=args.dry_run,
                force=args.force,
                pr_filter=args.pr,
                terminal_filter=args.terminal,
                watch_reviews=False if args.no_reviews else None,
                watch_comments=False if args.no_comments else None,
                watch_drafts=args.watch_drafts,
                list_terminals=hc_ls,
                lookup_terminal=hc_get,
                sender=hc_send,
                alert=notify_anil,
            )
            if not args.quiet:
                print(json.dumps(out, indent=2))
        elif pr_cmd == "status":
            print(json.dumps(pr_watch_status(store, include_closed=getattr(args, "all", False)), indent=2))
        elif pr_cmd == "pause":
            try:
                print(json.dumps(set_pr_watch_paused(store, args.pr, True)))
            except ValueError as e:
                raise SystemExit(str(e))
        elif pr_cmd == "resume":
            try:
                print(json.dumps(set_pr_watch_paused(store, args.pr, False)))
            except ValueError as e:
                raise SystemExit(str(e))
        elif pr_cmd == "watch":
            try:
                print(json.dumps(watch_pr(store, args.pr, terminal=args.terminal)))
            except (ValueError, RuntimeError) as e:
                raise SystemExit(str(e))
        elif pr_cmd == "reset":
            try:
                print(json.dumps(reset_pr_watch(store, args.pr)))
            except ValueError as e:
                raise SystemExit(str(e))
        elif pr_cmd == "enable":
            store.set_meta("pr_watch_enabled", "1")
            print(json.dumps({"enabled": True}))
        elif pr_cmd == "disable":
            store.set_meta("pr_watch_enabled", "0")
            print(json.dumps({"enabled": False}))
        elif pr_cmd == "reviews":
            store.set_meta("pr_watch_reviews", "1" if args.mode == "on" else "0")
            print(json.dumps({"watch_reviews": args.mode == "on"}))
        elif pr_cmd == "comments":
            store.set_meta("pr_watch_comments", "1" if args.mode == "on" else "0")
            print(json.dumps({"watch_comments": args.mode == "on"}))


if __name__ == "__main__":
    sys.exit(main())
