#!/usr/bin/env -S python3 -I
"""The global orchestrator's permission gate: a Cursor project hook (setup.sh installs it).

  python3 -I gate.py tool|mcp   reads the hook's JSON on stdin, prints allow or deny

Cursor asks before running anything not on cli-config.json's allow list, and the orchestrator
has nobody to answer, so this hook refuses it instead, as Claude's dontAsk mode did. A deny
here also wins over allow rules Cursor merges from Anil's own configs. Every tool call
(preToolUse) is refused except:
- Shell: only `board-hc` with one of the subcommands below, and no other command, pipe,
  redirect or substitution.
- Read and Grep (Cursor's Glob too): only under the folders spaces work in, this checkout and
  its own folder. Never ~/.claude/projects (other sessions' transcripts).
MCP calls (beforeMCPExecution) are always refused.
"""

from __future__ import annotations  # Herdr may run macOS's Python 3.9

import json
import os
import shlex
import sys

# board-hc subcommands that take no arguments, and those that take some.
BARE = {"spaces", "folders", "examples", "default", "memory", "agents", "push", "sweep", "--help"}
WITH_ARGS = {"remember", "agents", "get", "read", "wait", "send", "neon", "split", "new", "card", "diff", "merge"}
HOME = os.path.expanduser("~")
APP = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))
ROOTS = [os.path.join(HOME, "Code"), os.path.join(HOME, ".herdr", "worktrees"), APP,
         os.path.join(HOME, ".claude", "herdr-side", "global")]
NEVER = os.path.join(HOME, ".claude", "projects")


def shell_ok(command: str) -> bool:
    # $ and backticks expand even inside double quotes; refuse them anywhere.
    if any(c in command for c in "$`\n\r"):
        return False
    lex = shlex.shlex(command, posix=True, punctuation_chars=True)
    lex.whitespace_split = True
    lex.commenters = ""  # shlex drops "#..." even mid-word, where the shell doesn't
    try:
        words = list(lex)
    except ValueError:  # an unclosed quote
        return False
    # Unquoted ; & | < > ( ) come out as their own words.
    if any(w and all(c in ";&|<>()" for c in w) for w in words):
        return False
    if len(words) < 2 or words[0] != "board-hc":
        return False
    return words[1] in BARE if len(words) == 2 else words[1] in WITH_ARGS


def inside(path: str, root: str) -> bool:
    return path == root or path.startswith(root.rstrip(os.sep) + os.sep)


def read_ok(path: str) -> bool:
    path = os.path.realpath(os.path.expanduser(path))
    roots = [os.path.realpath(r) for r in ROOTS]
    return not inside(path, os.path.realpath(NEVER)) and any(inside(path, r) for r in roots)


def main() -> None:
    kind = sys.argv[1] if len(sys.argv) > 1 else ""
    try:
        event = json.load(sys.stdin)
    except ValueError:
        event = {}
    tool, args = event.get("tool_name"), event.get("tool_input") or {}
    if kind == "tool" and tool == "Shell":
        ok, why = shell_ok(str(args.get("command") or "")), "Only board-hc commands are allowed (board-hc --help)."
    elif kind == "tool" and tool in ("Read", "Grep"):
        # Grep with no path searches the workspace folders.
        path = args.get("file_path") or args.get("path")
        ok, why = not path or read_ok(str(path)), "You can read only ~/Code, ~/.herdr/worktrees and ~/.config/herdr-app."
    else:
        ok, why = False, f"{tool or 'MCP'} is not available to the orchestrator: use board-hc, Read and Grep."
    print(json.dumps({"permission": "allow"} if ok else {"permission": "deny", "agent_message": why}))


if __name__ == "__main__":
    main()
