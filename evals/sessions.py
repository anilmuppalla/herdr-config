"""One small session for each coding agent, written the way that agent writes it, for evals.

Each session has the same story: the person asks for a PR, the agent runs `gh pr create`,
the command prints the PR's URL, and the agent replies with the PR and a spec link. Each also
has what a reader must skip: Claude a subagent's reply (a sidechain row), Codex a progress note
just before its answer. make(home) writes the files where each agent keeps them under `home`
and returns {kind: session}, a session being what lib/agent_session.session() returns.
"""

from __future__ import annotations

import json
import os
import sqlite3
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "lib"))

PROMPT = "Open a PR for the MIDI model selector."
PR = "https://github.com/suno-ai/glockenspiel/pull/71687"
SPEC = "https://docs.example.com/midi-spec"
COMMAND = 'gh pr create --title "feat(create): open model selector for MIDI attachments"'
REPLY = f"Opened [the PR]({PR}). The spec is at {SPEC}"
KINDS = ("claude", "codex", "cursor")


def _jsonl(path: str, rows: list[dict]) -> str:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as f:
        f.write("".join(json.dumps(r) + "\n" for r in rows))
    return path


def claude(folder: str) -> dict:
    at = "2026-12-10T18:00:0{}Z".format
    rows = [
        {"type": "user", "timestamp": at(0), "message": {"role": "user", "content": PROMPT}},
        {"type": "assistant", "timestamp": at(1), "message": {"id": "m1", "stop_reason": "tool_use", "content": [
            {"type": "tool_use", "id": "tu1", "name": "Bash", "input": {"command": COMMAND}}]}},
        {"type": "user", "timestamp": at(2), "message": {"role": "user", "content": [
            {"type": "tool_result", "tool_use_id": "tu1", "content": PR + "\n"}]}},
        {"type": "assistant", "timestamp": at(3), "message": {"id": "m2", "stop_reason": "end_turn", "content": [
            {"type": "text", "text": REPLY}]}},
        {"type": "assistant", "timestamp": at(4), "isSidechain": True, "message": {"id": "m3", "stop_reason": "end_turn", "content": [
            {"type": "text", "text": "A subagent's reply, not the session's."}]}},
    ]
    path = _jsonl(f"{folder}/.claude/projects/-repo/c1.jsonl", rows)
    return {"kind": "claude", "id": "c1", "transcript": path, "store": None}


def codex(folder: str) -> dict:
    at = "2026-12-10T18:00:0{}Z".format
    rows = [
        {"type": "session_meta", "timestamp": at(0), "payload": {"session_id": "x1"}},
        {"type": "response_item", "timestamp": at(0), "payload": {"type": "message", "role": "user", "content": [
            {"type": "input_text", "text": PROMPT}]}},
        {"type": "response_item", "timestamp": at(1), "payload": {"type": "custom_tool_call", "name": "exec", "call_id": "call1",
            "input": f"await tools.exec_command({{cmd: {json.dumps(COMMAND)}}})"}},
        {"type": "event_msg", "timestamp": at(2), "payload": {"type": "item_completed", "item": {
            "type": "CommandExecution", "id": "exec-1", "command": ["/bin/zsh", "-lc", COMMAND], "aggregated_output": PR + "\n"}}},
        {"type": "response_item", "timestamp": at(3), "payload": {"type": "message", "role": "assistant", "phase": "commentary", "content": [
            {"type": "output_text", "text": "Checking the PR opened cleanly."}]}},
        {"type": "response_item", "timestamp": at(3), "payload": {"type": "message", "role": "assistant", "phase": "final_answer", "content": [
            {"type": "output_text", "text": REPLY}]}},
    ]
    path = _jsonl(f"{folder}/.codex/sessions/2026/12/10/rollout-2026-12-10T18-00-00-x1.jsonl", rows)
    return {"kind": "codex", "id": "x1", "transcript": path, "store": None}


def cursor(folder: str) -> dict:
    # The transcript keeps text and tool calls but no tool results; the chat store has them.
    query = f"<user_query>\n{PROMPT}\n</user_query>"
    transcript = _jsonl(f"{folder}/.cursor/projects/repo/agent-transcripts/k1/k1.jsonl", [
        {"role": "user", "message": {"content": [{"type": "text", "text": query}]}},
        {"role": "assistant", "message": {"content": [{"type": "tool_use", "name": "Shell", "input": {"command": COMMAND}}]}},
        {"role": "assistant", "message": {"content": [{"type": "text", "text": REPLY}]}},
    ])
    store = f"{folder}/.cursor/chats/h1/k1/store.db"
    os.makedirs(os.path.dirname(store), exist_ok=True)
    con = sqlite3.connect(store)
    con.execute("create table blobs (id text, data blob)")
    blobs = [
        {"role": "user", "content": [{"type": "text", "text": "<timestamp>Thursday, Dec 10, 2026, 10:00 AM (UTC-8)</timestamp>\n" + query}]},
        {"role": "assistant", "content": [{"type": "tool-call", "toolName": "Shell", "toolCallId": "tc1", "args": {"command": COMMAND}}]},
        {"role": "tool", "content": [{"type": "tool-result", "toolCallId": "tc1", "result": PR + "\n"}]},
        {"role": "assistant", "content": [{"type": "text", "text": REPLY}]},
    ]
    con.executemany("insert into blobs values (?, ?)", [(str(i), json.dumps(b)) for i, b in enumerate(blobs)])
    con.commit()
    con.close()
    return {"kind": "cursor", "id": "k1", "transcript": transcript, "store": store}


def make(folder: str) -> dict[str, dict]:
    return {"claude": claude(folder), "codex": codex(folder), "cursor": cursor(folder)}


def load(relative: str, name: str):
    """Imports a mod's Python script (mods/<mod>/<file>.py) by path."""
    import importlib.util

    spec = importlib.util.spec_from_file_location(name, os.path.join(ROOT, relative))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module
