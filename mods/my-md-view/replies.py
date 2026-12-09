"""Print a coding agent session's replies as JSON for the my-md-view mod.

Usage: replies.py <session id> [known size]
Finds the session's transcript (Claude Code, cursor-agent or Codex) by its id and prints
{"path", "size", "replies": [{"question", "text"}]}. A reply is a message the agent
wrote to the person and then stopped: progress notes written between tool calls are left
out. `question` is the prompt before it, or null when the agent replied again without a
new prompt in the transcript (Cursor doesn't record answers to its own questions).
When the file still has the known size it prints only {"path", "size"}, so the mod can
poll cheaply. Prints {"error"} when no transcript has that id.
"""

import glob
import json
import os
import re
import sys

# Where each agent keeps a session's transcript. cursor-agent writes to the Claude folder
# when it runs a Claude model, and to its own folder otherwise.
PATTERNS = (
    "~/.claude/projects/*/{id}.jsonl",
    "~/.cursor/projects/*/agent-transcripts/{id}/{id}.jsonl",
    "~/.codex/sessions/*/*/*/rollout-*-{id}.jsonl",
)
TEXT_TYPES = ("text", "input_text", "output_text")
# Tool calls that hand the turn back to the person, so the text before them is a reply.
ASK_TOOLS = ("AskQuestion",)
USER_QUERY = re.compile(r"<user_query>\s*(.*?)\s*</user_query>", re.DOTALL)


def find_transcript(session):
    if not re.fullmatch(r"[A-Za-z0-9-]+", session):
        return None
    found = [p for pattern in PATTERNS for p in glob.glob(os.path.expanduser(pattern.format(id=session)))]
    return max(found, key=os.path.getmtime) if found else None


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


def replies(path):
    out, question = [], None
    with open(path) as f:
        for line in f:
            if '"user"' not in line and '"assistant"' not in line:
                continue
            try:
                found = message(json.loads(line))
            except ValueError:
                continue
            if not found:
                continue
            role, content, final = found
            if role == "user":
                question = question_of(content) or question
            elif role == "assistant" and final:
                text = "\n\n".join(texts(content)).strip()
                if text:
                    out.append({"question": question, "text": text})
                    question = None
    return out


def main():
    path = find_transcript(sys.argv[1])
    if not path:
        print(json.dumps({"error": "No transcript found for this session yet."}))
        return
    size = str(os.path.getsize(path))
    result = {"path": path, "size": size}
    if len(sys.argv) < 3 or sys.argv[2] != size:
        result["replies"] = replies(path)
    print(json.dumps(result))


if __name__ == "__main__":
    main()
