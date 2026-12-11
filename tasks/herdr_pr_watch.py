"""PR CI & review watcher for Herdr's task daemon.

Discovers open GitHub PRs associated with live local Herdr agent sessions (by worktree
branch -> open PR), inspects CI checks, mergeability, and unresolved review threads
(Bugbot, Talos, human reviewers), and sends concise, actionable fix instructions to the
owning agent session via `hc send` with SHA/failure deduplication until CI is green.
"""

from __future__ import annotations

from datetime import datetime, timezone
import fcntl
import hashlib
import json
import os
import re
import subprocess
import time
from pathlib import Path
from typing import Any, Callable

from herdr_git import find_bin, git

PR_WATCH_SEC = 45
MIN_NOTIFY_COOLDOWN_SEC = 120
MAX_ROUNDS_PER_SHA = 2
MAX_TOTAL_ROUNDS = 12
# Same commit, same issues, and the notified agent's turn is over: ask once more after this long.
FOLLOWUP_AFTER_SEC = 900
# Watched PRs with no live agent in their worktree are re-read this often.
UNOWNED_REFRESH_SEC = 300
STACK_ROOT_BRANCHES = {"main", "master", "develop"}
MAX_STACK_DEPTH = 6
PENDING_WAIT_FOR_REVIEWS_SEC = 300
MAX_FAILED_LOG_JOBS = 3
MAX_JOB_LOG_CHARS = 2200
MAX_MESSAGE_CHARS = 10_000

DEFAULT_SKIP_BRANCHES = {"main", "master", "develop", "HEAD", "(detached)"}
SHELLS = {"zsh", "bash", "sh", "fish", "dash", "ksh", "tcsh", "csh", "pwsh"}
FAILING_CONCLUSIONS = {"FAILURE", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"}
PASSING_CONCLUSIONS = {"SUCCESS", "NEUTRAL", "SKIPPED"}
CANCELLED_CONCLUSIONS = {"CANCELLED", "STALE"}
FAILING_STATES = {"FAILURE", "ERROR"}
PENDING_STATES = {"PENDING", "EXPECTED"}
PASSING_STATES = {"SUCCESS"}
IGNORED_REVIEW_AUTHORS = {"vercel", "linear-code", "codecov", "dependabot", "renovate", "github-actions"}
OWNER_COMMAND_RE = re.compile(r"^\s*(?:[@/](?:herdr|agent)|/fix)\b", re.IGNORECASE)
NON_ACTIONABLE_COMMENT_RE = re.compile(
    r"^(?:lgtm|looks\s+good(?:\s+to\s+me)?|ship\s+it|sgtm|nice(?:\s+work)?|great(?:\s+job)?|"
    r"awesome|thanks?(?:\s+you)?|ty|np|approved|\+1|[👍🚀🎉❤️🙌✅🔥💯]+)[!.\s👍🚀🎉❤️🙌✅🔥💯]*$",
    re.IGNORECASE,
)
PREVIEW_CHECK_RE = re.compile(r"\b(vercel|netlify|chromatic|storybook|preview)\b", re.IGNORECASE)
GITHUB_REMOTE_RE = re.compile(
    r"(?:git@github\.com:|https?://(?:[^@]+@)?github\.com/|ssh://git@github\.com/)([\w.-]+)/([\w.-]+?)(?:\.git)?/?$"
)
GITHUB_PR_REF_RE = re.compile(
    r"(?:https?://github\.com/([\w.-]+)/([\w.-]+)/pull/(\d+)|^([\w.-]+/[\w.-]+)#(\d+)$)"
)
ACTIONS_URL_RE = re.compile(r"/actions/runs/(\d+)/job/(\d+)")
ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]")
TIMESTAMP_PREFIX_RE = re.compile(r"^(?:[^\t]+\t){0,2}\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\s*")

PR_WATCH_SCHEMA = """
create table if not exists pr_watches (
  pr_key text primary key,
  repo text not null,
  number integer not null,
  url text not null,
  title text not null,
  branch text not null,
  base_branch text,
  worktree text,
  terminal text,
  head_sha text,
  state text not null,
  is_draft integer default 0,
  mergeable text,
  merge_state text,
  checks_summary text,
  review_summary text,
  last_issue_fingerprint text,
  last_notified_sha text,
  last_notified_fingerprint text,
  last_notified_at integer,
  last_notified_terminal text,
  notify_rounds integer default 0,
  total_rounds integer default 0,
  green_notified_sha text,
  last_error text,
  summary text,
  paused integer default 0,
  watch_reviews integer default 1,
  watch_comments integer default 1,
  handled_comment_ids text,
  created_at integer not null,
  updated_at integer not null,
  last_checked_at integer
);
create index if not exists pr_watches_terminal on pr_watches(terminal);
create index if not exists pr_watches_state on pr_watches(state);
"""

PR_WATCH_MIGRATIONS = (
    ("watch_comments", "integer default 1"),
    ("handled_comment_ids", "text"),
    ("last_notified_terminal", "text"),
)

PR_DETAILS_QUERY = """
query($owner:String!, $repo:String!, $num:Int!) {
  repository(owner:$owner, name:$repo) {
    pullRequest(number:$num) {
      number
      title
      url
      state
      isDraft
      headRefName
      headRefOid
      baseRefName
      mergeable
      mergeStateStatus
      reviewDecision
      author { login }
      commits(last: 1) {
        nodes {
          commit {
            oid
            committedDate
            statusCheckRollup {
              state
              contexts(first: 100) {
                nodes {
                  ... on CheckRun {
                    __typename
                    databaseId
                    name
                    status
                    conclusion
                    detailsUrl
                    title
                    summary
                    checkSuite {
                      workflowRun {
                        databaseId
                        workflow { name }
                      }
                    }
                  }
                  ... on StatusContext {
                    __typename
                    context
                    state
                    description
                    targetUrl
                  }
                }
              }
            }
          }
        }
      }
      comments(last: 50) {
        nodes {
          id
          body
          createdAt
          updatedAt
          isMinimized
          url
          author { __typename login }
        }
      }
      reviews(last: 30) {
        nodes {
          id
          state
          body
          submittedAt
          url
          author { __typename login }
          commit { oid }
        }
      }
      reviewThreads(first: 50) {
        nodes {
          id
          isResolved
          isOutdated
          path
          line
          originalLine
          comments(first: 10) {
            nodes {
              id
              body
              createdAt
              author { __typename login }
            }
          }
        }
      }
    }
  }
}
"""


def _now_ms() -> int:
    return int(time.time() * 1000)


def _log(msg: str) -> None:
    print(f"{time.strftime('%Y-%m-%d %H:%M:%S')} [herdr-pr-watch] {msg}", flush=True)


def init_pr_watch_schema(db: Any) -> None:
    db.executescript(PR_WATCH_SCHEMA)
    existing = {row["name"] for row in db.execute("pragma table_info(pr_watches)").fetchall()}
    for col, spec in PR_WATCH_MIGRATIONS:
        if col not in existing:
            db.execute(f"alter table pr_watches add column {col} {spec}")
    db.commit()


def parse_github_repo(remote_url: str | None) -> str | None:
    """Extract `owner/repo` from a GitHub git remote URL."""
    if not remote_url:
        return None
    m = GITHUB_REMOTE_RE.search(remote_url.strip())
    if not m:
        return None
    return f"{m.group(1)}/{m.group(2)}"


def parse_pr_ref(ref: str) -> tuple[str, int] | None:
    """Parse a GitHub PR URL or `owner/repo#number` into `(repo, number)`."""
    s = (ref or "").strip()
    m = GITHUB_PR_REF_RE.search(s)
    if not m:
        return None
    if m.group(1) and m.group(2) and m.group(3):
        return f"{m.group(1)}/{m.group(2)}", int(m.group(3))
    if m.group(4) and m.group(5):
        return m.group(4), int(m.group(5))
    return None


def _terminal_agent_and_state(t: dict[str, Any]) -> tuple[str | None, str | None]:
    st = t.get("status")
    if isinstance(st, dict):
        return st.get("app"), st.get("state")
    return t.get("agent"), st


def _is_local_agent(t: dict[str, Any]) -> bool:
    addr = t.get("address") or ""
    if not addr or "/" in addr:
        return False
    if t.get("state", "live") != "live" or t.get("parent"):
        return False
    app, _ = _terminal_agent_and_state(t)
    return bool(app and str(app).lower() not in SHELLS)


def _terminal_folder(t: dict[str, Any], task: dict[str, Any] | None = None) -> str | None:
    fg = (t.get("foreground") or {}).get("cwd")
    if fg and os.path.isdir(fg):
        return fg
    if task and task.get("folder") and os.path.isdir(task["folder"]):
        return task["folder"]
    cwd = t.get("cwd")
    if cwd and os.path.isdir(cwd):
        return cwd
    return None


