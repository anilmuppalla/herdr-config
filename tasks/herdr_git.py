"""Git inspection, deterministic verification checks, and safe merge/commit for Herdr."""

from __future__ import annotations

import fcntl
import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile
from pathlib import Path
from typing import Any

HOME = Path.home()
HERDR_REPO = Path(os.environ.get("HERDR_APP_REPO") or (HOME / ".config" / "herdr-app"))
DIFF_MAX_LINES = 6000
UNTRACKED_MAX_BYTES = 120_000


def find_bin(name: str) -> str | None:
    """Locate a CLI binary even under launchd's minimal PATH."""
    found = shutil.which(name)
    if found:
        return found
    for base in (HOME / ".local" / "bin", Path("/opt/homebrew/bin"), Path("/usr/local/bin"), Path("/usr/bin")):
        cand = base / name
        if cand.is_file() and os.access(cand, os.X_OK):
            return str(cand)
    if name == "node":
        nvm_dir = HOME / ".nvm" / "versions" / "node"
        if nvm_dir.is_dir():
            candidates = sorted(nvm_dir.glob("*/bin/node"), reverse=True)
            for cand in candidates:
                if cand.is_file() and os.access(cand, os.X_OK):
                    return str(cand)
    return None


def git(cwd: str | Path, *args: str, check: bool = True, timeout: int = 120) -> subprocess.CompletedProcess[str]:
    env = dict(os.environ, GIT_TERMINAL_PROMPT="0", GIT_NO_REPLACE_OBJECTS="1")
    r = subprocess.run(
        ["git", "-C", str(cwd), "-c", "core.hooksPath=/dev/null", *args],
        capture_output=True,
        text=True,
        timeout=timeout,
        env=env,
    )
    if check and r.returncode != 0:
        raise RuntimeError(f"git {args[0]} failed: {(r.stderr or r.stdout).strip()}")
    return r


def ref_sha(repo: str | Path, ref: str) -> str | None:
    r = git(repo, "rev-parse", "--verify", "--quiet", "--end-of-options", ref, check=False)
    return r.stdout.strip() if r.returncode == 0 else None


def list_worktrees(repo: str | Path) -> list[dict[str, Any]]:
    """Return every registered worktree of `repo`, main checkout first."""
    r = git(repo, "worktree", "list", "--porcelain", check=False)
    if r.returncode != 0:
        return []
    out: list[dict[str, Any]] = []
    for block in re.split(r"\n\n+", r.stdout.strip()):
        lines = [ln for ln in block.splitlines() if ln.strip()]
        if not lines:
            continue
        path = next((ln[9:] for ln in lines if ln.startswith("worktree ")), None)
        if not path or "bare" in lines or any(ln.startswith("prunable") for ln in lines):
            continue
        head = next((ln[5:] for ln in lines if ln.startswith("HEAD ")), None)
        branch = next((ln[18:] for ln in lines if ln.startswith("branch refs/heads/")), None)
        out.append({"path": path, "branch": branch, "head": head, "is_main": len(out) == 0})
    return out


def repo_context(folder: str | Path | None, managed_repo: Path = HERDR_REPO) -> dict[str, Any] | None:
    """Return git metadata if `folder` is inside `managed_repo` or one of its worktrees."""
    if not folder or not os.path.isdir(folder):
        return None
    if not managed_repo.is_dir():
        return None
    target_main = os.path.realpath(str(managed_repo))
    worktrees = list_worktrees(managed_repo)
    if not worktrees:
        return None
    main_wt = worktrees[0]
    if os.path.realpath(main_wt["path"]) != target_main:
        return None
    real_folder = os.path.realpath(str(folder))
    # Match deepest worktree containing `folder` (worktrees can be nested under `.claude/worktrees`).
    best: dict[str, Any] | None = None
    best_len = -1
    for wt in worktrees:
        wt_real = os.path.realpath(wt["path"])
        if real_folder == wt_real or real_folder.startswith(wt_real + os.sep):
            if len(wt_real) > best_len:
                best = wt
                best_len = len(wt_real)
    if not best:
        return None
    base_branch = main_wt["branch"] or "main"
    return {
        "repo": main_wt["path"],
        "base_branch": base_branch,
        "worktree": best["path"],
        "branch": best["branch"],
        "is_main": bool(best["is_main"] and best["branch"] == base_branch),
    }


