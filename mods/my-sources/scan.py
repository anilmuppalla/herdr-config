"""List links and artifact metadata from the Claude conversations of the given Herdr terminals.

Usage: python3 -I scan.py <terminal address>...
Prints:
  {
    "referenced": [{url, name, terminal, at, snippet}],
    "artifacts": { "<artifact_id>": { "title": ..., "description": ... } }
  }
Links come from user messages or assistant replies (not tool output or injected tags).
GitHub PR links are left to the PRs panel.
"""

from __future__ import annotations  # Herdr may run macOS's Python 3.9

import json
import os
import re
import subprocess
import sys
from datetime import datetime
from pathlib import Path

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
CLAUDE_ARTIFACT = re.compile(r"^https://claude\.ai/(?:code/)?artifact/([\w-]+)")
TRAILING = ".,;:!?*_~"
# Link text that says nothing about the page.
VAGUE = re.compile(
    r"^(here|link|this|that|url|open|open it|open the tab|open the preview|preview|"
    r"click here|source|docs?|page|view|notebook|your copy|my copy|copy|announcement|"
    r"this doc|that doc|the doc|this page|the page|artifact|untitled|\d+|https?://.*)$",
    re.I,
)
STATUS_KV = re.compile(r"^[A-Za-z][A-Za-z _-]{0,20}:\s*(yes|no|true|false|none|null|n/a|pending|draft|open|closed)$", re.I)
HEX_OR_UUID = re.compile(r"^[0-9a-f]{6,}(-[0-9a-f]{4,})*$", re.I)
RAW_HOST_PATH = re.compile(r"^[\w.-]+\.(?:com|run|io|dev|org|net|ai|tech|app)/\S+$", re.I)
PROMPT_SENTENCE = re.compile(r"^(?:I want to|I need to|Can you|Could you|Please |Help me|Find me|What |How |Make )", re.I)
HTML_TITLE = re.compile(r"<title[^>]*>([^<]{2,120})</title>", re.I)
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
    if not name or len(name) < 2:
        return None
    if VAGUE.match(name) or STATUS_KV.match(name) or HEX_OR_UUID.match(name) or RAW_HOST_PATH.match(name):
        return None
    if len(name) > 75 and PROMPT_SENTENCE.match(name):
        return None
    return name


def clean_snippet(line: str) -> str | None:
    """Short human-readable context from the line containing a link, stripped of URLs & markup."""
    # Replace markdown links [text](url) with just text
    s = MARKDOWN_LINK.sub(r"\1", line)
    # Drop raw URLs
    s = LINK.sub("", s)
    # Strip markdown formatting & list bullets
    s = re.sub(r"[`*_#>]+", " ", s)
    s = re.sub(r"^\s*[-•\d.)]+\s*", "", s)
    s = re.sub(r"\s+", " ", s).strip(" -–—:;,.")
    if len(s) < 10:
        return None
    if len(s) > 110:
        s = s[:109].rstrip() + "…"
    return s


def parse_timestamp(ts: str | None) -> int | None:
    if not ts or not isinstance(ts, str):
        return None
    try:
        dt = datetime.fromisoformat(ts.replace("Z", "+00:00"))
        return int(dt.timestamp() * 1000)
    except ValueError:
        return None


def nearest(pattern: re.Pattern, text: str, at: int, end: int) -> str | None:
    """The match closest to the link [at, end) within NEAR characters, not overlapping it."""
    best, gap = None, NEAR + 1
    for m in pattern.finditer(text):
        distance = at - m.end() if m.end() <= at else m.start() - end if m.start() >= end else None
        if distance is not None and distance < gap and clean(m.group(1)):
            best, gap = clean(m.group(1)), distance
    return best


def name_near(line: str, at: int, end: int) -> tuple[str | None, int]:
    """What the line calls the link at [at, end): a quoted title, bold text, or a 'Label:' before it."""
    for pattern, score in ((QUOTED, QUOTE), (BOLD, STRONG)):
        name = nearest(pattern, line, at, end)
        if name:
            return name, score
    label = LABEL.search(line[:at])
    name = label and clean(label.group(1))
    return (name, LABELLED) if name else (None, 0)


def links(text: str) -> list[tuple[str, str | None, int, str | None]]:
    found = []
    for line in INJECTED.sub("", text).splitlines():
        if "://" not in line:
            continue
        markdown = [(m.start(), m.end(), m.group(1)) for m in MARKDOWN_LINK.finditer(line)]
        snip = clean_snippet(line)
        for m in LINK.finditer(line):
            url = canonical(m.group(0))
            if url.count("/") < 3 or GITHUB_PR.match(url):
                continue
            inside = next((span for span in markdown if span[0] <= m.start() < span[1]), None)
            name = inside and clean(inside[2])
            if name:
                found.append((url, name, MARKDOWN, snip))
            else:
                start, end = (inside[0], inside[1]) if inside else (m.start(), m.end())
                nm, sc = name_near(line, start, end)
                found.append((url, nm, sc, snip))
    return found


