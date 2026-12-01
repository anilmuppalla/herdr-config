"""Pick where a board task should run, with one headless Claude call.

Usage:
  python3 -I route.py folders   prints the candidate folders as a JSON list
  python3 -I route.py route '<json>'
                                takes {"task", "spaces": [{id, name, folder}]} and prints {"kind": "space", "space", "note"},
                                {"kind": "folder", "folder", "note"} or {"kind": "unsure", "note"}

Candidate folders are the folders directly under ~/Code, plus ~/.config/herdr-app itself.
The answer is checked against the candidates here: Claude can only pick, never invent a path.
Anil's past manual picks and the default folder (store.py) steer it, as in the orchestrator.
"""

from __future__ import annotations  # Herdr may run macOS's Python 3.9

import json
import os
import re
import subprocess
import sys

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))  # -I leaves the script's folder off
import store  # noqa: E402

HOME = os.path.expanduser("~")
ROOTS = [os.path.join(HOME, "Code")]
EXTRA = [os.path.join(HOME, ".config", "herdr-app")]
MODEL = "haiku"

PROMPT = """You route one task to the place where a coding agent should work on it.

Task:
{task}

Open spaces (id, name, folder):
{spaces}

Folders with no open space:
{folders}

Past tasks and the folder the person picked for each:
{examples}

Default folder for tasks with no repo or code target: {default}

Apply these rules in order and stop at the first that fits:
a. The task names a space or a repo: use it (an open space if it has one, else its folder).
b. A past task is similar: use the same folder.
c. An open space's folder, or a folder with no open space, matches the task: use it.
d. The task has no repo or code target (research, a Slack or doc question, planning, a summary): use the default folder.
e. Otherwise pick the most likely choice as a best guess, and say it is a guess in the note.
Answer unsure only when the task gives nothing to go on at all, or when a wrong place could do harm.

Pick only from the lists above, copying the id or folder exactly. Reply with one JSON object and nothing else:
{{"kind": "space", "space": "<id>", "note": "<one line why>"}}
{{"kind": "folder", "folder": "<folder>", "note": "<one line why>"}}
{{"kind": "unsure", "note": "<one line why>"}}"""


def clean(path: str) -> str:
    return path.rstrip("/") or "/"


def folders() -> list[str]:
    out = []
    for root in ROOTS:
        try:
            names = sorted(os.listdir(root), key=str.lower)
        except OSError:
            continue
        out += [os.path.join(root, n) for n in names if not n.startswith(".") and os.path.isdir(os.path.join(root, n))]
    return out + [p for p in EXTRA if os.path.isdir(p)]


def ask(prompt: str) -> dict:
    r = subprocess.run(
        ["claude", "-p", "--model", MODEL, "--safe-mode", "--tools", "", "--no-session-persistence", prompt],
        capture_output=True, text=True, timeout=90, cwd=HOME,
    )
    if r.returncode != 0:
        lines = (r.stderr or r.stdout).strip().splitlines()
        raise RuntimeError(lines[-1] if lines else "claude failed")
    match = re.search(r"\{.*\}", r.stdout, re.S)
    if not match:
        raise ValueError("no JSON in the router's reply")
    return json.loads(match.group(0))


def route(task: str, spaces: list[dict]) -> dict:
    candidates = folders()
    by_folder = {clean(s["folder"]): s["id"] for s in spaces if s.get("folder")}
    free = [f for f in candidates if clean(f) not in by_folder]
    listed = "\n".join(f"- {s['id']} | {s['name']} | {s.get('folder') or '~'}" for s in spaces) or "(none)"
    try:
        examples = "\n".join(f"- {json.dumps(e['task'])} -> {e['folder']}" for e in store.examples()) or "(none)"
        answer = ask(PROMPT.format(task=task, spaces=listed, folders="\n".join(f"- {f}" for f in free) or "(none)",
                                   examples=examples, default=store.default_folder()))
    except Exception as e:  # noqa: BLE001 - any failure leaves the pick to the person
        return {"kind": "unsure", "note": f"Router failed: {e}"}
    note = (str(answer.get("note") or "").strip().splitlines() or [""])[0][:200]
    kind = answer.get("kind")
    if kind == "space" and answer.get("space") in {s["id"] for s in spaces}:
        return {"kind": "space", "space": answer["space"], "note": note}
    if kind == "folder" and isinstance(answer.get("folder"), str):
        folder = clean(answer["folder"])
        if folder in by_folder:  # a folder that already has a space: use the space
            return {"kind": "space", "space": by_folder[folder], "note": note}
        if folder in {clean(f) for f in candidates}:
            return {"kind": "folder", "folder": folder, "note": note}
    if kind in ("space", "folder"):
        return {"kind": "unsure", "note": f"Router picked something not on the list: {note}"}
    return {"kind": "unsure", "note": note or "No clear match"}


if __name__ == "__main__":
    if sys.argv[1:] == ["folders"]:
        print(json.dumps(folders()))
    elif len(sys.argv) == 3 and sys.argv[1] == "route":
        req = json.loads(sys.argv[2])
        print(json.dumps(route(str(req["task"]), req.get("spaces") or [])))
    else:
        sys.exit(__doc__)
