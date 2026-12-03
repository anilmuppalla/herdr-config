"""List the scheduled tasks of the Claude desktop app and the Codex app.

Usage: python3 -I scan.py
Prints {"claude": [task], "codex": [task]}, each task {id, name, schedule, on, last, file, url}:
`schedule` reads as words ("Weekdays 7:30"), `on` is false when paused, `last` is the
last run in epoch ms or null, `file` is the task's prompt file, `url` opens the task's
page in its app. Cursor keeps its
automations in its cloud only, so there is nothing to read for it here.
"""

from __future__ import annotations  # Herdr may run macOS's Python 3.9

import glob
import json
import os
import re
from datetime import datetime
from urllib.parse import quote

CLAUDE = os.path.expanduser("~/Library/Application Support/Claude/claude-code-sessions/*/*/scheduled-tasks.json")
CODEX = os.path.expanduser("~/.codex/automations/*/automation.toml")
DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
KNOWN_RRULE = {"FREQ", "BYHOUR", "BYMINUTE", "BYSECOND", "BYDAY"}
RRULE_DAYS = {"SU": 0, "MO": 1, "TU": 2, "WE": 3, "TH": 4, "FR": 5, "SA": 6}


def days(numbers: set[int] | None) -> str:
    if not numbers or len(numbers) == 7:
        return "Daily"
    if numbers == {1, 2, 3, 4, 5}:
        return "Weekdays"
    if numbers == {0, 6}:
        return "Weekends"
    return ", ".join(DAYS[n] for n in sorted(numbers))


def times(hours: list[str], minutes: list[str]) -> str:
    return ", ".join(f"{int(h)}:{int(m):02d}" for h in hours for m in minutes)


def cron_days(field: str) -> set[int] | None:
    """The day-of-week field of a cron expression: "*", "1-5", "1,3", "0"."""
    if field == "*":
        return None
    out: set[int] = set()
    for part in field.split(","):
        lo, _, hi = part.partition("-")
        out.update(n % 7 for n in range(int(lo), int(hi or lo) + 1))
    return out


def from_cron(expr: str) -> str:
    try:
        minute, hour, dom, month, dow = expr.split()
        if dom != "*" or month != "*" or not hour.replace(",", "").isdigit() or not minute.replace(",", "").isdigit():
            return expr
        return f"{days(cron_days(dow))} {times(hour.split(','), minute.split(','))}"
    except ValueError:
        return expr


def from_rrule(rule: str) -> str:
    parts = dict(p.split("=", 1) for p in rule.removeprefix("RRULE:").split(";") if "=" in p)
    # Anything else (INTERVAL, COUNT, UNTIL...) changes the schedule: show the rule as written.
    if parts.get("FREQ") not in ("DAILY", "WEEKLY") or "BYHOUR" not in parts or set(parts) - KNOWN_RRULE:
        return rule
    if parts["FREQ"] == "WEEKLY" and "BYDAY" not in parts:  # weekly on the start date's day
        return rule
    try:
        by_day = {RRULE_DAYS[d] for d in parts["BYDAY"].split(",")} if "BYDAY" in parts else None
        return f"{days(by_day)} {times(parts['BYHOUR'].split(','), parts.get('BYMINUTE', '0').split(','))}"
    except (KeyError, ValueError):  # a day or time this doesn't read: show the rule as written
        return rule


def epoch_ms(iso: str | None) -> int | None:
    if not iso:
        return None
    try:
        return int(datetime.fromisoformat(iso.replace("Z", "+00:00")).timestamp() * 1000)
    except ValueError:
        return None


def claude_tasks() -> list[dict]:
    seen: dict[str, dict] = {}
    for path in glob.glob(CLAUDE):
        try:
            with open(path) as f:
                tasks = json.load(f).get("scheduledTasks", [])
        except (OSError, ValueError):
            continue
        for t in tasks:
            if not isinstance(t, dict) or not t.get("id"):
                continue
            seen[t["id"]] = {
                "id": t["id"],
                "name": t.get("displayName") or t["id"],
                "schedule": from_cron(t.get("cronExpression", "")),
                "on": bool(t.get("enabled")),
                "last": epoch_ms(t.get("lastRunAt")),
                "file": t.get("filePath"),
                "url": f"claude://claude.ai/epitaxy/scheduled/{quote(t['id'], safe='')}",
            }
    return list(seen.values())


def codex_tasks() -> list[dict]:
    out = []
    for path in glob.glob(CODEX):
        try:
            with open(path) as f:
                text = f.read()
        except OSError:
            continue
        # Top-level `key = "value"` lines are all this needs; macOS's Python has no tomllib.
        fields = dict(re.findall(r'^(\w+)\s*=\s*"(.*?)"\s*(?:#.*)?$', text, re.M))
        task_id = fields.get("id") or os.path.basename(os.path.dirname(path))
        out.append({
            "id": task_id,
            "name": fields.get("name") or fields.get("id", ""),
            "schedule": from_rrule(fields.get("rrule", "")),
            "on": fields.get("status") == "ACTIVE",
            "last": None,
            "file": path,
            "url": f"codex://automations/{quote(task_id, safe='')}?automationSource=local",
        })
    return out


print(json.dumps({"claude": claude_tasks(), "codex": codex_tasks()}))
