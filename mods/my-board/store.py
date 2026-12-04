"""The board's tasks file, written by one process at a time (an flock on tasks.json.lock).

Both the board mod and the global orchestrator's board-hc change cards, so every write goes
through here: read the file, change one card, write it back atomically.

Usage (the board mod runs these; each prints the whole board as JSON):
  python3 -I store.py add '<task json>'
  python3 -I store.py rm <task id>
  python3 -I store.py set <task id> '<fields json>'          fields to merge; null removes one
  python3 -I store.py session <task id> '<session json>'     add an agent session to the card
  python3 -I store.py set-session <task id> <terminal> '<fields json>'
  python3 -I store.py answer <task id> <terminal> <claude session id>
                                  store the agent's last answer, read from its Claude transcript
  python3 -I store.py follow-up <task id> <turn>   its agent is working again: a new turn, out of
                                  Done; a no-op unless the card is still on <turn>
  python3 -I store.py ready-to-merge <task id>     its code card's agent committed its change and the
                                  checks passed: the card shows in Ready to merge until it is
                                  done, needs Anil or gets a follow-up (prints one line, not the board)
  python3 -I store.py thread <task id> <terminal> <from> <text>    log a message in the card's thread
  python3 -I store.py example <folder> <task text>                remember a space Anil picked for a task
  python3 -I store.py attach <task id> '<paths json>'      add files before the card's agent starts;
                                  prints "attached": false (and changes nothing) once it has one
  python3 -I store.py detach <task id> <path>
  python3 -I store.py launch <task id> [new|move]
                                  claim the card for a launch: later attaches are refused;
                                  prints "claimed": false (and changes nothing) while another
                                  launch holds it, or ("new") once it has an agent
  python3 -I store.py release <task id> <token>    end that launch's claim (token: its "launching")
  python3 -I store.py read                the board as it is (the mod's read when tasks.json is too big)

Every write stamps the cards it changed with "updated" (ms). Every board printed carries "rev", the file's revision: each write adds one, so a reader can
drop an answer older than a board it already shows.
"""

from __future__ import annotations  # Herdr may run macOS's Python 3.9

import fcntl
import glob
import json
import os
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
DIR = os.path.realpath(os.path.join(HERE, "..", "..", "data", "my-board"))
FILE = os.path.join(DIR, "tasks.json")
THREADS = os.path.join(DIR, "threads")
PROJECTS = os.path.expanduser("~/.claude/projects")
ANSWER_MAX = 6000
MEMORY = os.path.join(DIR, "memory.jsonl")  # Anil's standing instructions to the orchestrator
EXAMPLES = os.path.join(DIR, "examples.jsonl")  # Anil's manual space picks, newest last
SETTINGS = os.path.join(DIR, "settings.json")  # {"default_folder": ...}
DEFAULT_FOLDER = os.path.expanduser("~/Code/research")
LAUNCH_MS = 120_000  # a launch claim older than this was a launch that died
REV = 0  # the revision of the board last read or written



def private(path: str, flags: int) -> int:
    """open()'s opener for board files: new ones are readable by Anil only (0600)."""
    return os.open(path, flags, 0o600)


def makedirs(path: str) -> None:
    """Board folders are 0700."""
    os.makedirs(path, mode=0o700, exist_ok=True)
    os.chmod(path, 0o700)  # and one made before this was, too

def read() -> list[dict]:
    """The cards. Only a missing file is an empty board: any other failure raises, so a
    write never replaces a board it couldn't read."""
    global REV
    try:
        with open(FILE) as f:
            data = json.load(f)
    except FileNotFoundError:
        REV = 0
        return []
    except ValueError as e:
        raise ValueError(f"{FILE} is not valid JSON: {e}") from e
    tasks = data.get("tasks") if isinstance(data, dict) else None
    if not isinstance(tasks, list):
        raise ValueError(f"{FILE} has no task list")
    rev = data.get("rev")
    REV = rev if isinstance(rev, int) else 0
    return tasks


