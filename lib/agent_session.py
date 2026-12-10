"""Find a Herdr terminal's coding agent session and read it, for Claude Code, Codex and Cursor.

Mods can't import each other's JavaScript, so they share this module. A mod's JavaScript runs
`python3 -I lib/agent_session.py <terminal>...`, which prints {"<terminal>": session or null}.
Its Python scripts import it:

    sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "lib"))
    import agent_session

    found = agent_session.session("t1g1")   # {"kind", "id", "transcript", "store"} or None
    for event in agent_session.events(found):
        ...

The session comes from the agent's own process, never from its folder, so two sessions in
one folder don't mix up. When the process can't be read (the agent exited, lsof can't see its
files), it comes from the labels the agents' hook (~/.claude/hooks/herdr-session-label.py)
writes on the terminal: `claude.session` for all three agents, `claude.transcript` when known.
  - Claude: ~/.claude/sessions/<pid>.json names the session.
  - Codex: the process holds its transcript open; each, sub-threads included, records the
    main thread's session_id.
  - Cursor: the process holds its chat store open, ~/.cursor/chats/<hash>/<chat id>/store.db
    (or under CURSOR_CONFIG_DIR).

events() yields what was said and done, in order, as dicts:
  {"role": "user" | "assistant", "type": "text", "text", "final"}
      final: False for a progress note the agent wrote between steps (Codex marks these)
  {"role": "assistant", "type": "tool_call", "call", "name", "command", "input"}
      command: the shell text of a shell call, else ""; input: the call's arguments
  {"role": "tool", "type": "tool_result", "call", "output"}
Each also has "at": when it happened, in ms since 1970, or None when unknown.
Cursor's transcript drops tool results, so Cursor is read from its chat store, which has no
times: its events get the time Cursor stamps on the latest prompt. Without the store, its
transcript gives the text and tool calls.
"""

from __future__ import annotations  # Herdr may run macOS's Python 3.9

import glob
import json
import os
import re
import sqlite3
import subprocess
from datetime import datetime, timedelta, timezone

HOME = os.path.expanduser("~")
KINDS = {"claude-code": "claude", "claude": "claude", "codex": "codex", "cursor": "cursor", "cursor-agent": "cursor"}
# Text Codex adds as a user message: its instructions preamble and <tag>-wrapped context.
INJECTED = re.compile(r"\s*(?:# AGENTS\.md instructions|<[A-Za-z_]+[ >])")
USER_QUERY = re.compile(r"<user_query>\s*(.*?)\s*</user_query>", re.DOTALL)
# Cursor's prompt stamp: <timestamp>Wednesday, Dec 9, 2026, 2:08 PM (UTC-8)</timestamp>
CURSOR_TIME = re.compile(r"<timestamp>\w+, (\w+ \d+, \d+, \d+:\d+ [AP]M) \(UTC([+-]\d+)(?::(\d+))?\)</timestamp>")


def _iso_ms(value) -> int | None:
    try:
        return int(datetime.fromisoformat(str(value).replace("Z", "+00:00")).timestamp() * 1000)
    except ValueError:
        return None


def _cursor_ms(text: str) -> int | None:
    found = CURSOR_TIME.search(text)
    if not found:
        return None
    hours, minutes = int(found.group(2)), int(found.group(3) or 0)
    zone = timezone(timedelta(hours=hours, minutes=minutes if hours >= 0 else -minutes))
    try:
        return int(datetime.strptime(found.group(1), "%b %d, %Y, %I:%M %p").replace(tzinfo=zone).timestamp() * 1000)
    except ValueError:
        return None


def _run(cmd: list[str]) -> str:
    try:
        return subprocess.run(cmd, capture_output=True, text=True, timeout=10).stdout
    except (OSError, subprocess.SubprocessError):
        return ""


def _newest(pattern: str) -> str | None:
    found = glob.glob(pattern)
    return max(found, key=os.path.getmtime) if found else None


def _kind_of(transcript: str) -> str:
    return "codex" if "/rollout-" in transcript else "cursor" if "/agent-transcripts/" in transcript else "claude"


def _by_id(sid: str, transcript: str | None = None) -> dict | None:
    """A session found from its id (and transcript, when known) alone."""
    if not re.fullmatch(r"[A-Za-z0-9-]+", sid or ""):
        return None
    if not (transcript and os.path.exists(transcript)):
        found = [p for pattern in (f"{HOME}/.claude/projects/*/{sid}.jsonl",
                                   f"{HOME}/.cursor/projects/*/agent-transcripts/{sid}/{sid}.jsonl",
                                   f"{HOME}/.codex/sessions/*/*/*/rollout-*-{sid}.jsonl") for p in glob.glob(pattern)]
        transcript = max(found, key=os.path.getmtime) if found else None
    if not transcript:
        return None
    kind = _kind_of(transcript)
    store = _newest(f"{HOME}/.cursor/chats/*/{sid}/store.db") if kind == "cursor" else None
    return {"kind": kind, "id": sid, "transcript": transcript, "store": store}