def inspect_git_worktree(folder: str) -> dict[str, Any] | None:
    """Inspect a local folder and return GitHub worktree metadata if on a feature branch."""
    if not folder or not os.path.isdir(folder):
        return None
    top_r = git(folder, "rev-parse", "--path-format=absolute", "--show-toplevel", check=False, timeout=15)
    if top_r.returncode != 0:
        return None
    top = top_r.stdout.strip()
    if not top:
        return None
    br_r = git(top, "symbolic-ref", "-q", "--short", "HEAD", check=False, timeout=15)
    if br_r.returncode != 0:
        return None
    branch = br_r.stdout.strip()
    if not branch or branch in DEFAULT_SKIP_BRANCHES:
        return None
    remote_r = git(top, "remote", "get-url", "origin", check=False, timeout=15)
    repo = parse_github_repo(remote_r.stdout.strip()) if remote_r.returncode == 0 else None
    if not repo:
        return None
    head_r = git(top, "rev-parse", "HEAD", check=False, timeout=15)
    head_sha = head_r.stdout.strip() if head_r.returncode == 0 else ""
    upstream_r = git(top, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}", check=False, timeout=15)
    upstream = upstream_r.stdout.strip() if upstream_r.returncode == 0 else ""
    return {
        "worktree": os.path.realpath(top),
        "branch": branch,
        "repo": repo,
        "head_sha": head_sha,
        "upstream": upstream,
    }


def _worktree_matches_pr(worktree: str, branch: str, local_head: str, pr_head: str, upstream: str = "") -> bool:
    """Verify an open PR on `branch` belongs to this local worktree (not a stale unrelated branch)."""
    if not pr_head:
        return True
    if local_head and local_head == pr_head:
        return True
    if os.path.isdir(worktree):
        # Check if PR head is an ancestor of local HEAD or vice-versa.
        for a, b in ((pr_head, "HEAD"), ("HEAD", pr_head)):
            r = git(worktree, "merge-base", "--is-ancestor", a, b, check=False, timeout=10)
            if r.returncode == 0:
                return True
        # Check if origin/<branch> matches PR head or shares common history.
        ref = git(worktree, "rev-parse", "--verify", "--quiet", f"refs/remotes/origin/{branch}", check=False, timeout=10)
        if ref.returncode == 0 and ref.stdout.strip() == pr_head:
            return True
        mb = git(worktree, "merge-base", "HEAD", pr_head, check=False, timeout=10)
        if mb.returncode == 0 and mb.stdout.strip():
            return True
    if upstream and upstream.endswith("/" + branch):
        return True
    return False


def _local_ahead_of_pr(worktree: str, branch: str, local_head: str, pr_head: str) -> bool:
    """True when local HEAD has unpushed commits or a local rebase ahead of `pr_head`."""
    if not local_head or not pr_head or local_head == pr_head or not os.path.isdir(worktree):
        return False
    r = git(worktree, "merge-base", "--is-ancestor", pr_head, local_head, check=False, timeout=10)
    if r.returncode == 0:
        return True
    # Also detect a local rebase that hasn't been force-pushed yet (origin/<branch> is still at pr_head).
    ref = git(worktree, "rev-parse", "--verify", "--quiet", f"refs/remotes/origin/{branch}", check=False, timeout=10)
    if ref.returncode == 0 and ref.stdout.strip() == pr_head:
        ahead = git(worktree, "rev-list", "--count", f"{pr_head}..HEAD", check=False, timeout=10)
        if ahead.returncode == 0 and ahead.stdout.strip().isdigit() and int(ahead.stdout.strip()) > 0:
            return True
    return False


# ---- gh CLI helpers --------------------------------------------------------------------


def run_gh(args: list[str], *, timeout: int = 30) -> subprocess.CompletedProcess[str]:
    exe = find_bin("gh")
    if not exe:
        raise RuntimeError("gh CLI not found on PATH or in /opt/homebrew/bin")
    return subprocess.run([exe, *args], capture_output=True, text=True, timeout=timeout)


def gh_find_open_pr(repo: str, branch: str, *, gh_fn: Callable[..., subprocess.CompletedProcess[str]] = run_gh) -> dict[str, Any] | None:
    """Find an open PR in `repo` whose head branch is `branch`."""
    r = gh_fn(
        [
            "pr",
            "list",
            "--repo",
            repo,
            "--head",
            branch,
            "--state",
            "open",
            "--limit",
            "5",
            "--json",
            "number,url,title,state,isDraft,headRefName,headRefOid,baseRefName,updatedAt",
        ],
        timeout=25,
    )
    if r.returncode != 0:
        raise RuntimeError((r.stderr or r.stdout).strip() or f"gh pr list failed for {repo}:{branch}")
    try:
        items = json.loads(r.stdout or "[]")
    except ValueError as e:
        raise RuntimeError(f"invalid JSON from gh pr list: {e}") from e
    for item in items:
        if item.get("headRefName") == branch and (item.get("state") or "").upper() == "OPEN":
            return item
    return None


def gh_fetch_pr_details(
    repo: str,
    number: int,
    *,
    gh_fn: Callable[..., subprocess.CompletedProcess[str]] = run_gh,
) -> dict[str, Any]:
    """Fetch PR state, mergeability, status checks, reviews, and review threads in one GraphQL call."""
    owner, _, name = repo.partition("/")
    if not owner or not name:
        raise RuntimeError(f"invalid GitHub repo: {repo!r}")
    r = gh_fn(
        [
            "api",
            "graphql",
            "-f",
            f"query={PR_DETAILS_QUERY}",
            "-f",
            f"owner={owner}",
            "-f",
            f"repo={name}",
            "-F",
            f"num={int(number)}",
        ],
        timeout=30,
    )
    if r.returncode != 0:
        raise RuntimeError((r.stderr or r.stdout).strip() or f"gh api graphql failed for {repo}#{number}")
    try:
        data = json.loads(r.stdout)
    except ValueError as e:
        raise RuntimeError(f"invalid JSON from gh graphql: {e}") from e
    pr = (((data.get("data") or {}).get("repository") or {}).get("pullRequest"))
    if not pr:
        raise RuntimeError(f"PR {repo}#{number} not found")
    return pr


def extract_failed_log_snippet(raw: str, max_chars: int = MAX_JOB_LOG_CHARS) -> str:
    """Clean a GitHub Actions failed-job log and keep the most informative error lines."""
    if not raw:
        return ""
    cleaned: list[str] = []
    for line in raw.splitlines():
        line = ANSI_RE.sub("", line).rstrip()
        line = TIMESTAMP_PREFIX_RE.sub("", line)
        if not line.strip():
            continue
        cleaned.append(line)
    if not cleaned:
        return ""
    # Prefer lines matching error markers plus trailing context from the failing step.
    err_re = re.compile(r"(##\[error\]|\berror\b|\bfailed\b|\bfailure\b|AssertionError|Traceback|SyntaxError|TypeError|FAIL\s)", re.IGNORECASE)
    interesting = [i for i, ln in enumerate(cleaned) if err_re.search(ln)]
    if interesting:
        picked_idx: set[int] = set()
        for idx in interesting[-8:]:
            for j in range(max(0, idx - 2), min(len(cleaned), idx + 5)):
                picked_idx.add(j)
        # Always include the final 15 lines of the log as well.
        for j in range(max(0, len(cleaned) - 15), len(cleaned)):
            picked_idx.add(j)
        lines = [cleaned[i] for i in sorted(picked_idx)]
    else:
        lines = cleaned[-35:]
    text = "\n".join(lines[-45:])
    if len(text) > max_chars:
        text = "…\n" + text[-(max_chars - 2) :]
    return text.strip()


def gh_fetch_failed_job_log(
    repo: str,
    check: dict[str, Any],
    *,
    gh_fn: Callable[..., subprocess.CompletedProcess[str]] = run_gh,
) -> str:
    """Fetch a concise error snippet for a failing GitHub Actions CheckRun."""
    run_id = check.get("run_id")
    job_id = check.get("job_id")
    url = check.get("url") or ""
    if (not run_id or not job_id) and url:
        m = ACTIONS_URL_RE.search(url)
        if m:
            run_id = run_id or m.group(1)
            job_id = job_id or m.group(2)
    if run_id and job_id:
        try:
            r = gh_fn(
                ["run", "view", str(run_id), "--repo", repo, "--job", str(job_id), "--log-failed"],
                timeout=20,
            )
            if r.returncode == 0 and r.stdout.strip():
                return extract_failed_log_snippet(r.stdout)
        except (OSError, subprocess.SubprocessError):
            pass
    # Fallback to CheckRun title / summary / description already in GraphQL payload.
    parts = [p.strip() for p in (check.get("title"), check.get("summary"), check.get("description")) if p and p.strip()]
    if parts:
        return "\n".join(parts)[:1200]
    return ""


def find_pr_stack(
    repo: str,
    base_branch: str,
    find_pr_fn: Callable[[str, str], dict[str, Any] | None],
) -> list[dict[str, Any]]:
    """The open PRs under a stacked PR, nearest first: each one's head branch is the previous one's base."""
    stack: list[dict[str, Any]] = []
    base = base_branch
    seen: set[str] = set()
    while base and base not in STACK_ROOT_BRANCHES and base not in seen and len(stack) < MAX_STACK_DEPTH:
        seen.add(base)
        try:
            pr = find_pr_fn(repo, base)
        except Exception:
            break
        if not pr or pr.get("headRefName") != base:
            break
        stack.append(pr)
        base = pr.get("baseRefName") or ""
    return stack


def find_branch_worktree(any_worktree: str | None, branch: str) -> str | None:
    """The local worktree that has `branch` checked out, found from any worktree of the same repo."""
    if not any_worktree or not os.path.isdir(any_worktree):
        return None
    r = git(any_worktree, "worktree", "list", "--porcelain", check=False, timeout=10)
    if r.returncode != 0:
        return None
    path = None
    for line in r.stdout.splitlines():
        if line.startswith("worktree "):
            path = line[len("worktree "):]
        elif line == f"branch refs/heads/{branch}" and path:
            return path
    return None