def html_title(file_path: str | None) -> str | None:
    if not file_path or not os.path.isfile(file_path):
        return None
    try:
        head = Path(file_path).read_text(errors="replace")[:4096]
    except OSError:
        return None
    m = HTML_TITLE.search(head)
    if not m:
        return None
    title = re.sub(r"\s+", " ", m.group(1)).strip()
    return None if not title or title.lower() in ("document", "artifact", "untitled", "index") else title


def transcript_for(terminal: str) -> str | None:
    result = subprocess.run(["hc", "get", terminal, "--json"], capture_output=True, text=True, timeout=10)
    if result.returncode != 0:
        return None
    return json.loads(result.stdout).get("labels", {}).get("claude.transcript")


def scan(path: str) -> tuple[list[tuple[str, str | None, int, int | None, str | None]], dict[str, dict]]:
    found = []
    artifacts: dict[str, dict] = {}
    pending_tool: dict[str, dict] = {}  # tool_use_id -> {title, description}

    with open(path, errors="replace") as f:
        for line in f:
            has_url = "://" in line
            has_art = '"Artifact"' in line
            if not has_url and not has_art and not pending_tool:
                continue
            try:
                entry = json.loads(line)
            except ValueError:
                continue
            etype = entry.get("type")
            if etype not in ("user", "assistant") or entry.get("isMeta"):
                continue
            ts = parse_timestamp(entry.get("timestamp"))
            content = (entry.get("message") or {}).get("content")
            blocks = content if isinstance(content, list) else [content]
            for block in blocks:
                if isinstance(block, str):
                    if "://" in block:
                        for url, name, score, snip in links(block):
                            found.append((url, name, score, ts, snip))
                elif isinstance(block, dict):
                    btype = block.get("type")
                    if btype == "text":
                        text = block.get("text") or ""
                        if "://" in text:
                            for url, name, score, snip in links(text):
                                found.append((url, name, score, ts, snip))
                    elif btype == "tool_use" and block.get("name") == "Artifact":
                        inp = block.get("input") or {}
                        title = inp.get("title") or html_title(inp.get("file_path"))
                        if not title and inp.get("file_path"):
                            stem = Path(inp["file_path"]).stem
                            if stem.lower() not in ("artifact", "index"):
                                title = stem
                        desc = inp.get("description")
                        meta = {"title": title, "description": desc}
                        url_in = inp.get("url") or inp.get("type_url") or ""
                        m = CLAUDE_ARTIFACT.match(url_in)
                        if m and (title or desc):
                            aid = m.group(1)
                            cur = artifacts.setdefault(aid, {})
                            if title and not cur.get("title"):
                                cur["title"] = title
                            if desc and not cur.get("description"):
                                cur["description"] = desc
                        elif block.get("id") and (title or desc):
                            pending_tool[block["id"]] = meta
                    elif btype == "tool_result" and block.get("tool_use_id") in pending_tool:
                        meta = pending_tool.pop(block["tool_use_id"])
                        res_str = json.dumps(block.get("content", ""))
                        m = CLAUDE_ARTIFACT.search(res_str)
                        if m:
                            aid = m.group(1)
                            cur = artifacts.setdefault(aid, {})
                            if meta.get("title") and not cur.get("title"):
                                cur["title"] = meta["title"]
                            if meta.get("description") and not cur.get("description"):
                                cur["description"] = meta["description"]
    return found, artifacts


