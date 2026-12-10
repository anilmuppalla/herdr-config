"""Print a coding agent session's replies as JSON for the my-md-view mod.

Usage: replies.py <terminal> [known stamp]
Finds the session of the agent in a Herdr terminal (Claude Code, cursor-agent or Codex)
through lib/agent_session.py and prints {"path", "stamp", "replies": [{"question", "text"}]}.
A reply is a message the agent wrote to the person and then stopped: thinking and progress
notes written between tool calls are left out. `question` is the prompt the reply answers: what the person typed,
plus anything they sent while the agent worked, or their answer to the agent's question.
`stamp` is the transcript's path and size: when it is still the known stamp it prints only
{"path", "stamp"}, so the mod can poll cheaply, and a new session (after /clear, resume or a
new chat) never passes for the old one. Prints {"error"} when the terminal has no session.
"""

import json
import os
import re
import sqlite3
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "lib"))
import agent_session  # noqa: E402

TEXT_TYPES = ("text", "input_text", "output_text")
# Tool calls that hand the turn back to the person, so the text before them is a reply.
ASK_TOOLS = ("AskQuestion",)
USER_QUERY = re.compile(r"<user_query>\s*(.*?)\s*</user_query>", re.DOTALL)
ASK_ANSWER = re.compile(r"^(User questions responses:|Question [^:\n]*:)\s*", re.MULTILINE)


def cursor_store(store):
    """What Cursor's transcript leaves out, read from the session's chat store.

    The transcript writes the agent's thinking and its answer as one text, and drops the
    person's answers to the agent's questions. Returns (thinking, answers): every thinking
    text, longest first, and the person's answer keyed by the reply that asked. None when
    the store can't be read; the transcript is then used as it is.
    """
    if not store:
        return None
    thinking, asked, results = set(), {}, {}
    try:
        con = sqlite3.connect(f"file:{store}?mode=ro", uri=True, timeout=2)
        for (data,) in con.execute("select data from blobs"):
            try:
                blob = json.loads(data)
            except ValueError:
                continue
            content = blob.get("content") if isinstance(blob, dict) else None
            if not isinstance(content, list):
                continue
            parts = [b for b in content if isinstance(b, dict)]
            if blob.get("role") == "assistant":
                thinking.update(b.get("text") or "" for b in parts if b.get("type") == "reasoning")
                text = "".join(b.get("text") or "" for b in parts if b.get("type") == "text").strip()
                for b in parts:
                    if b.get("type") == "tool-call" and b.get("toolName") in ASK_TOOLS:
                        asked[b.get("toolCallId")] = text
            elif blob.get("role") == "tool":
                for b in parts:
                    if b.get("type") == "tool-result" and isinstance(b.get("result"), str):
                        results[b.get("toolCallId")] = b["result"]
        con.close()
    except sqlite3.Error:
        return None
    answers = {text: ASK_ANSWER.sub("", results[call]).strip() for call, text in asked.items() if call in results}
    return sorted((t for t in thinking if t.strip()), key=len, reverse=True), answers


def without(text, thinking):
    for thought in thinking:
        text = text.replace(thought, "").replace(thought.strip(), "")
    return text.strip()


def message(row):
    """(role, content, final) of a Claude, Cursor or Codex transcript row that is a message.

    `final` is false for an assistant message that is a progress note, not a reply.
    """
    if row.get("isSidechain") or row.get("isMeta"):
        return None
    if row.get("type") == "response_item":  # Codex
        payload = row.get("payload") or {}
        if payload.get("type") != "message":
            return None
        return payload.get("role"), payload.get("content"), payload.get("phase") != "commentary"
    if row.get("type") in ("user", "assistant"):  # Claude: one row per content block
        msg = row.get("message") or {}
        return row["type"], msg.get("content"), msg.get("stop_reason") != "tool_use"
    if row.get("role") in ("user", "assistant"):  # Cursor: text and tool calls in one row
        content = (row.get("message") or {}).get("content")
        tools = [b.get("name") for b in content or [] if isinstance(b, dict) and b.get("type") == "tool_use"]
        return row["role"], content, all(name in ASK_TOOLS for name in tools)
    return None


def texts(content):
    if isinstance(content, str):
        return [content]
    return [b.get("text") or "" for b in content or [] if isinstance(b, dict) and b.get("type") in TEXT_TYPES]


def question_of(content):
    parts = []
    for part in texts(content):
        query = USER_QUERY.search(part)  # Cursor wraps the prompt in <user_query>
        if query:
            parts.append(query.group(1))
        # Command output, system notes and Codex's instructions preamble are not prompts.
        elif not part.lstrip().startswith(("<", "# AGENTS.md instructions")):
            parts.append(part)
    return "\n".join(parts).strip()


def sent_mid_turn(row):
    """The prompt of a Claude row for a message the person sent while the agent worked."""
    attachment = row.get("attachment") or {}
    if row.get("type") == "attachment" and attachment.get("type") == "queued_command" \
            and (attachment.get("origin") or {}).get("kind") == "human":
        return (attachment.get("prompt") or "").strip()
    return ""


def replies(path, cursor=None):
    store = cursor_store(cursor)
    out, question = [], None
    with open(path) as f:
        for line in f:
            if '"user"' not in line and '"assistant"' not in line and '"queued_command"' not in line:
                continue
            try:
                row = json.loads(line)
            except ValueError:
                continue
            extra = sent_mid_turn(row)
            if extra and extra not in (question or ""):
                question = f"{question}\n\n{extra}" if question else extra
            found = message(row)
            if not found:
                continue
            role, content, final = found
            if role == "user":
                question = question_of(content) or question
            elif role == "assistant":
                text = "\n\n".join(texts(content)).strip()
                if store:
                    text = without(text, store[0])
                    final = True  # with the thinking gone, what is left was written to the person
                if final and text:
                    # The prompt stays for a later reply that has no prompt of its own.
                    out.append({"question": question, "text": text})
                    if store and text in store[1]:
                        question = store[1][text]
    return out


def main():
    found = agent_session.session(sys.argv[1])
    path = (found or {}).get("transcript")
    if not path or not os.path.exists(path):
        print(json.dumps({"error": "No agent session in this terminal yet." if not found else "No transcript for this session yet."}))
        return
    stamp = f"{path}:{os.path.getsize(path)}"
    result = {"path": path, "stamp": stamp}
    if len(sys.argv) < 3 or sys.argv[2] != stamp:
        result["replies"] = replies(path, found.get("store"))
    print(json.dumps(result))


if __name__ == "__main__":
    main()