def _first_session_id(path: str) -> str | None:
    """The main session_id a Codex transcript records in its first lines."""
    try:
        with open(path, errors="replace") as f:
            for _ in range(5):
                line = f.readline()
                if not line:
                    break
                try:
                    row = json.loads(line)
                except ValueError:
                    continue
                # A sub-thread's transcript also records the main thread's session_id.
                sid = (row.get("payload") or {}).get("session_id") if row.get("type") == "session_meta" else None
                if isinstance(sid, str) and sid:
                    return sid
    except OSError:
        pass
    return None


def _from_process(info: dict) -> dict | None:
    foreground = info.get("foreground") or {}
    # The agent's status report names it; before its first report, its program does.
    program = os.path.basename((foreground.get("argv") or [""])[0])
    kind = KINDS.get((info.get("status") or {}).get("app") or "") or KINDS.get(program)
    pid = foreground.get("pid")
    if not kind or not pid:
        return None
    if kind == "claude":
        try:
            with open(f"{HOME}/.claude/sessions/{pid}.json") as f:
                sid = json.load(f)["sessionId"]
        except (OSError, ValueError, KeyError, TypeError):
            return None
        return {"kind": kind, "id": sid, "transcript": _newest(f"{HOME}/.claude/projects/*/{sid}.jsonl"), "store": None}
    open_files = [line[1:] for line in _run(["lsof", "-p", str(pid), "-Fn"]).splitlines() if line.startswith("n")]
    if kind == "cursor":
        # <config>/chats/<hash>/<chat id>/store.db; <config> is ~/.cursor unless CURSOR_CONFIG_DIR moves it.
        store = next((p for p in open_files if re.search(r"/chats/[^/]+/[^/]+/store\.db$", p)), None)
        if not store:
            return None
        sid = os.path.basename(os.path.dirname(store))
        config = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(store))))
        transcript = _newest(f"{config}/projects/*/agent-transcripts/{sid}/{sid}.jsonl")
        return {"kind": kind, "id": sid, "transcript": transcript, "store": store}
    held = next((p for p in open_files if re.search(r"/rollout-[^/]*\.jsonl$", p)), None)
    sid = held and _first_session_id(held)
    if not sid:
        return None
    transcript = _newest(f"{HOME}/.codex/sessions/*/*/*/rollout-*-{sid}.jsonl") or held
    return {"kind": kind, "id": sid, "transcript": transcript, "store": None}


def session(terminal: str) -> dict | None:
    """The agent session running in a Herdr terminal on this machine (or, when its process
    can't be read, the one its labels name), or None."""
    try:
        info = json.loads(_run(["hc", "get", terminal, "--json"]) or "null") or {}
    except ValueError:
        return None
    found = _from_process(info)
    if found:
        return found
    labels = info.get("labels") or {}
    return _by_id(labels.get("claude.session"), labels.get("claude.transcript"))


def _text(value) -> str:
    """The plain text in a message or tool result: a string, or a list of text blocks."""
    if isinstance(value, str):
        return value
    if isinstance(value, list):
        return "\n".join(_text(b.get("text") if isinstance(b, dict) and "text" in b else b.get("content") if isinstance(b, dict) else b) for b in value)
    return ""


def _claude(path: str):
    with open(path, errors="replace") as f:
        for line in f:
            if '"user"' not in line and '"assistant"' not in line:
                continue
            try:
                row = json.loads(line)
            except ValueError:
                continue
            role = row.get("type")
            # Sidechain rows are a subagent's conversation, not this session's.
            if role not in ("user", "assistant") or row.get("isMeta") or row.get("isSidechain"):
                continue
            at = _iso_ms(row.get("timestamp"))
            content = (row.get("message") or {}).get("content")
            for block in content if isinstance(content, list) else [content]:
                if isinstance(block, str):
                    yield {"role": role, "type": "text", "text": block, "final": True, "at": at}
                elif not isinstance(block, dict):
                    continue
                elif block.get("type") == "text":
                    yield {"role": role, "type": "text", "text": block.get("text") or "", "final": True, "at": at}
                elif block.get("type") == "tool_use":
                    args = block.get("input") or {}
                    command = args.get("command") if block.get("name") == "Bash" else ""
                    yield {"role": "assistant", "type": "tool_call", "call": block.get("id"), "name": block.get("name"), "command": command or "", "input": args, "at": at}
                elif block.get("type") == "tool_result":
                    yield {"role": "tool", "type": "tool_result", "call": block.get("tool_use_id"), "output": _text(block.get("content")), "at": at}


