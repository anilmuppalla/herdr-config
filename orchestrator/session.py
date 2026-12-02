#!/usr/bin/env -S python3 -I
"""When the global orchestrator starts a fresh session, and the message that primes one.

  python3 -I session.py check <session id>   prints "keep", or "fresh: <why>"
  python3 -I session.py prime                prints the first message of a fresh session

A session is resumed until its context passes the limit or it is a day old. Everything the
orchestrator needs lives in the board files (cards, notes, needs, sessions, threads), so a
fresh session loses nothing: its first message lists the open cards and their agents.
Limits can be changed in data/my-board/settings.json: orchestrator_max_context_tokens,
orchestrator_max_age_hours.
"""

from __future__ import annotations  # Herdr may run macOS's Python 3.9

import glob
import json
import os
import subprocess
import sys
from datetime import datetime, timezone

HERE = os.path.dirname(os.path.realpath(__file__))
sys.path.insert(0, os.path.realpath(os.path.join(HERE, "..", "mods", "my-board")))
import store  # noqa: E402

PROJECTS = os.path.expanduser("~/.claude/projects")


def setting(key: str, default: float) -> float:
    try:
        with open(store.SETTINGS) as f:
            return float(json.load(f).get(key) or default)
    except (OSError, ValueError, TypeError):
        return default


def check(session_id: str) -> str:
    paths = glob.glob(os.path.join(PROJECTS, "*", f"{os.path.basename(session_id)}.jsonl"))
    if not paths:
        return "fresh: no transcript"
    first, context = None, 0
    with open(paths[0]) as f:
        for line in f:
            try:
                r = json.loads(line)
            except ValueError:
                continue
            if first is None and r.get("timestamp"):
                first = datetime.fromisoformat(r["timestamp"].replace("Z", "+00:00"))
            usage = (r.get("message") or {}).get("usage") if r.get("type") == "assistant" else None
            if usage and not r.get("isSidechain"):
                context = sum(usage.get(k) or 0 for k in ("input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"))
    limit = setting("orchestrator_max_context_tokens", 120_000)
    if context > limit:
        return f"fresh: context {context} tokens is over {int(limit)}"
    hours = setting("orchestrator_max_age_hours", 24)
    if first and (datetime.now(timezone.utc) - first).total_seconds() > hours * 3600:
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


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "check":
        print(check(sys.argv[2]))
    elif sys.argv[1:] == ["prime"]:
        print(prime())
    else:
        sys.exit(__doc__)