def _parse_porcelain(repo: str | Path) -> tuple[list[str], list[str]]:
    """Return (tracked_changed_files, untracked_files) using NUL-delimited git status."""
    r = git(repo, "status", "--porcelain=v1", "-z", "--untracked-files=all", check=False)
    if r.returncode != 0 or not r.stdout:
        return [], []
    entries = r.stdout.split("\0")
    tracked: list[str] = []
    untracked: list[str] = []
    i = 0
    while i < len(entries):
        item = entries[i]
        i += 1
        if not item or len(item) < 4:
            continue
        xy = item[:2]
        path = item[3:]
        if xy[0] in ("R", "C") or xy[1] in ("R", "C"):
            # Next NUL entry is the original path for renames/copies.
            if i < len(entries):
                i += 1
        if xy == "??":
            untracked.append(path)
        else:
            tracked.append(path)
    return tracked, untracked


def _preview_untracked(repo: str | Path, paths: list[str]) -> str:
    """Format new untracked text files as unified-style diff hunks for critic review."""
    chunks: list[str] = []
    for rel in sorted(paths):
        full = Path(repo) / rel
        if not full.is_file() or full.is_symlink():
            chunks.append(f"diff --git a/{rel} b/{rel}\nnew file (non-regular or symlink)")
            continue
        size = full.stat().st_size
        if size > UNTRACKED_MAX_BYTES:
            chunks.append(f"diff --git a/{rel} b/{rel}\nnew file ({size} bytes, omitted)")
            continue
        raw = full.read_bytes()
        if b"\x00" in raw[:4096]:
            chunks.append(f"diff --git a/{rel} b/{rel}\nnew binary file ({size} bytes)")
            continue
        text = raw.decode("utf-8", errors="replace")
        body = "\n".join("+" + ln for ln in text.splitlines())
        chunks.append(f"diff --git a/{rel} b/{rel}\nnew file\n--- /dev/null\n+++ b/{rel}\n{body}")
    return "\n".join(chunks)


def main_diff(repo: str | Path) -> dict[str, Any]:
    """Summarize all staged, unstaged, and untracked changes in `repo`."""
    tracked, untracked = _parse_porcelain(repo)
    all_files = sorted(set(tracked + untracked))
    dirty = bool(all_files)
    if not dirty:
        return {
            "dirty": False,
            "changed_files": [],
            "untracked_files": [],
            "all_files": [],
            "stat": "",
            "patch": "",
            "cut": False,
            "fingerprint": "",
        }
    stat = git(repo, "diff", "--stat", "--no-color", "HEAD", check=False).stdout.strip()
    if untracked:
        extra = "\n".join(f" {p} (untracked)" for p in sorted(untracked))
        stat = f"{stat}\n{extra}".strip() if stat else extra
    patch_tracked = git(repo, "diff", "--no-color", "--no-ext-diff", "--no-textconv", "HEAD", check=False).stdout
    patch_untracked = _preview_untracked(repo, untracked) if untracked else ""
    patch = "\n".join(p for p in (patch_tracked, patch_untracked) if p.strip())

    # Fingerprint reflects exact status + tracked diff + untracked content hashes.
    h = hashlib.sha256()
    h.update(git(repo, "status", "--porcelain=v1", "--untracked-files=all", check=False).stdout.encode("utf-8"))
    h.update(b"\0")
    h.update(patch_tracked.encode("utf-8"))
    for rel in sorted(untracked):
        full = Path(repo) / rel
        h.update(rel.encode("utf-8"))
        if full.is_file() and not full.is_symlink():
            h.update(full.read_bytes())
        else:
            h.update(b"<non-regular>")
    fingerprint = h.hexdigest()[:16]

    lines = patch.splitlines()
    cut = len(lines) > DIFF_MAX_LINES
    if cut:
        lines = lines[:DIFF_MAX_LINES] + [f"... DIFF CUT: {len(lines) - DIFF_MAX_LINES} lines omitted"]
    return {
        "dirty": True,
        "changed_files": sorted(set(tracked)),
        "untracked_files": sorted(set(untracked)),
        "all_files": all_files,
        "stat": stat,
        "patch": "\n".join(lines),
        "cut": cut,
        "fingerprint": fingerprint,
    }