def mutate(change) -> list[dict]:
    """Runs change(tasks) under the lock and saves what it leaves, unless it returns False."""
    global REV
    makedirs(DIR)
    with open(FILE + ".lock", "w", opener=private) as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        tasks = read()
        before = {t.get("id"): json.dumps(t, sort_keys=True) for t in tasks}
        if change(tasks) is False:
            return tasks
        # Each card this write changed (or added) gets "updated", for the board's Updated sort.
        now = now_ms()
        for t in tasks:
            if before.get(t.get("id")) != json.dumps(t, sort_keys=True):
                t["updated"] = now
        tmp = f"{FILE}.{os.getpid()}.tmp"
        with open(tmp, "w", opener=private) as f:
            f.write(json.dumps({"rev": REV + 1, "tasks": tasks}, indent=2) + "\n")
        os.replace(tmp, FILE)
        REV += 1
        return tasks


def find(tasks: list[dict], task_id: str) -> dict:
    task = next((t for t in tasks if t.get("id") == task_id), None)
    if task is None:
        raise KeyError(f"no card {task_id}")
    return task


def merge(target: dict, fields: dict) -> None:
    for k, v in fields.items():
        if v is None:
            target.pop(k, None)
        else:
            target[k] = v


def sessions(task: dict) -> list[dict]:
    """The card's agent sessions. A v1 card has only `terminal`: that is its one session."""
    if "sessions" not in task:
        task["sessions"] = [{"terminal": task["terminal"], "space": task.get("space"), "folder": task.get("folder"),
                             "session": None, "started": task.get("created")}] if task.get("terminal") else []
    return task["sessions"]


def set_fields(task_id: str, fields: dict) -> list[dict]:
    return mutate(lambda tasks: merge(find(tasks, task_id), fields))


def add_session(task_id: str, session: dict) -> list[dict]:
    def change(tasks):
        task = find(tasks, task_id)
        sessions(task).append(session)
        next_turn(task)
        # The newest session is the card's own terminal, space and folder (v1 fields).
        merge(task, {"terminal": session["terminal"], "space": session.get("space"), "folder": session.get("folder")})
    return mutate(change)


def set_session(task_id: str, terminal: str, fields: dict) -> list[dict]:
    def change(tasks):
        task = find(tasks, task_id)
        s = next((s for s in sessions(task) if s.get("terminal") == terminal), None)
        if s is None:
            raise KeyError(f"card {task_id} has no session in {terminal}")
        merge(s, fields)
        if task.get("terminal") == terminal and fields.get("terminal"):
            task["terminal"] = fields["terminal"]
    return mutate(change)


def now_ms() -> int:
    return int(time.time() * 1000)


def claimed(task: dict) -> bool:
    """Whether a launch holds the card now (its message is already built)."""
    return now_ms() - (task.get("launching") or 0) < LAUNCH_MS


def started(task: dict) -> bool:
    """Whether the card has an agent, or one is being launched."""
    return bool(sessions(task)) or claimed(task)


def next_turn(task: dict) -> None:
    """Counts each new piece of work for the card's agents (a new session, or a follow-up), so a
    queued event from before it can't mark the card done (finish)."""
    task["turn"] = (task.get("turn") or 0) + 1


def attach(task_id: str, paths: list[str]) -> tuple[list[dict], bool]:
    """Adds files to a card whose agent hasn't started; False (nothing written) once it has."""
    attached = False

    def change(tasks):
        nonlocal attached
        task = find(tasks, task_id)
        if started(task):
            return False
        task["files"] = list(dict.fromkeys([*(task.get("files") or []), *paths]))
        attached = True
    return mutate(change), attached


def detach(task_id: str, path: str) -> tuple[list[dict], bool]:
    """Removes a file, only before the card's agent starts: after, it is in the agent's message.
    False (nothing written) once it has started or is starting."""
    detached = False

    def change(tasks):
        nonlocal detached
        task = find(tasks, task_id)
        if started(task):
            return False
        merge(task, {"files": [f for f in task.get("files") or [] if f != path] or None})
        detached = True
    return mutate(change), detached


