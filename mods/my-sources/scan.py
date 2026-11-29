"""List the links written in the Claude conversations of the given Herdr terminals.

Usage: python3 -I scan.py <terminal address>...
Prints {"referenced": [{url, name, terminal}]}: links in your messages or the agent's
replies, not ones that only showed up in tool output or in text Claude Code adds to
your messages (<system-reminder> and similar). GitHub PR links are left to the PRs
panel. `name` is what the conversation calls the link (see `name_near`), else null.
"""

from __future__ import annotations  # Herdr may run macOS's Python 3.9

import json
import re
import subprocess
import sys

LINK = re.compile(r"https?://[^\s<>()\[\]{}\"'`|\\]+")
MARKDOWN_LINK = re.compile(r"\[([^\]\n]{1,160})\]\((https?://[^\s)]+)\)")
QUOTED = re.compile(r"[\"“]([^\"”\n]{4,90})[\"”]")
BOLD = re.compile(r"\*\*([^*\n]{3,80})\*\*")
# "- Vision doc: https://…": a few words and a colon just before the link.
LABEL = re.compile(r"(?:^|[-*>]\s+)([A-Za-z][\w '&/-]{1,40}):\s*$")
# Text Claude Code wraps around or adds to your messages.
INJECTED = re.compile(r"<(system-reminder|command-[a-z-]+|local-command-[a-z-]+|[a-z-]*context)>.*?</\1>", re.S)
GITHUB_PR = re.compile(r"^https://github\.com/[^/]+/[^/]+/pull/\d+")
GOOGLE_FILE = re.compile(r"^https://docs\.google\.com/(document|spreadsheets|presentation|forms)/d/[\w-]+")
CLAUDE_ARTIFACT = re.compile(r"^https://claude\.ai/(?:code/)?artifact/[\w-]+")
TRAILING = ".,;:!?*_~"
# Link text that says nothing about the page.
VAGUE = re.compile(r"^(here|link|this|that|url|open|open it|open the tab|click here|source|docs?|page|view|\d+|https?://.*)$", re.I)
NEAR = 100  # how many characters either side of a link a quoted name may sit
# Better names win when a link is written more than once.
MARKDOWN, QUOTE, STRONG, LABELLED = 4, 3, 2, 1


def canonical(url: str) -> str:
    """One entry per thing linked: no #anchor or trailing punctuation; a Google file or Claude
    artifact by its id (no ?share key or /edit)."""
    url = url.split("#")[0].rstrip(TRAILING)
    whole = GOOGLE_FILE.match(url) or CLAUDE_ARTIFACT.match(url)
    return whole.group(0) if whole else url


def clean(name: str) -> str | None:
    name = re.sub(r"`|\*\*", "", name).strip(" -–—:,.*_")
    quoted = QUOTED.search(name)  # `319001527 "Direct clips missing title"`: the quoted part
    if quoted:
        name = quoted.group(1).strip()
    return None if not name or VAGUE.match(name) else name


def nearest(pattern: re.Pattern, text: str, at: int, end: int) -> str | None:
    """The match closest to the link [at, end) within NEAR characters, not overlapping it."""
    best, gap = None, NEAR + 1
    for m in pattern.finditer(text):
        distance = at - m.end() if m.end() <= at else m.start() - end if m.start() >= end else None
        if distance is not None and distance < gap and clean(m.group(1)):
            best, gap = clean(m.group(1)), distance
    return best


def name_near(line: str, at: int, end: int) -> tuple[str | None, int]:
    """What the line calls the link at [at, end): a quoted title, bold text, or a "Label:" before it."""
    for pattern, score in ((QUOTED, QUOTE), (BOLD, STRONG)):
        name = nearest(pattern, line, at, end)
        if name:
            return name, score
    label = LABEL.search(line[:at])
    name = label and clean(label.group(1))
    return (name, LABELLED) if name else (None, 0)


def links(text: str) -> list[tuple[str, str | None, int]]:
    found = []
    for line in INJECTED.sub("", text).splitlines():
        if "://" not in line:
            continue
        markdown = [(m.start(), m.end(), m.group(1)) for m in MARKDOWN_LINK.finditer(line)]
        for m in LINK.finditer(line):
            url = canonical(m.group(0))
            if url.count("/") < 3 or GITHUB_PR.match(url):
                continue
            inside = next((span for span in markdown if span[0] <= m.start() < span[1]), None)
            name = inside and clean(inside[2])
            if name:
                found.append((url, name, MARKDOWN))
            else:
                start, end = (inside[0], inside[1]) if inside else (m.start(), m.end())
                found.append((url, *name_near(line, start, end)))
    return found


def transcript_for(terminal: str) -> str | None:
    result = subprocess.run(["hc", "get", terminal, "--json"], capture_output=True, text=True, timeout=10)
    if result.returncode != 0:
        return None
    return json.loads(result.stdout).get("labels", {}).get("claude.transcript")


def scan(path: str) -> list[tuple[str, str | None, int]]:
    found = []
    with open(path, errors="replace") as f:
        for line in f:
            # Most lines hold no link; skip parsing them.
            if "://" not in line:
                continue
            try:
                entry = json.loads(line)
            except ValueError:
                continue
            if entry.get("type") not in ("user", "assistant") or entry.get("isMeta"):
                continue
            content = (entry.get("message") or {}).get("content")
            for block in content if isinstance(content, list) else [content]:
                if isinstance(block, str):
                    found += links(block)
                elif isinstance(block, dict) and block.get("type") == "text":
                    found += links(block.get("text") or "")
    return found


def main() -> int:
    referenced, scores = {}, {}
    for terminal in sys.argv[1:]:
        path = transcript_for(terminal)
        if not path:
            continue
        try:
            found = scan(path)
        except OSError:
            continue
        for url, name, score in found:
            referenced.setdefault(url, {"url": url, "name": None, "terminal": terminal})
            if name and score > scores.get(url, 0):
                referenced[url]["name"], scores[url] = name, score
    print(json.dumps({"referenced": list(referenced.values())}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
