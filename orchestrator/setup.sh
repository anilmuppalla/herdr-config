#!/bin/zsh
# Sets up a folder for the orchestrator's Cursor agent: prompt.md as its AGENTS.md, its own
# Cursor config folder (cursor/, with cli-config.json) and its hooks: gate.py (failing closed:
# a hook that errors or times out refuses) and session.py's, which saves the chat id. Used by
# launch.sh and evals/run.py. Copies, not links: Cursor won't load a linked hooks.json.
#   setup.sh <folder>
set -eu
here=${0:A:h} ws=$1
mkdir -p "$ws/.cursor" "$ws/cursor"
cp "$here/prompt.md" "$ws/AGENTS.md"
cp "$here/cli-config.json" "$ws/cursor/cli-config.json"
python3 -I - "$here" "$ws/.cursor/hooks.json" <<'EOF'
import json, shlex, sys
here, out = sys.argv[1:]
gate = f"python3 -I {shlex.quote(here + '/gate.py')}"
hooks = {"preToolUse": [{"command": f"{gate} tool", "failClosed": True}],
         "beforeMCPExecution": [{"command": f"{gate} mcp", "failClosed": True}],
         # sessionStart misses /clear; every prompt carries the chat id too.
         "sessionStart": [{"command": f"python3 -I {shlex.quote(here + '/session.py')} started"}],
         "beforeSubmitPrompt": [{"command": f"python3 -I {shlex.quote(here + '/session.py')} started"}]}
with open(out, "w") as f:
    json.dump({"version": 1, "hooks": hooks}, f, indent=2)
EOF