def launch(task_id: str, mode: str = "new") -> dict:
    """Claims the card for one launch under the lock: {"claimed", "task", "why"}. The task is the
    card as it is now, so the agent's first message has every file attached so far and later
    ones are refused; its "launching" is the token release() takes. Refused (nothing
    written) while another launch holds the card, and in mode "new" (routing) once the card has
    an agent; mode "move" (Anil picked a space for a card that has one) allows that."""
    result = {"claimed": False}

    def change(tasks):
        task = find(tasks, task_id)
        if claimed(task):
            result["why"] = "another launch is starting its agent"
        elif mode == "new" and sessions(task):
            result["why"] = f"it already has an agent ({sessions(task)[-1].get('terminal')})"
        else:
            task["launching"] = now_ms()
            result["claimed"] = True
        result["task"] = dict(task)
        return result["claimed"]
    mutate(change)
    return result


def release(task_id: str, token: int) -> list[dict]:
    """Ends a launch's claim, only if it is still that launch's (a stale one may have been taken over)."""
    def change(tasks):
        task = find(tasks, task_id)
        if task.get("launching") != token:
            return False
        task.pop("launching")
    return mutate(change)


def finish(task_id: str, turn: int) -> list[dict]:
    """Marks the card done, only if nothing was sent to its agents since `turn` (an event's, or
    card get's): a queued event from an older session or turn can't close a moved or followed-up card."""
    def change(tasks):
        task = find(tasks, task_id)
        if (task.get("turn") or 0) != turn:
            raise ValueError(f"card {task_id} moved on (turn {task.get('turn') or 0}, not {turn}): not marked done")
        merge(task, {"done": now_ms(), "needs": None, "ready": None})
    return mutate(change)


def ready_to_merge(task_id: str) -> list[dict]:
    """The card's code agent says its change is committed and checked: the orchestrator merges it."""
    return set_fields(task_id, {"ready": now_ms()})


def follow_up(task_id: str, turn: int) -> list[dict]:
    """The card's latest agent started working again after it finished (Anil typed in its tab):
    a new turn, so an event or verdict from before can't mark it done, and out of Done. Only from
    the turn the watcher saw, so a retry or a move in between changes nothing."""
    def change(tasks):
        task = find(tasks, task_id)
        if (task.get("turn") or 0) != turn:
            return False
        merge(task, {"done": None, "needs": None, "ready": None})
        next_turn(task)
    return mutate(change)


def append_thread(task_id: str, terminal: str, text: str, sender: str = "orchestrator", advance: bool = True) -> None:
    """One line per message sent to the card's agents (by the orchestrator or by Anil). advance=False
    for a launch's first message: add_session already counted that turn."""
    if advance:
        mutate(lambda tasks: next_turn(find(tasks, task_id)))
    else:
        find(read(), task_id)
    makedirs(THREADS)
    line = json.dumps({"at": now_ms(), "terminal": terminal, "text": text, "from": sender}) + "\n"
    with open(os.path.join(THREADS, f"{os.path.basename(task_id)}.jsonl"), "a", opener=private) as f:
        f.write(line)


def add_example(folder: str, text: str) -> None:
    makedirs(DIR)
    with open(EXAMPLES, "a", opener=private) as f:
        f.write(json.dumps({"at": int(time.time() * 1000), "task": text, "folder": folder}) + "\n")


def remember(text: str) -> None:
    makedirs(DIR)
    with open(MEMORY, "a", opener=private) as f:
        f.write(json.dumps({"at": int(time.time() * 1000), "text": text}) + "\n")


def memory(limit: int = 30) -> list[dict]:
    try:
        with open(MEMORY) as f:
            return [json.loads(line) for line in f if line.strip()][-limit:]
    except (OSError, ValueError):
        return []


def examples(limit: int = 30) -> list[dict]:
    """The newest manual picks, newest last."""
    try:
        with open(EXAMPLES) as f:
            rows = [json.loads(line) for line in f if line.strip()]
    except (OSError, ValueError):
        return []
    return rows[-limit:]


def default_folder() -> str:
    """Where tasks with no repo or code target go (research, Slack, docs, planning)."""
    try:
        with open(SETTINGS) as f:
            return json.load(f).get("default_folder") or DEFAULT_FOLDER
    except (OSError, ValueError):
        return DEFAULT_FOLDER