def resolve_untitled(artifact_ids: list[str], artifacts: dict[str, dict]) -> None:
    """Resolve titles/descriptions for untitled published artifact IDs from all space cache
    files and recent Claude transcripts (only runs for IDs not yet resolved)."""
    missing = {aid for aid in artifact_ids if not artifacts.get(aid, {}).get("title")}
    if not missing:
        return

    # 1. Check all ~/.cache/herdr-claude/spaces/*.json (includes closed spaces)
    spaces_dir = Path.home() / ".cache" / "herdr-claude" / "spaces"
    if spaces_dir.is_dir():
        for p in spaces_dir.glob("*.json"):
            try:
                entries = json.loads(p.read_text(errors="replace"))
            except (OSError, ValueError):
                continue
            if not isinstance(entries, list):
                continue
            for a in entries:
                m = CLAUDE_ARTIFACT.match(str(a.get("url") or ""))
                if not m or m.group(1) not in missing:
                    continue
                aid = m.group(1)
                nm = clean(str(a.get("name") or ""))
                if nm:
                    cur = artifacts.setdefault(aid, {})
                    cur["title"] = nm
                    if a.get("description") and not cur.get("description"):
                        cur["description"] = a["description"]
                    missing.discard(aid)

    if not missing:
        return

    # 2. Check recent Claude project transcripts for Artifact tool_use or markdown link titles
    projects_dir = Path.home() / ".claude" / "projects"
    if not projects_dir.is_dir():
        return
    try:
        candidates = sorted(
            projects_dir.glob("*/*.jsonl"),
            key=lambda p: p.stat().st_mtime,
            reverse=True,
        )[:350]
    except OSError:
        return

    for path in candidates:
        if not missing:
            break
        try:
            text = path.read_text(errors="replace")
        except OSError:
            continue
        hits = [aid for aid in missing if aid in text]
        if not hits:
            continue
        # Fast scan of matching lines for Artifact tool_use / markdown titles / load-memory
        pending: dict[str, dict] = {}
        for line in text.splitlines():
            if not any(aid in line for aid in hits) and '"Artifact"' not in line and not pending:
                continue
            try:
                entry = json.loads(line)
            except ValueError:
                continue
            content = (entry.get("message") or {}).get("content")
            for block in content if isinstance(content, list) else [content]:
                if not isinstance(block, dict):
                    continue
                btype = block.get("type")
                if btype == "tool_use" and block.get("name") == "Artifact":
                    inp = block.get("input") or {}
                    title = inp.get("title") or html_title(inp.get("file_path"))
                    if not title and inp.get("file_path"):
                        stem = Path(inp["file_path"]).stem
                        if stem.lower() not in ("artifact", "index"):
                            title = stem
                    desc = inp.get("description")
                    url_in = inp.get("url") or inp.get("type_url") or ""
                    m = CLAUDE_ARTIFACT.match(url_in)
                    if m and m.group(1) in missing and title:
                        cur = artifacts.setdefault(m.group(1), {})
                        cur["title"] = title
                        if desc:
                            cur["description"] = desc
                        missing.discard(m.group(1))
                    elif block.get("id") and (title or desc):
                        pending[block["id"]] = {"title": title, "description": desc}
                elif btype == "tool_result" and block.get("tool_use_id") in pending:
                    meta = pending.pop(block["tool_use_id"])
                    res_str = json.dumps(block.get("content", ""))
                    m = CLAUDE_ARTIFACT.search(res_str)
                    if m and m.group(1) in missing and meta.get("title"):
                        cur = artifacts.setdefault(m.group(1), {})
                        cur["title"] = meta["title"]
                        if meta.get("description"):
                            cur["description"] = meta["description"]
                        missing.discard(m.group(1))
                elif btype == "text":
                    t = block.get("text") or ""
                    for aid in list(missing):
                        if aid not in t:
                            continue
                        if "Claude Memory lives in the artifact" in t and aid in t:
                            artifacts.setdefault(aid, {})["title"] = "Claude Memory"
                            artifacts[aid].setdefault("description", "Shared long-term memory across Claude & Codex")
                            missing.discard(aid)
                            continue
                        for mk in MARKDOWN_LINK.finditer(t):
                            if aid in mk.group(2):
                                nm = clean(mk.group(1))
                                if nm:
                                    artifacts.setdefault(aid, {})["title"] = nm
                                    missing.discard(aid)
                                    break
                        if aid in missing:
                            # Check variable name hint like trainedInterviewersUrl = 'https://claude.ai/artifact/...'
                            vm = re.search(r"([a-zA-Z][a-zA-Z0-9]+)Url\s*=\s*['\"]https://claude\.ai/artifact/" + re.escape(aid), t)
                            if vm:
                                words_spaced = re.sub(r"([a-z])([A-Z])", r"\1 \2", vm.group(1))
                                artifacts.setdefault(aid, {})["title"] = words_spaced[0].upper() + words_spaced[1:]
                                missing.discard(aid)


def main() -> int:
    terminals: list[str] = []
    resolve_ids: list[str] = []
    mode = "terminals"
    for arg in sys.argv[1:]:
        if arg == "--resolve":
            mode = "resolve"
            continue
        (resolve_ids if mode == "resolve" else terminals).append(arg)

    referenced, scores, artifacts = {}, {}, {}
    for terminal in terminals:
        path = transcript_for(terminal)
        if not path:
            continue
        try:
            found, art = scan(path)
        except OSError:
            continue
        for aid, meta in art.items():
            cur = artifacts.setdefault(aid, {})
            if meta.get("title") and not cur.get("title"):
                cur["title"] = meta["title"]
            if meta.get("description") and not cur.get("description"):
                cur["description"] = meta["description"]
        for url, name, score, ts, snip in found:
            rec = referenced.setdefault(
                url,
                {"url": url, "name": None, "terminal": terminal, "at": ts, "snippet": snip},
            )
            if ts and (not rec["at"] or ts > rec["at"]):
                rec["at"] = ts
            if snip and not rec["snippet"]:
                rec["snippet"] = snip
            if name and score > scores.get(url, 0):
                rec["name"], scores[url] = name, score

    if resolve_ids:
        resolve_untitled(resolve_ids, artifacts)

    print(json.dumps({"referenced": list(referenced.values()), "artifacts": artifacts}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