def notify_anil(title: str, body: str) -> None:
    """A macOS notification, for PRs the watcher can't get fixed on its own."""
    try:
        subprocess.run(
            ["osascript", "-e", "on run argv", "-e", "display notification (item 2 of argv) with title (item 1 of argv)", "-e", "end run", title, body],
            capture_output=True,
            timeout=10,
        )
    except (OSError, subprocess.SubprocessError) as e:
        _log(f"notification failed: {e}")


# ---- evaluation & formatting -----------------------------------------------------------


def clean_review_body(body: str, max_chars: int = 550) -> str:
    """Strip HTML badges, comments, button bars, and bot footers from a review comment."""
    text = body or ""
    text = re.sub(r"<!--[\s\S]*?-->", "", text)
    text = re.sub(r"<div\b[^>]*>[\s\S]*?</div>", "", text, flags=re.IGNORECASE)
    text = re.sub(r"<picture\b[^>]*>[\s\S]*?</picture>", "", text, flags=re.IGNORECASE)
    text = re.sub(r"<details\b[^>]*>[\s\S]*?</details>", "", text, flags=re.IGNORECASE)
    text = re.sub(r"<sup\b[^>]*>[\s\S]*?</sup>", "", text, flags=re.IGNORECASE)
    text = re.sub(r"<sub\b[^>]*>[\s\S]*?</sub>", "", text, flags=re.IGNORECASE)
    text = re.sub(r"<img\b[^>]*>", "", text, flags=re.IGNORECASE)
    text = re.sub(r"<[^>]+>", "", text)
    lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
    compact = " — ".join(lines) if len(lines) <= 3 else "\n".join(lines)
    compact = re.sub(r"[ \t]{2,}", " ", compact).strip()
    if len(compact) > max_chars:
        compact = compact[: max_chars - 1].rstrip() + "…"
    return compact


def _is_bot_author(author_obj: dict[str, Any] | None) -> bool:
    if not isinstance(author_obj, dict):
        return False
    if (author_obj.get("__typename") or "").lower() == "bot":
        return True
    login = (author_obj.get("login") or "").lower()
    return login in IGNORED_REVIEW_AUTHORS or login.endswith("[bot]")


def _is_owner_command(body: str) -> bool:
    return bool(OWNER_COMMAND_RE.match(body or ""))


def _is_non_actionable_ack(cleaned: str) -> bool:
    return bool(NON_ACTIONABLE_COMMENT_RE.match((cleaned or "").strip()))


