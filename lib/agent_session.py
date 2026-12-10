"""Find a Herdr terminal's coding agent session and read it, for Claude Code, Codex and Cursor.

Mods can't import each other's JavaScript, so their Python scripts share this module:

    sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "lib"))
    import agent_session

    found = agent_session.session("t1g1")   # {"kind", "id", "transcript", "store"} or None
    for event in agent_session.events(found):
        ...

The session comes from the agent's own process, never from its folder, so two sessions in
one folder don't mix up:
  - Claude: ~/.claude/sessions/<pid>.json names the session.
  - Codex: the process holds its transcript open; each, sub-threads included, records the
    main thread's session_id.
  - Cursor: the process holds its chat store open, ~/.cursor/chats/<hash>/<chat id>/store.db
    (or under CURSOR_CONFIG_DIR).

events() yields what was said and done, in order, as dicts:
  {"role": "user" | "assistant", "type": "text", "text"}
  {"role": "assistant", "type": "tool_call", "call", "name", "command"}  command: shell text or ""
  {"role": "tool", "type": "tool_result", "call", "output"}
Cursor's transcript drops tool calls and results, so Cursor is read from its chat store.
"""

from __future__ import annotations  # Herdr may run macOS's Python 3.9

import glob
import json
import os
import re
import sqlite3
import subprocess

HOME = os.path.expanduser("~")
KINDS = {"claude-code": "claude", "claude": "claude", "codex": "codex", "cursor": "cursor", "cursor-agent": "cursor"}
USER_QUERY = re.compile(r"<user_query>\s*(.*?)\s*</user_query>", re.DOTALL)


def _run(cmd: list[str]) -> str:
    try:
        return subprocess.run(cmd, capture_output=True, text=True, timeout=10).stdout
    except (OSError, subprocess.SubprocessError):
        return ""


def _newest(pattern: str) -> str | None:
    found = glob.glob(pattern)
    return max(found, key=os.path.getmtime) if found else None


def session(terminal: str) -> dict | None:
    """The agent session running in a Herdr terminal on this machine, or None."""
    try:
        info = json.loads(_run(["hc", "get", terminal, "--json"]) or "null") or {}
    except ValueError:
        return None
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
    if not held:
        return None
    try:
        with open(held, errors="replace") as f:
            head = re.search(r'"session_id":"([^"]+)"', f.readline() + f.readline())
    except OSError:
        return None
    if not head:
        return None
    sid = head.group(1)
    transcript = _newest(f"{HOME}/.codex/sessions/*/*/*/rollout-*-{sid}.jsonl") or held
    return {"kind": kind, "id": sid, "transcript": transcript, "store": None}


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
            if role not in ("user", "assistant") or row.get("isMeta"):
                continue
            content = (row.get("message") or {}).get("content")
            for block in content if isinstance(content, list) else [content]:
                if isinstance(block, str):
                    yield {"role": role, "type": "text", "text": block}
                elif not isinstance(block, dict):
                    continue
                elif block.get("type") == "text":
                    yield {"role": role, "type": "text", "text": block.get("text") or ""}
                elif block.get("type") == "tool_use":
                    command = (block.get("input") or {}).get("command") if block.get("name") == "Bash" else ""
                    yield {"role": "assistant", "type": "tool_call", "call": block.get("id"), "name": block.get("name"), "command": command or ""}
                elif block.get("type") == "tool_result":
                    yield {"role": "tool", "type": "tool_result", "call": block.get("tool_use_id"), "output": _text(block.get("content"))}


def _codex(path: str):
    with open(path, errors="replace") as f:
        for line in f:
            try:
                row = json.loads(line)
            except ValueError:
                continue
            payload = row.get("payload") or {}
            if row.get("type") == "response_item" and payload.get("type") == "message" and payload.get("role") in ("user", "assistant"):
                for block in payload.get("content") or []:
                    text = block.get("text") if isinstance(block, dict) else None
                    if text and not text.lstrip().startswith(("<", "# AGENTS.md instructions")):
                        yield {"role": payload["role"], "type": "text", "text": text}
            elif payload.get("type") == "item_completed" and (payload.get("item") or {}).get("type") == "CommandExecution":
                item = payload["item"]
                command = item.get("command")
                command = command[-1] if isinstance(command, list) and command else command or ""
                yield {"role": "assistant", "type": "tool_call", "call": item.get("id"), "name": "shell", "command": command}
                yield {"role": "tool", "type": "tool_result", "call": item.get("id"), "output": item.get("aggregated_output") or ""}


def _cursor(store: str):
    try:
        con = sqlite3.connect(f"file:{store}?mode=ro", uri=True, timeout=2)
        rows = con.execute("select data from blobs order by rowid").fetchall()
        con.close()
    except sqlite3.Error:
        return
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
                    query = USER_QUERY.search(text)  # Cursor wraps the prompt in <user_query>
                    if not query:
                        continue
                    text = query.group(1)
                yield {"role": role, "type": "text", "text": text}
            elif kind == "tool-call":
                args = part.get("args") or {}
                command = args.get("command") if part.get("toolName") == "Shell" else ""
                yield {"role": "assistant", "type": "tool_call", "call": part.get("toolCallId"), "name": part.get("toolName"), "command": command or ""}
            elif kind == "tool-result":
                yield {"role": "tool", "type": "tool_result", "call": part.get("toolCallId"), "output": _text(part.get("result"))}


def events(found: dict | None):
    """What was said and done in a session from session(), in order. Empty when unreadable."""
    if not found:
        return
    if found["kind"] == "cursor":
        yield from _cursor(found["store"])
    elif found["transcript"]:
        yield from (_claude if found["kind"] == "claude" else _codex)(found["transcript"])