def branch_diff(repo: str | Path, base_branch: str, branch: str, worktree: str | Path | None = None) -> dict[str, Any]:
    """Summarize commits and diff on `branch` relative to `base_branch`."""
    base_sha = ref_sha(repo, f"refs/heads/{base_branch}^{{commit}}")
    head_sha = ref_sha(repo, f"refs/heads/{branch}^{{commit}}")
    if not base_sha or not head_sha:
        raise RuntimeError(f"missing ref for {base_branch} or {branch}")
    mb = git(repo, "merge-base", base_sha, head_sha, check=False)
    if mb.returncode != 0:
        raise RuntimeError(f"no merge base between {base_branch} and {branch}")
    commits = git(repo, "log", "--oneline", "--no-color", f"{base_sha}..{head_sha}").stdout.strip()
    dirty = ""
    if worktree and os.path.isdir(worktree):
        dirty = git(worktree, "status", "--porcelain").stdout.strip()
    stat = git(repo, "diff", "--stat", "--no-color", f"{base_sha}...{head_sha}").stdout.strip()
    patch = git(repo, "diff", "--no-color", "--no-ext-diff", "--no-textconv", f"{base_sha}...{head_sha}").stdout
    lines = patch.splitlines()
    cut = len(lines) > DIFF_MAX_LINES
    if cut:
        lines = lines[:DIFF_MAX_LINES] + [f"... DIFF CUT: {len(lines) - DIFF_MAX_LINES} lines omitted"]
    changed_files = [
        f for f in git(repo, "diff", "--name-only", f"{base_sha}...{head_sha}").stdout.splitlines() if f.strip()
    ]
    return {
        "base_sha": base_sha,
        "head_sha": head_sha,
        "commits": commits,
        "dirty": dirty,
        "stat": stat,
        "changed_files": changed_files,
        "patch": "\n".join(lines),
        "cut": cut,
    }


def run_tree_checks(
    tree_path: str | Path,
    changed_files: list[str],
    *,
    before_sha: str | None = None,
    after_sha: str | None = None,
) -> tuple[list[str], list[dict[str, str]]]:
    """Run deterministic safety checks on changed files: symlinks, JSON, Python, `herdr-app check`, and unit tests."""
    root = Path(tree_path)
    checked: list[str] = []
    failures: list[dict[str, str]] = []

    if before_sha and after_sha:
        raw = git(root, "diff", "--raw", "--no-renames", "-z", before_sha, after_sha).stdout.split("\0")
        for meta, name in zip(raw[0::2], raw[1::2]):
            if meta and meta.split()[1] == "120000":
                failures.append({"target": name, "output": "symlinks are refused in automated merges"})
    else:
        for name in changed_files:
            if (root / name).is_symlink():
                failures.append({"target": name, "output": "symlinks are refused in automated commits"})
    if failures:
        return checked, failures

    py_bin = find_bin("python3") or "python3"
    for name in sorted(set(changed_files)):
        full = root / name
        if not full.is_file():
            continue
        if name.endswith(".json"):
            checked.append(name)
            try:
                json.loads(full.read_text(encoding="utf-8"))
            except (OSError, ValueError) as e:
                failures.append({"target": name, "output": f"invalid JSON: {e}"})
        elif name.endswith(".py"):
            checked.append(name)
            r = subprocess.run([py_bin, "-m", "py_compile", str(full)], capture_output=True, text=True, timeout=30)
            if r.returncode != 0:
                failures.append({"target": name, "output": (r.stderr or r.stdout).strip()[-1000:]})

    # Check every touched mod with `herdr-app check`.
    herdr_bin = find_bin("herdr-app")
    touched_mods = sorted({n.split("/")[1] for n in changed_files if n.startswith("mods/") and n.count("/") >= 2})
    if herdr_bin:
        for mod in touched_mods:
            folder = root / "mods" / mod
            if not folder.is_dir():
                continue
            checked.append(f"mods/{mod}")
            r = subprocess.run([herdr_bin, "check", str(folder)], capture_output=True, text=True, timeout=180)
            if r.returncode != 0:
                failures.append({"target": f"mods/{mod}", "output": (r.stdout + r.stderr).strip()[-1500:]})

    # Run `tasks/` unit tests whenever `tasks/` files changed.
    if any(n.startswith("tasks/") for n in changed_files) and (root / "tasks").is_dir():
        tests = list((root / "tasks").glob("test_*.py"))
        if tests:
            checked.append("tasks/unittest")
            env = dict(os.environ, PYTHONPATH=str(root / "tasks"))
            r = subprocess.run(
                [py_bin, "-m", "unittest", "discover", "-s", str(root / "tasks"), "-p", "test_*.py"],
                capture_output=True,
                text=True,
                timeout=120,
                env=env,
            )
            if r.returncode != 0:
                failures.append({"target": "tasks/unittest", "output": (r.stdout + r.stderr).strip()[-1500:]})

    # Run `node --test` for any touched mod that ships `.test.js` files.
    node_bin = find_bin("node")
    if node_bin:
        for mod in touched_mods:
            mod_dir = root / "mods" / mod
            if not mod_dir.is_dir():
                continue
            for tf in sorted(mod_dir.glob("*.test.js")):
                rel = str(tf.relative_to(root))
                checked.append(rel)
                r = subprocess.run([node_bin, "--test", str(tf)], capture_output=True, text=True, timeout=120)
                if r.returncode != 0:
                    failures.append({"target": rel, "output": (r.stdout + r.stderr).strip()[-1500:]})

    return checked, failures