def parse_pr_evaluation(
    pr: dict[str, Any],
    *,
    watch_reviews: bool = True,
    watch_comments: bool = True,
    handled_comments: dict[str, str] | None = None,
) -> dict[str, Any]:
    """Classify checks, merge conflicts, unresolved review threads, and PR comments from a GraphQL PR payload."""
    pr_state = (pr.get("state") or "OPEN").upper()
    is_draft = bool(pr.get("isDraft"))
    head_sha = pr.get("headRefOid") or ""
    pr_author = ((pr.get("author") or {}).get("login") or "").lower()
    mergeable = (pr.get("mergeable") or "UNKNOWN").upper()
    merge_state = (pr.get("mergeStateStatus") or "UNKNOWN").upper()
    has_conflict = mergeable == "CONFLICTING" or merge_state == "DIRTY"
    mergeable_unknown = mergeable == "UNKNOWN"
    handled = handled_comments or {}

    # Extract latest commit's statusCheckRollup contexts.
    commit_nodes = ((pr.get("commits") or {}).get("nodes") or [])
    commit_obj = (commit_nodes[-1].get("commit") if commit_nodes else None) or {}
    if not head_sha:
        head_sha = commit_obj.get("oid") or ""
    rollup = commit_obj.get("statusCheckRollup") or {}
    raw_contexts = ((rollup.get("contexts") or {}).get("nodes") or [])

    # Deduplicate re-run checks by name, preferring latest databaseId / non-stale entry.
    deduped: dict[str, dict[str, Any]] = {}
    for idx, node in enumerate(raw_contexts):
        if not isinstance(node, dict):
            continue
        typename = node.get("__typename")
        if typename == "CheckRun":
            wf = (((node.get("checkSuite") or {}).get("workflowRun") or {}).get("workflow") or {}).get("name") or ""
            name = node.get("name") or "check"
            key = f"cr:{wf}:{name}"
            db_id = int(node.get("databaseId") or idx)
            prev = deduped.get(key)
            if prev is not None and db_id < prev["_order"]:
                continue
            status = (node.get("status") or "").upper()
            conclusion = (node.get("conclusion") or "").upper()
            if status != "COMPLETED":
                bucket = "pending"
            elif conclusion in FAILING_CONCLUSIONS:
                bucket = "failed"
            elif conclusion in PASSING_CONCLUSIONS:
                bucket = "passed"
            elif conclusion in CANCELLED_CONCLUSIONS:
                bucket = "cancelled"
            else:
                bucket = "pending"
            run_id = (((node.get("checkSuite") or {}).get("workflowRun") or {}).get("databaseId"))
            deduped[key] = {
                "_order": db_id,
                "kind": "CheckRun",
                "name": f"{wf} / {name}" if wf and wf != name else name,
                "short_name": name,
                "bucket": bucket,
                "status": status,
                "conclusion": conclusion or status,
                "url": node.get("detailsUrl") or "",
                "title": node.get("title") or "",
                "summary": node.get("summary") or "",
                "description": "",
                "run_id": run_id,
                "job_id": node.get("databaseId"),
                "is_preview": bool(PREVIEW_CHECK_RE.search(name)),
            }
        elif typename == "StatusContext":
            ctx_name = node.get("context") or "status"
            key = f"sc:{ctx_name}"
            st = (node.get("state") or "").upper()
            if st in PENDING_STATES:
                bucket = "pending"
            elif st in FAILING_STATES:
                bucket = "failed"
            elif st in PASSING_STATES:
                bucket = "passed"
            else:
                bucket = "pending"
            deduped[key] = {
                "_order": idx,
                "kind": "StatusContext",
                "name": ctx_name,
                "short_name": ctx_name,
                "bucket": bucket,
                "status": st,
                "conclusion": st,
                "url": node.get("targetUrl") or "",
                "title": "",
                "summary": "",
                "description": node.get("description") or "",
                "run_id": None,
                "job_id": None,
                "is_preview": bool(PREVIEW_CHECK_RE.search(ctx_name)),
            }

    checks = list(deduped.values())
    failed_checks = sorted((c for c in checks if c["bucket"] == "failed"), key=lambda c: c["name"])
    pending_checks = sorted((c for c in checks if c["bucket"] == "pending"), key=lambda c: c["name"])
    passed_checks = sorted((c for c in checks if c["bucket"] == "passed"), key=lambda c: c["name"])
    cancelled_checks = sorted((c for c in checks if c["bucket"] == "cancelled"), key=lambda c: c["name"])
    non_preview_pending = [c for c in pending_checks if not c["is_preview"]]

    # Unresolved, non-outdated review threads where the PR author hasn't already had the last word.
    all_unresolved = 0
    actionable_threads: list[dict[str, Any]] = []
    for thread in ((pr.get("reviewThreads") or {}).get("nodes") or []):
        if not isinstance(thread, dict):
            continue
        if thread.get("isResolved") or thread.get("isOutdated"):
            continue
        comments = ((thread.get("comments") or {}).get("nodes") or [])
        if not comments:
            continue
        all_unresolved += 1
        first = comments[0]
        last = comments[-1]
        first_author = ((first.get("author") or {}).get("login") or "reviewer")
        last_author = ((last.get("author") or {}).get("login") or "reviewer")
        if first_author.lower() in IGNORED_REVIEW_AUTHORS:
            continue
        # If the PR author already replied last, wait for the reviewer instead of nagging.
        if pr_author and last_author.lower() == pr_author:
            continue
        cleaned_first = clean_review_body(first.get("body") or "")
        cleaned_last = clean_review_body(last.get("body") or "")
        if len(comments) > 1 and cleaned_last:
            body_text = f"{cleaned_last} (follow-up on thread started by @{first_author}: {cleaned_first[:140]})" if cleaned_first else cleaned_last
        else:
            body_text = cleaned_first or cleaned_last
        if not body_text:
            continue
        actionable_threads.append(
            {
                "id": thread.get("id") or "",
                "path": thread.get("path") or "",
                "line": thread.get("line") or thread.get("originalLine"),
                "author": last_author if len(comments) > 1 else first_author,
                "body": body_text,
                "last_comment_id": last.get("id") or "",
                "created_at": last.get("createdAt") or first.get("createdAt") or "",
                "is_bot": _is_bot_author(last.get("author") if len(comments) > 1 else first.get("author")),
            }
        )

    # Latest formal review per author -> catch CHANGES_REQUESTED, plus top-level human COMMENTED reviews.
    latest_review_by_author: dict[str, dict[str, Any]] = {}
    actionable_comments: list[dict[str, Any]] = []
    for rev in ((pr.get("reviews") or {}).get("nodes") or []):
        if not isinstance(rev, dict):
            continue
        st = (rev.get("state") or "").upper()
        author_obj = rev.get("author") or {}
        author = author_obj.get("login") or ""
        if not author or author.lower() in IGNORED_REVIEW_AUTHORS:
            continue
        if st in ("APPROVED", "CHANGES_REQUESTED", "DISMISSED") and author.lower() != pr_author:
            latest_review_by_author[author.lower()] = rev
        elif st == "COMMENTED" and not _is_bot_author(author_obj):
            raw_body = rev.get("body") or ""
            is_cmd = author.lower() == pr_author and _is_owner_command(raw_body)
            if author.lower() == pr_author and not is_cmd:
                continue
            cleaned = clean_review_body(raw_body)
            if not cleaned or (not is_cmd and _is_non_actionable_ack(cleaned)):
                continue
            rev_id = rev.get("id") or ""
            stamp = rev.get("submittedAt") or ""
            if rev_id and handled.get(rev_id) == stamp:
                continue
            actionable_comments.append(
                {
                    "id": rev_id,
                    "kind": "review_comment",
                    "author": author,
                    "is_owner_command": is_cmd,
                    "body": cleaned,
                    "updated_at": stamp,
                    "url": rev.get("url") or "",
                }
            )

    # Top-level PR conversation comments (human feedback, questions, and owner `/herdr` commands).
    raw_comments = [c for c in ((pr.get("comments") or {}).get("nodes") or []) if isinstance(c, dict)]
    # Latest non-command reply timestamp by the PR author: older conversation comments are treated as answered.
    latest_owner_reply_ts = ""
    for c in raw_comments:
        if c.get("isMinimized"):
            continue
        a_login = ((c.get("author") or {}).get("login") or "").lower()
        if pr_author and a_login == pr_author and not _is_owner_command(c.get("body") or ""):
            ts = c.get("createdAt") or ""
            if ts > latest_owner_reply_ts:
                latest_owner_reply_ts = ts

    for c in raw_comments:
        if c.get("isMinimized"):
            continue
        author_obj = c.get("author") or {}
        author = author_obj.get("login") or ""
        if not author or _is_bot_author(author_obj):
            continue
        raw_body = c.get("body") or ""
        is_cmd = bool(pr_author and author.lower() == pr_author and _is_owner_command(raw_body))
        if pr_author and author.lower() == pr_author and not is_cmd:
            continue
        cleaned = clean_review_body(raw_body, max_chars=700)
        if not cleaned or (not is_cmd and _is_non_actionable_ack(cleaned)):
            continue
        cid = c.get("id") or ""
        stamp = c.get("updatedAt") or c.get("createdAt") or ""
        if cid and handled.get(cid) == stamp:
            continue
        # If the PR author already replied in conversation after a human comment, don't re-trigger it.
        if not is_cmd and latest_owner_reply_ts and stamp and stamp < latest_owner_reply_ts:
            continue
        actionable_comments.append(
            {
                "id": cid,
                "kind": "owner_command" if is_cmd else "pr_comment",
                "author": author,
                "is_owner_command": is_cmd,
                "body": cleaned,
                "updated_at": stamp,
                "url": c.get("url") or "",
            }
        )

    changes_requested: list[dict[str, Any]] = []
    for rev in latest_review_by_author.values():
        if (rev.get("state") or "").upper() == "CHANGES_REQUESTED":
            changes_requested.append(
                {
                    "id": rev.get("id") or "",
                    "author": ((rev.get("author") or {}).get("login") or "reviewer"),
                    "body": clean_review_body(rev.get("body") or ""),
                    "submitted_at": rev.get("submittedAt") or "",
                }
            )

    active_threads = actionable_threads if watch_reviews else []
    active_cr = changes_requested if watch_reviews else []
    active_comments = actionable_comments if watch_comments else []

    # Guard against declaring green in the first 90s after a push before GitHub registers CheckRuns.
    checks_starting = False
    if not checks:
        committed_raw = commit_obj.get("committedDate") or ""
        if committed_raw:
            try:
                committed_dt = datetime.fromisoformat(committed_raw.replace("Z", "+00:00"))
                age_sec = (datetime.now(timezone.utc) - committed_dt).total_seconds()
                if age_sec < 90:
                    checks_starting = True
            except ValueError:
                pass

    has_actionable = bool(has_conflict or failed_checks or active_threads or active_cr or active_comments)
    is_green = (
        pr_state == "OPEN"
        and not has_conflict
        and not mergeable_unknown
        and not checks_starting
        and not failed_checks
        and not pending_checks
        and not cancelled_checks
        and not active_threads
        and not active_cr
        and not active_comments
    )

    # Deterministic fingerprint of exact SHA + failing checks + conflict + unresolved review items + PR comments.
    fp_payload = {
        "sha": head_sha,
        "conflict": has_conflict,
        "failed": sorted(f"{c['name']}:{c['conclusion']}" for c in failed_checks),
        "threads": sorted(f"{t['id']}:{t['last_comment_id']}" for t in active_threads),
        "changes_requested": sorted(r["id"] for r in active_cr),
        "comments": sorted(f"{c['id']}:{c['updated_at']}" for c in active_comments),
    }
    issue_fingerprint = (
        hashlib.sha256(json.dumps(fp_payload, sort_keys=True).encode("utf-8")).hexdigest()[:16]
        if has_actionable
        else ""
    )

    checks_summary = {
        "total": len(checks),
        "passed": len(passed_checks),
        "failed": len(failed_checks),
        "pending": len(pending_checks),
        "cancelled": len(cancelled_checks),
        "failed_names": [c["short_name"] for c in failed_checks[:10]],
        "pending_names": [c["short_name"] for c in pending_checks[:10]],
    }
    review_summary = {
        "unresolved_threads": all_unresolved,
        "actionable_threads": len(actionable_threads),
        "changes_requested": len(changes_requested),
        "actionable_comments": len(actionable_comments),
        "authors": sorted(
            {t["author"] for t in actionable_threads}
            | {r["author"] for r in changes_requested}
            | {c["author"] for c in actionable_comments}
        ),
    }

    return {
        "pr_state": pr_state,
        "is_draft": is_draft,
        "title": pr.get("title") or "",
        "url": pr.get("url") or "",
        "branch": pr.get("headRefName") or "",
        "base_branch": pr.get("baseRefName") or "main",
        "head_sha": head_sha,
        "mergeable": mergeable,
        "merge_state": merge_state,
        "has_conflict": has_conflict,
        "mergeable_unknown": mergeable_unknown,
        "checks_starting": checks_starting,
        "failed_checks": failed_checks,
        "pending_checks": pending_checks,
        "non_preview_pending": non_preview_pending,
        "passed_checks": passed_checks,
        "cancelled_checks": cancelled_checks,
        "actionable_threads": active_threads,
        "changes_requested": active_cr,
        "actionable_comments": active_comments,
        "has_actionable": has_actionable,
        "is_green": is_green,
        "issue_fingerprint": issue_fingerprint,
        "checks_summary": checks_summary,
        "review_summary": review_summary,
    }


def summarize_issues(ev: dict[str, Any]) -> str:
    """Concise 1-line status string for CLI and sidebar UI."""
    parts: list[str] = []
    if ev["has_conflict"]:
        parts.append("Merge conflict")
    n_fail = len(ev["failed_checks"])
    if n_fail:
        names = ", ".join(c["short_name"] for c in ev["failed_checks"][:2])
        extra = f" +{n_fail - 2}" if n_fail > 2 else ""
        parts.append(f"{n_fail} CI failing ({names}{extra})")
    n_threads = len(ev["actionable_threads"])
    if n_threads:
        parts.append(f"{n_threads} review {'finding' if n_threads == 1 else 'findings'}")
    n_cr = len(ev["changes_requested"])
    if n_cr:
        parts.append(f"{n_cr} changes requested")
    n_comments = len(ev.get("actionable_comments") or [])
    if n_comments:
        parts.append(f"{n_comments} PR {'comment' if n_comments == 1 else 'comments'}")
    if parts:
        return " · ".join(parts)
    n_pend = len(ev["pending_checks"])
    if n_pend:
        return f"{n_pend} {'check' if n_pend == 1 else 'checks'} pending"
    if ev["mergeable_unknown"]:
        return "Checking mergeability…"
    if ev.get("checks_starting"):
        return "Waiting for CI to start…"
    if ev["is_green"]:
        n_pass = len(ev["passed_checks"])
        return f"Green ({n_pass} checks passed)" if n_pass else "Green"
    return "Watching"