def _codex(path: str):
    with open(path, errors="replace") as f:
        for line in f:
            try:
                row = json.loads(line)
            except ValueError:
                continue
            payload = row.get("payload") or {}
            at = _iso_ms(row.get("timestamp"))
            if row.get("type") == "response_item" and payload.get("type") == "message" and payload.get("role") in ("user", "assistant"):
                for block in payload.get("content") or []:
                    text = block.get("text") if isinstance(block, dict) else None
                    if text and not INJECTED.match(text):
                        final = payload.get("phase") != "commentary"
                        yield {"role": payload["role"], "type": "text", "text": text, "final": final, "at": at}
            elif payload.get("type") == "item_completed" and (payload.get("item") or {}).get("type") == "CommandExecution":
                item = payload["item"]
                command = item.get("command")
                command = command[-1] if isinstance(command, list) and command else command or ""
                yield {"role": "assistant", "type": "tool_call", "call": item.get("id"), "name": "shell", "command": command, "input": {"command": command}, "at": at}
                yield {"role": "tool", "type": "tool_result", "call": item.get("id"), "output": item.get("aggregated_output") or "", "at": at}


def _cursor(store: str):
    try:
        con = sqlite3.connect(f"file:{store}?mode=ro", uri=True, timeout=2)
        rows = con.execute("select data from blobs order by rowid").fetchall()
        con.close()
    except sqlite3.Error:
        return
    at = None
    for (data,) in rows:
        try:
            blob = json.loads(data)
        except (ValueError, UnicodeDecodeError):
            continue
        if not isinstance(blob, dict) or not isinstance(blob.get("content"), list):
            continue
        role = blob.get("role")
        for part in blob["content"]:
            if not isinstance(part, dict):
                continue
            kind = part.get("type")
            if kind == "text" and role in ("user", "assistant"):
                text = part.get("text") or ""
                if role == "user":
                    at = _cursor_ms(text) or at
                    query = USER_QUERY.search(text)  # Cursor wraps the prompt in <user_query>
                    if not query:
                        continue
                    text = query.group(1)
                yield {"role": role, "type": "text", "text": text, "final": True, "at": at}
            elif kind == "tool-call":
                args = part.get("args") or {}
                command = args.get("command") if part.get("toolName") == "Shell" else ""
                yield {"role": "assistant", "type": "tool_call", "call": part.get("toolCallId"), "name": part.get("toolName"), "command": command or "", "input": args, "at": at}
            elif kind == "tool-result":
                yield {"role": "tool", "type": "tool_result", "call": part.get("toolCallId"), "output": _text(part.get("result")), "at": at}


def _cursor_transcript(path: str):
    """Cursor's transcript, when its chat store can't be read: text and tool calls, no results."""
    with open(path, errors="replace") as f:
        for line in f:
            try:
                row = json.loads(line)
            except ValueError:
                continue
            role = row.get("role")
            for block in (row.get("message") or {}).get("content") or []:
                if not isinstance(block, dict) or role not in ("user", "assistant"):
                    continue
                if block.get("type") == "text":
                    text = block.get("text") or ""
                    if role == "user":
                        query = USER_QUERY.search(text)
                        if not query:
                            continue
                        text = query.group(1)
                    yield {"role": role, "type": "text", "text": text, "final": True, "at": None}
                elif block.get("type") == "tool_use":
                    args = block.get("input") or {}
                    command = args.get("command") if block.get("name") == "Shell" else ""
                    yield {"role": "assistant", "type": "tool_call", "call": None, "name": block.get("name"), "command": command or "", "input": args, "at": None}


def events(found: dict | None):
    """What was said and done in a session from session(), in order. Empty when unreadable."""
    if not found:
        return
    if found["kind"] == "cursor" and found.get("store"):
        yield from _cursor(found["store"])
    elif found["kind"] == "cursor" and found.get("transcript"):
        yield from _cursor_transcript(found["transcript"])
    elif found["transcript"]:
        yield from (_claude if found["kind"] == "claude" else _codex)(found["transcript"])


if __name__ == "__main__":
    import sys

    print(json.dumps({terminal: session(terminal) for terminal in sys.argv[1:]}))