def _lock_path(repo: str | Path) -> Path:
    common = git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir", check=False).stdout.strip()
    if common and os.path.isdir(common):
        return Path(common) / "herdr-task-merge.lock"
    return Path(repo) / ".herdr-task-merge.lock"


def _push_head(repo: str | Path, head_sha: str, branch: str) -> tuple[bool, str | None]:
    if not git(repo, "remote", check=False).stdout.strip():
        return False, None
    pr = git(
        repo,
        "-c",
        "push.followTags=false",
        "push",
        "--no-verify",
        "--recurse-submodules=no",
        "origin",
        f"{head_sha}:refs/heads/{branch}",
        check=False,
    )
    if pr.returncode == 0:
        return True, None
    return False, (pr.stderr or pr.stdout).strip()[-1000:]


def commit_and_push_main(
    repo: str | Path,
    subject: str,
    body: str = "",
    *,
    expected_fingerprint: str | None = None,
    push: bool = True,
) -> dict[str, Any]:
    """Verify, commit, and push all staged/unstaged/untracked changes directly on `main`."""
    with open(_lock_path(repo), "w") as lock_file:
        fcntl.flock(lock_file, fcntl.LOCK_EX)
        current_branch = git(repo, "symbolic-ref", "-q", "--short", "HEAD", check=False).stdout.strip()
        if current_branch != "main":
            return {"committed": False, "why": f"repo is on {current_branch!r}, not 'main'"}

        info = main_diff(repo)
        if not info["dirty"]:
            return {"committed": False, "already_clean": True, "why": "working tree is already clean"}
        if expected_fingerprint and info["fingerprint"] != expected_fingerprint:
            return {"committed": False, "moved": True, "why": "working tree changed during review; retry"}

        checked, failures = run_tree_checks(repo, info["all_files"])
        if failures:
            return {
                "committed": False,
                "check_failed": True,
                "checked": checked,
                "failures": failures,
                "why": "verification checks failed",
            }

        git(repo, "add", "-A")
        if git(repo, "diff", "--cached", "--quiet", check=False).returncode == 0:
            return {"committed": False, "already_clean": True, "why": "nothing staged to commit"}

        clean_subject = " ".join(subject.strip().split()) or "Update Herdr mods and config"
        if len(clean_subject) > 72:
            clean_subject = clean_subject[:71] + "…"
        commit_args = ["commit", "-q", "-m", clean_subject]
        if body.strip():
            commit_args += ["-m", body.strip()]
        git(repo, *commit_args)
        new_head = git(repo, "rev-parse", "HEAD").stdout.strip()

        pushed, push_error = _push_head(repo, new_head, "main") if push else (False, None)
        return {
            "committed": True,
            "head": new_head,
            "checked": checked,
            "pushed": pushed,
            "push_error": push_error,
        }


def remove_worktree(repo: str | Path, worktree: str | Path | None, branch: str | None, *, force: bool = False) -> list[str]:
    problems: list[str] = []
    if worktree and os.path.isdir(worktree):
        args = ["worktree", "remove", "--force", str(worktree)] if force else ["worktree", "remove", str(worktree)]
        r = git(repo, *args, check=False)
        if r.returncode != 0:
            msg = (r.stderr or r.stdout).strip().splitlines()
            problems.append(msg[0] if msg else "worktree remove failed")
    if not problems and branch:
        r = git(repo, "branch", "-D", branch, check=False)
        if r.returncode != 0 and "not found" not in (r.stderr or "").lower():
            msg = (r.stderr or r.stdout).strip().splitlines()
            problems.append(msg[0] if msg else "branch delete failed")
    git(repo, "worktree", "prune", check=False)
    return problems