def build_agent_message(
    repo: str,
    number: int,
    ev: dict[str, Any],
    *,
    job_logs: dict[str, str] | None = None,
    round_num: int = 1,
    stack: list[dict[str, Any]] | None = None,
    follow_up: bool = False,
    via: dict[str, Any] | None = None,
) -> str:
    """Build a concise, actionable prompt to send to the owning agent via `hc send`.

    `stack`: the open PRs under this one (see `find_pr_stack`). `follow_up`: the same issues are
    still open after the last message. `via`: this PR has no live agent of its own and goes to the
    agent of another PR in its stack (`{"number", "worktree"}`).
    """
    short_sha = (ev["head_sha"] or "")[:7] or "unknown"
    lines: list[str] = [
        f"[herdr-pr-watch] PR #{number} ({repo}, branch `{ev['branch']}`, commit `{short_sha}`, round {round_num}) needs attention before CI is green:",
        f"PR URL: {ev['url']}",
    ]
    if via:
        where = f"its worktree `{via['worktree']}`" if via.get("worktree") else f"a worktree of `{ev['branch']}`"
        lines.append(
            f"No agent works on PR #{number}. You own PR #{via['number']} in the same stack, so this one is yours too: "
            f"fix it in {where}, not on your current branch. If you can't, say so and stop."
        )
    if follow_up:
        lines.append(
            f"These issues are still open on `{short_sha}` after your last turn ended without a fix. "
            "Fix them now, or reply with what blocks you so Anil can step in."
        )
    lines.append("")
    section = 1
    if ev["has_conflict"] and stack:
        root = stack[-1].get("baseRefName") or "main"
        chain = " → ".join(
            [f"#{number} `{ev['branch']}`"] + [f"#{p['number']} `{p['headRefName']}`" for p in stack] + [f"`{root}`"]
        )
        bottom_up = [p["headRefName"] for p in reversed(stack)] + [ev["branch"]]
        steps = f"`{bottom_up[0]}` onto `origin/{root}`" + "".join(
            f", then `{b}` onto the new `{a}`" for a, b in zip(bottom_up, bottom_up[1:])
        )
        lines.append(f"{section}. Merge conflict in a stacked PR:")
        lines.append(
            f"   - GitHub reports mergeable={ev['mergeable']} (mergeStateStatus={ev['merge_state']}). The stack is {chain}. "
            f"A conflict here usually comes from `{root}` moving under the whole stack, so rebasing onto `origin/{ev['base_branch']}` alone won't fix it."
        )
        lines.append(
            f"   - `git fetch origin`, then `git merge-tree --write-tree --name-only origin/{root} HEAD` lists the conflicting files. "
            f"Rebase bottom first: {steps}. Resolve conflicts, run the relevant checks, then push all {len(bottom_up)} branches with `--force-with-lease`, bottom first."
        )
        lines.append("")
        section += 1
    elif ev["has_conflict"]:
        lines.append(f"{section}. Merge conflict with `{ev['base_branch']}`:")
        lines.append(
            f"   - GitHub reports mergeable={ev['mergeable']} (mergeStateStatus={ev['merge_state']}). "
            f"Fetch `origin/{ev['base_branch']}` and rebase onto (or merge) `origin/{ev['base_branch']}`, resolving conflicts cleanly."
        )
        lines.append("")
        section += 1

    if ev["failed_checks"]:
        lines.append(f"{section}. Failing CI checks ({len(ev['failed_checks'])}):")
        for c in ev["failed_checks"][:6]:
            url_part = f" — {c['url']}" if c.get("url") else ""
            lines.append(f"   - {c['name']} ({c['conclusion']}){url_part}")
            snippet = (job_logs or {}).get(c["name"]) or ""
            if snippet:
                lines.append("     ```")
                for ln in snippet.splitlines():
                    lines.append(f"     {ln}")
                lines.append("     ```")
        if len(ev["failed_checks"]) > 6:
            lines.append(f"   - … and {len(ev['failed_checks']) - 6} more failing checks")
        lines.append("")
        section += 1

    if ev["changes_requested"]:
        lines.append(f"{section}. Changes requested by reviewers ({len(ev['changes_requested'])}):")
        for r in ev["changes_requested"][:5]:
            body = f": {r['body']}" if r.get("body") else ""
            lines.append(f"   - @{r['author']}{body}")
        lines.append("")
        section += 1

    if ev["actionable_threads"]:
        lines.append(f"{section}. Unresolved review findings ({len(ev['actionable_threads'])}):")
        for th in ev["actionable_threads"][:8]:
            loc = f"{th['path']}:{th['line']}" if th.get("line") else th.get("path") or "(general)"
            lines.append(f"   - [@{th['author']}] `{loc}` — {th['body']}")
        if len(ev["actionable_threads"]) > 8:
            lines.append(f"   - … and {len(ev['actionable_threads']) - 8} more unresolved threads")
        lines.append("")
        section += 1

    actionable_comments = ev.get("actionable_comments") or []
    if actionable_comments:
        lines.append(f"{section}. New PR comments requiring follow-on action ({len(actionable_comments)}):")
        for cm in actionable_comments[:8]:
            tag = "owner command" if cm.get("is_owner_command") else ("review comment" if cm.get("kind") == "review_comment" else "PR comment")
            url_part = f" ({cm['url']})" if cm.get("url") else ""
            lines.append(f"   - [@{cm['author']} · {tag}]{url_part}: {cm['body']}")
        if len(actionable_comments) > 8:
            lines.append(f"   - … and {len(actionable_comments) - 8} more new comments")
        lines.append("")
        section += 1

    has_ci_or_conflict = bool(ev["has_conflict"] or ev["failed_checks"])
    if actionable_comments and not has_ci_or_conflict and not ev["actionable_threads"] and not ev["changes_requested"]:
        lines.append(
            f"Please handle the PR comment(s) above and take the appropriate follow-on action:\n"
            f"- If code or PR changes are requested, implement them cleanly, run relevant local checks/tests, commit and push to `{ev['branch']}`, and reply on PR #{number} (`gh pr comment {number} -R {repo} --body ...`) summarizing what changed.\n"
            f"- If it is a question or clarification request, verify the facts in the codebase and post a concise reply on PR #{number}.\n"
            f"- If a comment asks for a destructive or external action (like merging the PR or deploying), stop and confirm with Anil instead of executing it automatically.\n"
            f"I will keep watching PR #{number} for CI status and any new comments."
        )
    else:
        lines.append(
            f"Please address the merge conflict / failing CI checks, evaluate each review finding, and take the appropriate follow-on action for any new PR comments above. "
            f"Fix valid issues, run relevant local checks/tests, commit and push to `{ev['branch']}`, and reply to (or resolve) each review thread / PR comment you address or decline "
            f"(do not auto-merge the PR). I will keep watching PR #{number} on the new commit until CI is green and comments are addressed."
        )
    msg = "\n".join(lines).strip()
    if len(msg) > MAX_MESSAGE_CHARS:
        msg = msg[: MAX_MESSAGE_CHARS - 80].rstrip() + "\n… (truncated)\nPlease fix, verify locally, and push."
    return msg


# ---- SQLite store helpers --------------------------------------------------------------


def list_pr_watches(store: Any, *, include_closed: bool = False) -> list[dict[str, Any]]:
    if include_closed:
        rows = store.db.execute("select * from pr_watches order by updated_at desc").fetchall()
    else:
        rows = store.db.execute("select * from pr_watches where state != 'closed' order by updated_at desc").fetchall()
    out: list[dict[str, Any]] = []
    for r in rows:
        d = dict(r)
        for json_col in ("checks_summary", "review_summary", "handled_comment_ids"):
            if isinstance(d.get(json_col), str) and d[json_col]:
                try:
                    d[json_col] = json.loads(d[json_col])
                except ValueError:
                    pass
        d["paused"] = bool(d.get("paused"))
        d["is_draft"] = bool(d.get("is_draft"))
        d["watch_reviews"] = bool(d.get("watch_reviews", 1))
        d["watch_comments"] = bool(d.get("watch_comments", 1))
        out.append(d)
    return out


def _parse_handled_comments(raw: Any) -> dict[str, str]:
    if isinstance(raw, dict):
        return {str(k): str(v) for k, v in raw.items()}
    if isinstance(raw, str) and raw.strip():
        try:
            data = json.loads(raw)
            if isinstance(data, dict):
                return {str(k): str(v) for k, v in data.items()}
        except ValueError:
            pass
    return {}


def get_pr_watch(store: Any, pr_key_or_num: str) -> dict[str, Any] | None:
    key = str(pr_key_or_num).strip()
    row = store.db.execute("select * from pr_watches where pr_key = ?", (key,)).fetchone()
    if not row and key.lstrip("#").isdigit():
        num = int(key.lstrip("#"))
        row = store.db.execute(
            "select * from pr_watches where number = ? order by updated_at desc limit 1", (num,)
        ).fetchone()
    return dict(row) if row else None


def upsert_pr_watch(store: Any, pr_key: str, **fields: Any) -> dict[str, Any]:
    now = _now_ms()
    existing = get_pr_watch(store, pr_key)
    for json_col in ("checks_summary", "review_summary", "handled_comment_ids"):
        if json_col in fields and not isinstance(fields[json_col], str) and fields[json_col] is not None:
            fields[json_col] = json.dumps(fields[json_col])
    if existing:
        fields["updated_at"] = now
        sets = ", ".join(f"{k} = ?" for k in fields)
        store.db.execute(f"update pr_watches set {sets} where pr_key = ?", (*fields.values(), pr_key))
        store.db.commit()
        return {**existing, **fields}
    row = {"pr_key": pr_key, "created_at": now, "updated_at": now, **fields}
    cols = ", ".join(row)
    store.db.execute(f"insert into pr_watches ({cols}) values ({', '.join('?' for _ in row)})", tuple(row.values()))
    store.db.commit()
    return row


def is_pr_watch_enabled(store: Any) -> bool:
    val = store.get_meta("pr_watch_enabled")
    return val != "0"


def is_pr_watch_reviews_enabled(store: Any) -> bool:
    val = store.get_meta("pr_watch_reviews")
    return val != "0"


def is_pr_watch_comments_enabled(store: Any) -> bool:
    val = store.get_meta("pr_watch_comments")
    return val != "0"


