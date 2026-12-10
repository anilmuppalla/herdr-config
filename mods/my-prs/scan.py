"""List the GitHub PRs in the agent conversations of the given Herdr terminals.

Usage: python3 -I scan.py <terminal address>...
Prints {"created": [{url, terminal}], "referenced": [{url, terminal}]}. A PR is
"created" when its URL came back from a shell call that ran `gh pr create`, and
"referenced" when its link is written in your messages or the agent's replies.
Reads Claude Code, Codex and Cursor sessions through lib/agent_session.py.
"""

from __future__ import annotations  # Herdr may run macOS's Python 3.9

import json
import os
import re
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "lib"))
import agent_session  # noqa: E402

PR_URL = re.compile(r"https://github\.com/([\w.-]+)/([\w.-]+)/pull/(\d+)")
# `gh pr create` run as a command (line start or after ; & | ( `, maybe after VAR=value
# settings), not quoted inside another.
GH_PR_CREATE = re.compile(r"(?:^|[;&|(`])\s*(?:\w+=\S*\s+)*gh\s+pr\s+create\b", re.M)


def urls(text: str) -> list[str]:
    return [f"https://github.com/{o}/{r}/pull/{n}" for o, r, n in PR_URL.findall(text)]


def scan(events) -> tuple[list[str], list[str]]:
    created, referenced, creating = [], [], set()
    for event in events:
        # Referenced: links written in your messages or the agent's replies,
        # not links that only showed up in tool output (searches, reads).
        if event["type"] == "text":
            referenced += urls(event["text"])
        elif event["type"] == "tool_call" and GH_PR_CREATE.search(event["command"]):
            creating.add(event["call"])
        elif event["type"] == "tool_result" and event["call"] in creating:
            # gh pr create prints the new PR's URL last; earlier ones came from other commands.
            created += urls(event["output"])[-1:]
    return created, referenced


def main() -> int:
    created, referenced = {}, {}
    for terminal in sys.argv[1:]:
        made, seen = scan(agent_session.events(agent_session.session(terminal)))
        for url in made:
            created.setdefault(url, terminal)
        for url in seen:
            referenced.setdefault(url, terminal)
    print(json.dumps({
        "created": [{"url": u, "terminal": t} for u, t in created.items()],
        "referenced": [{"url": u, "terminal": t} for u, t in referenced.items() if u not in created],
    }))
    return 0


if __name__ == "__main__":
    sys.exit(main())
