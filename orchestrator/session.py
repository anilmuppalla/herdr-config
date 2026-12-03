#!/usr/bin/env -S python3 -I
"""When the global orchestrator starts a fresh session, and the message that primes one.

  python3 -I session.py check <session id>   prints "keep", or "fresh: <why>"
  python3 -I session.py prime                prints the first message of a fresh session
  python3 -I session.py started              Cursor's sessionStart and beforeSubmitPrompt hook: saves the chat id

A session (a Cursor chat) is resumed until it is a day old. Cursor's chats don't record
token counts, and it summarizes a chat itself when the context fills. Everything the
orchestrator needs lives in the board files (cards, notes, needs, sessions, threads), so a
fresh session loses nothing: its first message lists the open cards and their agents.
The limit can be changed in data/my-board/settings.json: orchestrator_max_age_hours.
"""

from __future__ import annotations  # Herdr may run macOS's Python 3.9

import glob
import json
import os
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.realpath(__file__))
sys.path.insert(0, os.path.realpath(os.path.join(HERE, "..", "mods", "my-board")))
import store  # noqa: E402

# The orchestrator's own Cursor config folder (launch.sh sets CURSOR_CONFIG_DIR to it).
CHATS = os.path.expanduser("~/.claude/herdr-side/global/cursor/chats")


def setting(key: str, default: float) -> float:
    try:
        with open(store.SETTINGS) as f:
            return float(json.load(f).get(key) or default)
    except (OSError, ValueError, TypeError):
        return default


def check(session_id: str) -> str:
    paths = glob.glob(os.path.join(CHATS, "*", os.path.basename(session_id), "meta.json"))
    if not paths:
        return "fresh: no chat"
    try:
        with open(paths[0]) as f:
            created = float(json.load(f)["createdAtMs"]) / 1000
    except (OSError, ValueError, KeyError, TypeError):
        return "fresh: chat has no start time"
    hours = setting("orchestrator_max_age_hours", 24)
    if time.time() - created > hours * 3600:
        return f"fresh: session is over {hours:g} hours old"
    return "keep"


def prime() -> str:
    try:
        r = subprocess.run(["hc", "ls", "--json"], capture_output=True, text=True, timeout=30)
        live = {t["address"]: t for t in json.loads(r.stdout).get("terminals", []) if t.get("state") == "live"}
    except (OSError, ValueError, subprocess.SubprocessError):
        live = {}
    lines = []
    for task in store.read():
        if task.get("done"):
            continue
        agents = ", ".join(f"{s['terminal']} {(live.get(s['terminal']) or {}).get('status') or 'gone'}"
                           for s in store.sessions(task)) or "none"
        extra = [f"note: {task['note']}"] if task.get("note") else []
        if task.get("needs"):
            extra.append(f"needs you: {task['needs'].get('reason')}")
        if task.get("children"):
            extra.append(f"split into: {', '.join(task['children'])}")
        lines.append(f"- {task['id']}: {json.dumps(task['text'][:160])}; agents: {agents}" + "".join(f"; {x}" for x in extra))
    cards = "\n".join(lines) or "(no open cards)"
    saved = "\n".join(f"- {m['text']}" for m in store.memory()) or "(none)"
    return ("[board] fresh-session: you start with no memory of earlier sessions. The board is the record. Open cards:\n"
            f"{cards}\n"
            f"Anil's standing instructions (board-hc memory):\n{saved}\n"
            "Check each with board-hc card get. A split card: done once all its children are. Any other card with no "
            "agent and no needs-you: route it. One whose agents are "
            "all idle or done: check it as a finished agent. Leave the rest until an event names them.")


def started() -> None:
    """Saves the chat id (a new chat, a resume, or /clear in the TUI) to <workspace>/session,
    which launch.sh resumes, and labels the terminal cursor.session, which the watcher reads."""
    try:
        event = json.load(sys.stdin)
    except ValueError:
        event = {}
    print(json.dumps({"continue": True} if event.get("hook_event_name") == "beforeSubmitPrompt" else {}))
    sid, roots = str(event.get("session_id") or ""), event.get("workspace_roots") or []
    if not roots or not sid or not all(c in "0123456789abcdef-" for c in sid):
        return
    with open(os.path.join(roots[0], "session"), "w") as f:
        f.write(sid)
    if os.environ.get("HC_TERMINAL_ID"):
        subprocess.run(["hc", "label", os.environ["HC_TERMINAL_ID"], f"cursor.session={sid}"], capture_output=True, timeout=10)


if __name__ == "__main__":
    if sys.argv[1:] == ["started"]:
        try:
            started()
        except Exception:
            pass
    elif len(sys.argv) == 3 and sys.argv[1] == "check":
        print(check(sys.argv[2]))
    elif sys.argv[1:] == ["prime"]:
        print(prime())
    else:
        sys.exit(__doc__)