def set_pr_watch_paused(store: Any, pr_key_or_num: str, paused: bool) -> dict[str, Any]:
    row = get_pr_watch(store, pr_key_or_num)
    if not row:
        raise ValueError(f"no watched PR matching {pr_key_or_num!r}")
    new_state = "paused" if paused else ("watching" if row["state"] == "paused" else row["state"])
    upsert_pr_watch(store, row["pr_key"], paused=1 if paused else 0, state=new_state)
    return {"pr_key": row["pr_key"], "paused": paused, "state": new_state}


def watch_pr(
    store: Any,
    pr_ref: str,
    *,
    terminal: str | None = None,
    fetch_pr_fn: Callable[[str, int], dict[str, Any]] = gh_fetch_pr_details,
) -> dict[str, Any]:
    """Start (or resume) watching a PR by URL or `owner/repo#number`."""
    parsed = parse_pr_ref(pr_ref)
    if parsed:
        repo, number = parsed
        pr_key = f"{repo}#{number}"
    else:
        existing = get_pr_watch(store, pr_ref)
        if not existing:
            raise ValueError(f"invalid PR URL or key: {pr_ref!r}")
        repo, number, pr_key = existing["repo"], int(existing["number"]), existing["pr_key"]

    existing = get_pr_watch(store, pr_key)
    if existing:
        updates: dict[str, Any] = {"paused": 0}
        if existing["state"] in ("paused", "closed"):
            updates["state"] = "watching"
        if terminal and not existing.get("terminal"):
            updates["terminal"] = terminal
        upsert_pr_watch(store, pr_key, **updates)
        return {"pr_key": pr_key, "watched": True, "paused": False, "state": updates.get("state", existing["state"])}

    details = fetch_pr_fn(repo, number)
    ev = parse_pr_evaluation(
        details,
        watch_reviews=is_pr_watch_reviews_enabled(store),
        watch_comments=is_pr_watch_comments_enabled(store),
    )
    state = "closed" if ev["pr_state"] != "OPEN" else ("green" if ev["is_green"] else "watching")
    upsert_pr_watch(
        store,
        pr_key,
        repo=repo,
        number=number,
        url=ev["url"] or f"https://github.com/{repo}/pull/{number}",
        title=ev["title"] or f"PR #{number}",
        branch=ev["branch"] or "",
        base_branch=ev["base_branch"],
        worktree=None,
        terminal=terminal,
        head_sha=ev["head_sha"],
        state=state,
        is_draft=1 if ev["is_draft"] else 0,
        mergeable=ev["mergeable"],
        merge_state=ev["merge_state"],
        checks_summary=ev["checks_summary"],
        review_summary=ev["review_summary"],
        last_issue_fingerprint=ev["issue_fingerprint"],
        paused=0,
        summary=summarize_issues(ev),
        last_checked_at=_now_ms(),
    )
    return {"pr_key": pr_key, "watched": True, "paused": False, "state": state}


def reset_pr_watch(store: Any, pr_key_or_num: str) -> dict[str, Any]:
    row = get_pr_watch(store, pr_key_or_num)
    if not row:
        raise ValueError(f"no watched PR matching {pr_key_or_num!r}")
    upsert_pr_watch(
        store,
        row["pr_key"],
        last_notified_sha=None,
        last_notified_fingerprint=None,
        last_notified_at=None,
        last_notified_terminal=None,
        handled_comment_ids=None,
        notify_rounds=0,
        total_rounds=0,
        green_notified_sha=None,
        paused=0,
        state="watching",
        last_error=None,
    )
    return {"pr_key": row["pr_key"], "reset": True}


def pr_watch_status(store: Any, *, include_closed: bool = False) -> dict[str, Any]:
    return {
        "enabled": is_pr_watch_enabled(store),
        "watch_reviews": is_pr_watch_reviews_enabled(store),
        "watch_comments": is_pr_watch_comments_enabled(store),
        "last_run_at": int(store.get_meta("pr_watch_last_run") or 0) or None,
        "last_error": store.get_meta("pr_watch_last_error"),
        "watches": list_pr_watches(store, include_closed=include_closed),
    }


# ---- discovery & main watcher pass -----------------------------------------------------


def discover_session_worktrees(
    store: Any,
    terminals: list[dict[str, Any]],
    *,
    inspect_git: Callable[[str], dict[str, Any] | None] = inspect_git_worktree,
    terminal_filter: str | None = None,
) -> list[dict[str, Any]]:
    """Group live local agent terminals by `(worktree, branch, repo)`."""
    by_folder_cache: dict[str, dict[str, Any] | None] = {}
    groups: dict[tuple[str, str], dict[str, Any]] = {}

    for t in terminals:
        if not _is_local_agent(t):
            continue
        addr = t["address"]
        if terminal_filter and addr != terminal_filter:
            continue
        task = store.by_terminal(addr)
        folder = _terminal_folder(t, task)
        if not folder:
            continue
        if folder not in by_folder_cache:
            by_folder_cache[folder] = inspect_git(folder)
        wt_info = by_folder_cache[folder]
        if not wt_info:
            continue
        key = (wt_info["worktree"], wt_info["branch"])
        grp = groups.get(key)
        if grp is None:
            grp = {**wt_info, "terminals": []}
            groups[key] = grp
        app, state = _terminal_agent_and_state(t)
        grp["terminals"].append(
            {
                "address": addr,
                "agent": app,
                "state": state,
                "turn": int(t.get("turn") or 0),
                "updated_at": int((task or {}).get("updated_at") or t.get("status_ms") or 0),
                "pinned": bool((t.get("labels") or {}).get("herdr.pinned")),
            }
        )
    return list(groups.values())


def pick_owner_terminal(group: dict[str, Any], preferred_terminal: str | None = None) -> tuple[dict[str, Any] | None, str | None]:
    """Choose the owning terminal for a worktree group; also report if any agent in it is busy."""
    terms = group["terminals"]
    if not terms:
        return None, "no live agent terminal"
    busy = [t for t in terms if t["state"] in ("working", "blocked")]
    busy_reason = f"agent {busy[0]['address']} is {busy[0]['state']}" if busy else None

    if preferred_terminal:
        for t in terms:
            if t["address"] == preferred_terminal:
                return t, busy_reason
    ranked = sorted(
        terms,
        key=lambda t: (
            1 if t["pinned"] else 0,
            1 if t["state"] in ("done", "idle") else 0,
            1 if t["turn"] > 0 else 0,
            t["updated_at"],
        ),
        reverse=True,
    )
    return ranked[0], busy_reason


def _pr_matches_filter(repo: str, number: int, pr_filter: str | None) -> bool:
    if not pr_filter:
        return True
    f = pr_filter.strip()
    if f.lstrip("#").isdigit():
        return number == int(f.lstrip("#"))
    return f"{repo}#{number}".lower() == f.lower()


def _lock_path_for(store: Any) -> Path | None:
    try:
        rows = store.db.execute("pragma database_list").fetchall()
        for row in rows:
            if row["name"] == "main" and row["file"]:
                return Path(row["file"] + ".pr-watch.lock")
    except Exception:
        pass
    return None