def last_answer(session_id: str) -> str | None:
    """The text of the session's last assistant message, once the turn is written: None while
    the newest prompt has no answer after it, or when the transcript can't be read."""
    paths = glob.glob(os.path.join(PROJECTS, "*", f"{os.path.basename(session_id)}.jsonl"))
    if not paths:
        return None
    rows = []
    try:
        with open(paths[0]) as f:
            for line in f:
                try:
                    rows.append(json.loads(line))
                except ValueError:
                    pass
    except OSError:
        return None
    answer, message_id = None, None
    for r in rows:
        if r.get("isSidechain"):
            continue
        content = (r.get("message") or {}).get("content")
        if r.get("type") == "user":
            # A typed prompt (not a tool result) starts a turn its answer must come after.
            if isinstance(content, str) or any(c.get("type") == "text" for c in content or [] if isinstance(c, dict)):
                answer, message_id = None, None
        elif r.get("type") == "assistant" and isinstance(content, list):
            text = "\n\n".join(c["text"] for c in content if isinstance(c, dict) and c.get("type") == "text" and c.get("text"))
            if not text:
                continue
            mid = r["message"].get("id")
            answer = answer + "\n\n" + text if mid and mid == message_id else text
            message_id = mid
    return answer


def store_answer(task_id: str, terminal: str, session_id: str, tries: int = 10) -> list[dict]:
    """Waits a little for the turn's answer to reach the transcript, then puts it on the session."""
    for i in range(tries):
        text = last_answer(session_id)
        if text:
            break
        time.sleep(1)
    else:
        raise KeyError(f"no answer in the transcript of {session_id}")
    if len(text) > ANSWER_MAX:
        text = text[:ANSWER_MAX].rstrip() + f"\n\n*Trimmed: the full answer is {len(text)} characters; open the session to read it.*"
    return set_session(task_id, terminal, {"answer": text, "answer_at": int(time.time() * 1000)})


def main(argv: list[str]) -> None:
    cmd, rest = (argv[0], argv[1:]) if argv else ("", [])
    if cmd == "add" and len(rest) == 1:
        task = json.loads(rest[0])
        tasks = mutate(lambda tasks: tasks.append(task))
    elif cmd == "rm" and len(rest) == 1:
        tasks = mutate(lambda tasks: tasks.__setitem__(slice(None), [t for t in tasks if t.get("id") != rest[0]]))
    elif cmd == "set" and len(rest) == 2:
        tasks = set_fields(rest[0], json.loads(rest[1]))
    elif cmd == "session" and len(rest) == 2:
        tasks = add_session(rest[0], json.loads(rest[1]))
    elif cmd == "set-session" and len(rest) == 3:
        tasks = set_session(rest[0], rest[1], json.loads(rest[2]))
    elif cmd == "answer" and len(rest) == 3:
        tasks = store_answer(*rest)
    elif cmd == "example" and len(rest) == 2:
        add_example(rest[0], rest[1])
        tasks = read()
    elif cmd == "attach" and len(rest) == 2:
        tasks, attached = attach(rest[0], json.loads(rest[1]))
        print(json.dumps({"tasks": tasks, "rev": REV, "attached": attached}))
        return
    elif cmd == "detach" and len(rest) == 2:
        tasks, detached = detach(*rest)
        print(json.dumps({"tasks": tasks, "rev": REV, "detached": detached}))
        return
    elif cmd == "launch" and len(rest) in (1, 2) and (rest[1:] or ["new"])[0] in ("new", "move"):
        print(json.dumps(launch(*rest)))
        return
    elif cmd == "release" and len(rest) == 2:
        tasks = release(rest[0], int(rest[1]))
    elif cmd == "follow-up" and len(rest) == 2:
        tasks = follow_up(rest[0], int(rest[1]))
    elif cmd == "ready-to-merge" and len(rest) == 1:
        ready_to_merge(rest[0])
        print(f"Card {rest[0]} is ready to merge.")
        return
    elif cmd == "thread" and len(rest) == 4:
        append_thread(rest[0], rest[1], rest[3], rest[2])
        tasks = read()
    elif cmd == "read" and not rest:
        tasks = read()
    else:
        sys.exit(__doc__)
    print(json.dumps({"tasks": tasks, "rev": REV}))


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except KeyError as e:
        sys.exit(str(e.args[0]))
    except (OSError, ValueError) as e:
        sys.exit(f"can't read or write the board: {e}")