def squash_merge_branch(
    repo: str | Path,
    base_branch: str,
    branch: str,
    worktree: str | Path | None,
    subject: str,
    *,
    expected_sha: str | None = None,
    push: bool = True,
    remove_after: bool = True,
) -> dict[str, Any]:
    """Squash-merge `branch` into `base_branch` via a clean scratch worktree, checking before moving HEAD."""
    with open(_lock_path(repo), "w") as lock_file:
        fcntl.flock(lock_file, fcntl.LOCK_EX)
        head_sha = ref_sha(repo, f"refs/heads/{branch}^{{commit}}")
        if not head_sha:
            return {"merged": False, "why": f"branch {branch} not found"}
        if expected_sha and head_sha != expected_sha:
            return {"merged": False, "moved": True, "why": f"branch moved to {head_sha} (expected {expected_sha})"}
        if worktree and os.path.isdir(worktree) and git(worktree, "status", "--porcelain").stdout.strip():
            return {"merged": False, "dirty_worktree": True, "why": f"worktree has uncommitted changes ({worktree})"}

        current_branch = git(repo, "symbolic-ref", "-q", "--short", "HEAD", check=False).stdout.strip()
        if current_branch != base_branch:
            return {"merged": False, "why": f"main repo is on {current_branch!r}, not {base_branch!r}"}
        if git(repo, "status", "--porcelain", "--untracked-files=no").stdout.strip():
            return {"merged": False, "dirty_main": True, "why": "main repo has uncommitted tracked changes"}

        before = ref_sha(repo, f"refs/heads/{base_branch}^{{commit}}")
        if not before:
            return {"merged": False, "why": f"base branch {base_branch} missing"}
        if git(repo, "merge-base", "--is-ancestor", head_sha, before, check=False).returncode == 0:
            return {"merged": False, "already_in_base": True, "why": f"{branch} has no commits missing from {base_branch}"}

        trial = tempfile.mkdtemp(prefix="herdr-merge-")
        try:
            git(repo, "worktree", "add", "--detach", trial, before)
            r = git(trial, "merge", "--squash", "--ff", head_sha, check=False)
            if r.returncode != 0:
                conflicts = [
                    c for c in git(trial, "diff", "--name-only", "--diff-filter=U", check=False).stdout.splitlines() if c.strip()
                ]
                return {
                    "merged": False,
                    "conflict": True,
                    "conflicts": conflicts,
                    "why": "merge conflicts with base branch" if conflicts else "git merge failed",
                    "output": (r.stdout + r.stderr).strip()[-1500:],
                }
            if git(trial, "diff", "--cached", "--quiet", check=False).returncode == 0:
                return {"merged": False, "already_in_base": True, "why": f"{branch} produces an empty diff against {base_branch}"}

            clean_subject = " ".join(subject.strip().split()) or f"Merge {branch}"
            if len(clean_subject) > 72:
                clean_subject = clean_subject[:71] + "…"
            git(
                trial,
                "commit",
                "-q",
                "-m",
                clean_subject,
                "-m",
                f"Squashed from {branch} at {head_sha}.",
            )
            new_head = git(trial, "rev-parse", "HEAD").stdout.strip()
            changed = [
                f for f in git(trial, "diff", "--name-only", before, new_head).stdout.splitlines() if f.strip()
            ]
            checked, failures = run_tree_checks(trial, changed, before_sha=before, after_sha=new_head)
            if failures:
                return {
                    "merged": False,
                    "check_failed": True,
                    "checked": checked,
                    "failures": failures,
                    "why": "verification checks failed in scratch merge",
                }
            if ref_sha(repo, f"refs/heads/{base_branch}^{{commit}}") != before:
                return {"merged": False, "moved": True, "why": f"{base_branch} moved during checks; retry"}

            ff = git(repo, "merge", "--ff-only", "--no-overwrite-ignore", new_head, check=False)
            if ff.returncode != 0:
                return {
                    "merged": False,
                    "why": "fast-forward of base branch failed",
                    "output": (ff.stdout + ff.stderr).strip()[-1500:],
                }
        finally:
            git(repo, "worktree", "remove", "--force", trial, check=False)
            shutil.rmtree(trial, ignore_errors=True)

        pushed, push_error = _push_head(repo, new_head, base_branch) if push else (False, None)
        cleanup_problems = remove_worktree(repo, worktree, branch, force=False) if remove_after else []
        return {
            "merged": True,
            "head": new_head,
            "checked": checked,
            "pushed": pushed,
            "push_error": push_error,
            "cleaned": not cleanup_problems,
            "cleanup_problems": cleanup_problems,
        }


def default_commit_subject(files: list[str]) -> str:
    """Build a concise fallback commit subject from changed file paths."""
    areas: list[str] = []
    for f in files:
        if f.startswith("mods/") and f.count("/") >= 2:
            area = f.split("/")[1]
        elif f.startswith("tasks/"):
            area = "tasks"
        elif f.startswith("layouts/"):
            area = "layout"
        else:
            area = Path(f).name
        if area not in areas:
            areas.append(area)
    if not areas:
        return "Update Herdr config"
    if len(areas) <= 3:
        return f"Update {', '.join(areas)}"
    return f"Update {', '.join(areas[:3])} and {len(areas) - 3} more"