def action_pr_watch(
    store: Any,
    *,
    dry_run: bool = False,
    force: bool = False,
    pr_filter: str | None = None,
    terminal_filter: str | None = None,
    watch_reviews: bool | None = None,
    watch_comments: bool | None = None,
    watch_drafts: bool = False,
    list_terminals: Callable[[], list[dict[str, Any]]],
    lookup_terminal: Callable[[str], dict[str, Any] | None],
    sender: Callable[[str, str], None],
    alert: Callable[[str, str], None] | None = None,
    inspect_git: Callable[[str], dict[str, Any] | None] = inspect_git_worktree,
    find_pr_fn: Callable[[str, str], dict[str, Any] | None] = gh_find_open_pr,
    fetch_pr_fn: Callable[[str, int], dict[str, Any]] = gh_fetch_pr_details,
    fetch_log_fn: Callable[[str, dict[str, Any]], str] = gh_fetch_failed_job_log,
    clock: Callable[[], int] = _now_ms,
) -> dict[str, Any]:
    """Run one PR discovery + CI/review check + agent notification cycle.

    `alert(title, body)` tells Anil when a PR needs him (escalations, PRs with no live agent).
    """
    lock_path = _lock_path_for(store)
    lock_file = None
    if lock_path and not dry_run:
        lock_path.parent.mkdir(parents=True, exist_ok=True)
        lock_file = open(lock_path, "w")
        try:
            fcntl.flock(lock_file, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            lock_file.close()
            return {"status": "busy", "why": "another pr-watch cycle is already running", "results": []}

    try:
        return _run_pr_watch_unlocked(
            store,
            dry_run=dry_run,
            force=force,
            pr_filter=pr_filter,
            terminal_filter=terminal_filter,
            watch_reviews=watch_reviews,
            watch_comments=watch_comments,
            watch_drafts=watch_drafts,
            list_terminals=list_terminals,
            lookup_terminal=lookup_terminal,
            sender=sender,
            alert=alert or (lambda _title, _body: None),
            inspect_git=inspect_git,
            find_pr_fn=find_pr_fn,
            fetch_pr_fn=fetch_pr_fn,
            fetch_log_fn=fetch_log_fn,
            clock=clock,
        )
    finally:
        if lock_file is not None:
            try:
                fcntl.flock(lock_file, fcntl.LOCK_UN)
            finally:
                lock_file.close()


def _stack_owner(rows: list[dict[str, Any]], row: dict[str, Any], live_addrs: set[str]) -> dict[str, Any] | None:
    """The nearest watched PR in `row`'s stack (linked by head and base branches) whose agent is live."""
    by_branch = {r["branch"]: r for r in rows if r["repo"] == row["repo"] and r.get("branch")}
    seen = {row["pr_key"]}
    frontier = [row]
    while frontier:
        nxt: list[dict[str, Any]] = []
        for cur in frontier:
            parent = by_branch.get(cur.get("base_branch") or "")
            children = [r for r in by_branch.values() if r.get("base_branch") and r.get("base_branch") == cur.get("branch")]
            for n in [parent, *children]:
                if not n or n["pr_key"] in seen:
                    continue
                seen.add(n["pr_key"])
                if n.get("terminal") in live_addrs:
                    return n
                nxt.append(n)
        frontier = nxt
    return None


def _run_pr_watch_unlocked(
    store: Any,
    *,
    dry_run: bool,
    force: bool,
    pr_filter: str | None,
    terminal_filter: str | None,
    watch_reviews: bool | None,
    watch_comments: bool | None,
    watch_drafts: bool,
    list_terminals: Callable[[], list[dict[str, Any]]],
    lookup_terminal: Callable[[str], dict[str, Any] | None],
    sender: Callable[[str, str], None],
    alert: Callable[[str, str], None],
    inspect_git: Callable[[str], dict[str, Any] | None],
    find_pr_fn: Callable[[str, str], dict[str, Any] | None],
    fetch_pr_fn: Callable[[str, int], dict[str, Any]],
    fetch_log_fn: Callable[[str, dict[str, Any]], str],
    clock: Callable[[], int],
) -> dict[str, Any]:
    now = clock()
    globally_enabled = is_pr_watch_enabled(store)
    if not globally_enabled and not force and not dry_run:
        return {"status": "disabled", "why": "pr-watch is globally paused", "results": []}

    eff_watch_reviews = is_pr_watch_reviews_enabled(store) if watch_reviews is None else watch_reviews
    eff_watch_comments = is_pr_watch_comments_enabled(store) if watch_comments is None else watch_comments
    terminals = list_terminals()
    live_by_addr = {t["address"]: t for t in terminals if _is_local_agent(t)}
    groups = discover_session_worktrees(store, terminals, inspect_git=inspect_git, terminal_filter=terminal_filter)

    results: list[dict[str, Any]] = []
    seen_keys: set[str] = set()
    errors: list[str] = []

    def busy_of(addr: str | None) -> str | None:
        t = live_by_addr.get(addr or "")
        if not t:
            return None
        _, st = _terminal_agent_and_state(t)
        return f"agent {addr} is {st}" if st in ("working", "blocked") else None

    def process(
        repo: str,
        number: int,
        *,
        worktree: str,
        local_head: str,
        owner_addr: str | None,
        busy_reason: str | None,
        record_terminal: str | None,
        via: dict[str, Any] | None = None,
    ) -> None:
        """Check one PR and notify, wait, or escalate. `owner_addr` gets messages; `record_terminal` is stored as its terminal."""
        pr_key = f"{repo}#{number}"
        seen_keys.add(pr_key)
        existing = get_pr_watch(store, pr_key)
        try:
            details = fetch_pr_fn(repo, number)
        except Exception as e:
            errors.append(f"{pr_key}: {e}")
            if not dry_run and existing:
                upsert_pr_watch(store, pr_key, last_error=str(e)[:300], last_checked_at=now)
            results.append({"pr_key": pr_key, "terminal": owner_addr, "action": "error", "error": str(e)})
            return

        pr_reviews_on = eff_watch_reviews and (bool(existing.get("watch_reviews", 1)) if existing else True)
        pr_comments_on = eff_watch_comments and (bool(existing.get("watch_comments", 1)) if existing else True)
        handled_comments = _parse_handled_comments((existing or {}).get("handled_comment_ids"))
        ev = parse_pr_evaluation(
            details,
            watch_reviews=pr_reviews_on,
            watch_comments=pr_comments_on,
            handled_comments=handled_comments,
        )
        summary = summarize_issues(ev)

        old = existing or {}
        prev_state = old.get("state")
        prev_sha = old.get("last_notified_sha")
        prev_fp = old.get("last_notified_fingerprint")
        prev_term = old.get("last_notified_terminal")
        prev_notified_at = int(old.get("last_notified_at") or 0)
        notify_rounds = int(old.get("notify_rounds") or 0)
        total_rounds = int(old.get("total_rounds") or 0)
        paused = bool(old.get("paused"))
        green_notified_sha = old.get("green_notified_sha")

        # Reset per-SHA round counter whenever the PR moves to a new commit.
        if prev_sha and ev["head_sha"] and prev_sha != ev["head_sha"]:
            notify_rounds = 0

        base_record: dict[str, Any] = {
            "repo": repo,
            "number": number,
            "url": ev["url"] or old.get("url") or f"https://github.com/{repo}/pull/{number}",
            "title": ev["title"] or old.get("title") or f"PR #{number}",
            "branch": ev["branch"] or old.get("branch") or "",
            "base_branch": ev["base_branch"],
            "worktree": worktree or old.get("worktree"),
            "terminal": record_terminal,
            "head_sha": ev["head_sha"],
            "is_draft": 1 if ev["is_draft"] else 0,
            "mergeable": ev["mergeable"],
            "merge_state": ev["merge_state"],
            "checks_summary": ev["checks_summary"],
            "review_summary": ev["review_summary"],
            "last_issue_fingerprint": ev["issue_fingerprint"],
            "notify_rounds": notify_rounds,
            "total_rounds": total_rounds,
            "last_error": None,
            "summary": summary,
            "last_checked_at": now,
        }

        def save_watch(**overrides: Any) -> None:
            rec = {**base_record, **overrides}
            if rec.get("state") != prev_state and rec.get("state") not in ("notified", "escalated"):
                _log(f"{pr_key}: {prev_state or 'new'} -> {rec.get('state')} ({rec.get('summary')})")
            upsert_pr_watch(store, pr_key, **rec)

        def result(action: str, **extra: Any) -> None:
            results.append({"pr_key": pr_key, "terminal": owner_addr, "action": action, "summary": summary, **extra})

        # A stacked PR: watch the PRs under it too, so their failures don't go unseen.
        stack: list[dict[str, Any]] | None = None
        base = ev["base_branch"]
        if ev["pr_state"] == "OPEN" and base not in STACK_ROOT_BRANCHES and (
            not existing or old.get("head_sha") != ev["head_sha"] or old.get("base_branch") != base
        ):
            stack = find_pr_stack(repo, base, find_pr_fn)
            for p in stack if not dry_run else []:
                p_key = f"{repo}#{int(p['number'])}"
                if not get_pr_watch(store, p_key):
                    upsert_pr_watch(
                        store,
                        p_key,
                        repo=repo,
                        number=int(p["number"]),
                        url=p.get("url") or f"https://github.com/{repo}/pull/{p['number']}",
                        title=p.get("title") or f"PR #{p['number']}",
                        branch=p.get("headRefName") or "",
                        base_branch=p.get("baseRefName") or "",
                        head_sha=p.get("headRefOid") or "",
                        is_draft=1 if p.get("isDraft") else 0,
                        state="watching",
                        summary=f"Watching (under #{number})",
                    )
                    _log(f"watching {p_key}: PR #{number} is stacked on it")

        def escalate(reason: str) -> None:
            already = prev_state == "escalated" and old.get("last_issue_fingerprint") == ev["issue_fingerprint"]
            if not dry_run:
                save_watch(state="escalated", summary=f"Needs you · {summary}")
                if not already:
                    task = store.by_terminal(owner_addr) if owner_addr else None
                    if task:
                        store.update(task["id"], needs_you=f"PR #{number}: {reason} ({summary[:120]})")
                    alert(f"PR #{number} needs you", f"{reason}. {summary}"[:240])
                    _log(f"escalated {pr_key}: {reason}")
            result("escalated", why=reason)

        if ev["pr_state"] != "OPEN":
            if not dry_run:
                save_watch(state="closed", terminal=None, summary=f"PR {ev['pr_state'].lower()}")
            results.append({"pr_key": pr_key, "terminal": owner_addr, "action": "closed", "summary": ev["pr_state"]})
            return

        if paused and not force:
            if not dry_run:
                save_watch(state="paused")
            result("paused")
            return

        if ev["is_draft"] and not watch_drafts and not force:
            if not dry_run:
                save_watch(state="watching", summary=f"Draft · {summary}")
            result("skipped_draft")
            return

        if ev["is_green"]:
            if not dry_run:
                save_watch(state="green", green_notified_sha=ev["head_sha"])
                if owner_addr and green_notified_sha != ev["head_sha"] and total_rounds > 0:
                    task = store.by_terminal(owner_addr)
                    if task:
                        store.update(task["id"], note=f"PR #{number} is green!", needs_you=None)
                    _log(f"{pr_key} is green at {ev['head_sha'][:7]} (after {total_rounds} rounds)")
            result("green")
            return

        if not ev["has_actionable"]:
            state = "pending" if ev["pending_checks"] or ev["mergeable_unknown"] or ev.get("checks_starting") else "watching"
            if not dry_run:
                save_watch(state=state)
            result(state)
            return

        # Actionable issues exist! Decide whether to wait, dedup, escalate, or notify.
        has_new_comments = bool(ev.get("actionable_comments"))
        has_human_threads = any(not th.get("is_bot") for th in ev["actionable_threads"])
        only_bot_reviews = (
            not ev["has_conflict"]
            and not ev["failed_checks"]
            and not has_new_comments
            and not ev["changes_requested"]
            and not has_human_threads
        )
        if only_bot_reviews and ev["non_preview_pending"] and not force:
            # Wait for in-progress CI jobs to finish so CI failures + automated review findings batch into one prompt.
            if not dry_run:
                save_watch(state="pending", summary=f"Waiting on CI · {summary}")
            result("waiting_ci", why="non-preview CI checks still running before sending automated review findings")
            return

        # Same commit, same issues, same agent: wait while it works and for a while after, then
        # follow up once (the per-SHA round limit below then escalates). A new agent is told afresh.
        follow_up = False
        if (
            not force
            and prev_fp
            and ev["issue_fingerprint"] == prev_fp
            and prev_sha == ev["head_sha"]
            and owner_addr
            and (not prev_term or prev_term == owner_addr)
        ):
            if busy_reason or now - prev_notified_at < FOLLOWUP_AFTER_SEC * 1000:
                if not dry_run:
                    save_watch(state="escalated" if prev_state == "escalated" else "notified")
                result("deduped", why=f"already notified for commit {ev['head_sha'][:7]} with identical issues")
                return
            follow_up = True

        if busy_reason and not dry_run:
            save_watch(state="action_needed")
            result("deferred_busy", why=busy_reason)
            return

        if (
            not has_new_comments
            and _local_ahead_of_pr(worktree, ev["branch"], local_head, ev["head_sha"])
            and prev_sha == ev["head_sha"]
            and not force
        ):
            if not dry_run:
                save_watch(state="action_needed", summary=f"Unpushed local commits · {summary}")
            result("deferred_unpushed", why="local branch already has unpushed commits ahead of PR HEAD")
            return

        if (
            not force
            and not has_new_comments
            and prev_sha == ev["head_sha"]
            and (not prev_term or prev_term == owner_addr)
            and prev_notified_at
            and (now - prev_notified_at) < MIN_NOTIFY_COOLDOWN_SEC * 1000
        ):
            if not dry_run:
                save_watch(state="notified")
            result("cooldown", why=f"within {MIN_NOTIFY_COOLDOWN_SEC}s cooldown on {ev['head_sha'][:7]}")
            return

        # New human PR comments on the same SHA shouldn't hit the per-SHA CI retry cap (still capped by MAX_TOTAL_ROUNDS).
        per_sha_exceeded = (notify_rounds >= MAX_ROUNDS_PER_SHA) and not has_new_comments
        if not force and (per_sha_exceeded or total_rounds >= MAX_TOTAL_ROUNDS):
            escalate(
                f"Reached {MAX_TOTAL_ROUNDS} auto-fix rounds on PR #{number}"
                if total_rounds >= MAX_TOTAL_ROUNDS
                else f"Still failing after {notify_rounds} rounds on {ev['head_sha'][:7]}"
            )
            return

        if not owner_addr:
            escalate(f"No live agent works on PR #{number} or its stack")
            return

        # Re-verify target terminal state right before sending to avoid racing with user or new turns.
        if not dry_run:
            fresh = lookup_terminal(owner_addr)
            if not fresh or not _is_local_agent(fresh):
                result("skipped", why="terminal no longer a live agent")
                return
            _, fresh_state = _terminal_agent_and_state(fresh)
            if fresh_state in ("working", "blocked"):
                save_watch(state="action_needed")
                result("deferred_busy", why=f"terminal {owner_addr} became {fresh_state}")
                return

        if ev["has_conflict"] and stack is None and base not in STACK_ROOT_BRANCHES:
            stack = find_pr_stack(repo, base, find_pr_fn)

        # Fetch failed job logs for up to MAX_FAILED_LOG_JOBS failing checks.
        job_logs: dict[str, str] = {}
        for check in ev["failed_checks"][:MAX_FAILED_LOG_JOBS]:
            snippet = fetch_log_fn(repo, check)
            if snippet:
                job_logs[check["name"]] = snippet

        next_round = notify_rounds + 1
        next_total = total_rounds + 1
        message = build_agent_message(
            repo, number, ev, job_logs=job_logs, round_num=next_total, stack=stack, follow_up=follow_up, via=via
        )

        if dry_run:
            result(
                "would_notify",
                busy_reason=busy_reason,
                round=next_total,
                head_sha=ev["head_sha"],
                fingerprint=ev["issue_fingerprint"],
                message=message,
            )
            return

        try:
            sender(owner_addr, message)
        except Exception as e:
            err = f"hc send {owner_addr} failed: {e}"
            errors.append(err)
            save_watch(state="action_needed", last_error=err[:300])
            results.append({"pr_key": pr_key, "terminal": owner_addr, "action": "send_failed", "error": err})
            return

        next_handled = dict(handled_comments)
        for cm in ev.get("actionable_comments") or []:
            if cm.get("id"):
                next_handled[cm["id"]] = cm.get("updated_at") or ""

        save_watch(
            state="notified",
            last_notified_sha=ev["head_sha"],
            last_notified_fingerprint=ev["issue_fingerprint"],
            last_notified_at=now,
            last_notified_terminal=owner_addr,
            handled_comment_ids=next_handled,
            notify_rounds=next_round if not has_new_comments or ev["has_conflict"] or ev["failed_checks"] else notify_rounds,
            total_rounds=next_total,
            summary=f"Notified (round {next_total}) · {summary}",
        )
        task = store.by_terminal(owner_addr)
        if task:
            store.update(
                task["id"],
                status="working",
                needs_you=None,
                note=f"PR #{number} CI fix sent (round {next_total}): {summary[:100]}",
            )
        _log(f"notified {owner_addr} for {pr_key} @ {ev['head_sha'][:7]} (round {next_total}): {summary}")
        result("notified", round=next_total, head_sha=ev["head_sha"], fingerprint=ev["issue_fingerprint"])

    # 1. PRs on branches that live agents have checked out.
    for grp in groups:
        repo = grp["repo"]
        branch = grp["branch"]
        worktree = grp["worktree"]
        local_head = grp["head_sha"]

        try:
            found = find_pr_fn(repo, branch)
        except Exception as e:
            errors.append(f"{repo}:{branch}: {e}")
            results.append({"repo": repo, "branch": branch, "action": "error", "error": str(e)})
            continue

        if not found:
            continue
        number = int(found["number"])
        pr_key = f"{repo}#{number}"
        if not _pr_matches_filter(repo, number, pr_filter):
            continue
        if not _worktree_matches_pr(worktree, branch, local_head, found.get("headRefOid") or "", grp.get("upstream", "")):
            results.append({"pr_key": pr_key, "action": "skipped", "why": "PR head does not match local worktree history"})
            continue

        existing = get_pr_watch(store, pr_key)
        owner, busy_reason = pick_owner_terminal(grp, preferred_terminal=(existing or {}).get("terminal"))
        owner_addr = owner["address"] if owner else None
        process(
            repo,
            number,
            worktree=worktree,
            local_head=local_head,
            owner_addr=owner_addr,
            busy_reason=busy_reason,
            record_terminal=owner_addr,
        )

    # 2. Other watched PRs: bound to a live agent by hand, or with no live agent (re-read every few
    # minutes; their messages go to a live agent in the same stack, else Anil is told).
    rows = list_pr_watches(store, include_closed=False)
    for row in rows:
        pr_key = row["pr_key"]
        if pr_key in seen_keys or not _pr_matches_filter(row["repo"], int(row["number"]), pr_filter):
            continue
        term_addr = row.get("terminal")
        if term_addr and term_addr in live_by_addr:
            if terminal_filter and term_addr != terminal_filter:
                continue
            process(
                row["repo"],
                int(row["number"]),
                worktree=row.get("worktree") or "",
                local_head="",
                owner_addr=term_addr,
                busy_reason=busy_of(term_addr),
                record_terminal=term_addr,
            )
            continue
        if terminal_filter:
            continue
        if not pr_filter and now - int(row.get("last_checked_at") or 0) < UNOWNED_REFRESH_SEC * 1000:
            if term_addr and not dry_run:
                upsert_pr_watch(store, pr_key, terminal=None)
            continue
        owner_row = _stack_owner(rows, row, set(live_by_addr))
        owner_addr = owner_row["terminal"] if owner_row else None
        worktree = row.get("worktree") or (find_branch_worktree(owner_row.get("worktree"), row["branch"]) if owner_row else None) or ""
        process(
            row["repo"],
            int(row["number"]),
            worktree=worktree,
            local_head="",
            owner_addr=owner_addr,
            busy_reason=busy_of(owner_addr),
            record_terminal=None,
            via={"number": int(owner_row["number"]), "worktree": worktree} if owner_row else None,
        )

    if not dry_run:
        store.set_meta("pr_watch_last_run", str(now))
        if errors:
            store.set_meta("pr_watch_last_error", errors[0][:240])
        else:
            store.del_meta("pr_watch_last_error")

    return {
        "status": "ok" if not errors else "partial_error",
        "discovered": len(seen_keys),
        "results": results,
        "errors": errors,
    }
