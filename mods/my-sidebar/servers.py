"""Detect live background TCP servers running under each local Herdr terminal.

Usage: python3 -I servers.py
Prints JSON mapping terminal address -> list of servers:
  {
    "t1f4": [{"port": 5187, "name": "vite", "pid": 214, "ports": [5187, 9232]}],
    "t1dt": [
      {"port": 5173, "name": "vite", "pid": 48630, "ports": [5173, 9230]},
      {"port": 5179, "name": "hc-bridge.mjs", "pid": 53933, "ports": [5179]}
    ]
  }
"""

from __future__ import annotations  # Herdr may run macOS's Python 3.9

import json
import os
import re
import shlex
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from typing import Any

EPHEMERAL_MIN = 49152
INSPECTOR_PORTS = set(range(9229, 9240))
PORT_ARG_RE = re.compile(r"(?:--port|-p|PORT=)[=\s]?(\d{2,5})\b")
AGENT_COMM_RE = re.compile(r"^(?:claude|codex|cursor-agent|\d+\.\d+\.\d+)$", re.I)
CLAUDE_TASK_FD_RE = re.compile(r"/([0-9a-f-]{8,})/tasks/[^/]+\.output$")
INTERPRETERS = {"node", "python", "python3", "ruby", "bun", "deno", "tsx", "ts-node", "sh", "zsh", "bash", "env"}


def run_cmd(argv: list[str], timeout: float = 8.0) -> str:
    try:
        r = subprocess.run(argv, capture_output=True, text=True, timeout=timeout)
        return r.stdout if r.returncode == 0 else ""
    except (OSError, subprocess.SubprocessError):
        return ""


def parse_ps(output: str) -> dict[int, dict[str, Any]]:
    procs: dict[int, dict[str, Any]] = {}
    for line in output.splitlines():
        parts = line.strip().split(None, 3)
        if len(parts) < 3:
            continue
        try:
            pid = int(parts[0])
            ppid = int(parts[1])
        except ValueError:
            continue
        comm = parts[2]
        args = parts[3] if len(parts) > 3 else comm
        procs[pid] = {"pid": pid, "ppid": ppid, "comm": comm, "args": args}
    return procs


def parse_lsof_listeners(output: str) -> list[dict[str, Any]]:
    listeners: list[dict[str, Any]] = []
    cur: dict[str, Any] | None = None
    for line in output.splitlines():
        if not line:
            continue
        k, v = line[0], line[1:]
        if k == "p":
            if cur and cur["ports"]:
                listeners.append(cur)
            try:
                cur = {"pid": int(v), "cmd": "", "ports": []}
            except ValueError:
                cur = None
        elif cur is None:
            continue
        elif k == "c":
            cur["cmd"] = v
        elif k == "n":
            m = re.search(r":(\d+)$", v)
            if m:
                port = int(m.group(1))
                if port not in cur["ports"]:
                    cur["ports"].append(port)
    if cur and cur["ports"]:
        listeners.append(cur)
    return listeners


def parse_lsof_fds(output: str) -> dict[int, list[str]]:
    fds: dict[int, list[str]] = {}
    cur_pid: int | None = None
    for line in output.splitlines():
        if not line:
            continue
        k, v = line[0], line[1:]
        if k == "p":
            try:
                cur_pid = int(v)
            except ValueError:
                cur_pid = None
        elif k == "n" and cur_pid is not None:
            fds.setdefault(cur_pid, []).append(v)
    return fds


def is_agent_process(cmd: str, comm: str, args: str) -> bool:
    for token in (cmd, os.path.basename(comm)):
        if token and AGENT_COMM_RE.match(token):
            return True
    if "cursor-agent" in args:
        return True
    return False


def server_label(cmd: str, comm: str, args: str) -> str:
    try:
        tokens = shlex.split(args)
    except ValueError:
        tokens = args.split()
    if not tokens:
        return cmd or os.path.basename(comm) or "server"
    first = os.path.basename(tokens[0])
    if first.lower() in INTERPRETERS or re.match(r"^python3\.\d+$", first.lower()):
        i = 1
        while i < len(tokens):
            tok = tokens[i]
            if tok == "-m" and i + 1 < len(tokens):
                return tokens[i + 1]
            if tok.startswith("-"):
                i += 1
                continue
            name = os.path.basename(tok)
            if name in ("vite.js", "vite"):
                return "vite"
            if name in ("next", "next-server"):
                return "next"
            return name
    return first or cmd or "server"


def pick_primary_port(ports: list[int], args: str) -> int:
    explicit = {int(m.group(1)) for m in PORT_ARG_RE.finditer(args)}
    non_ephemeral = [p for p in ports if p < EPHEMERAL_MIN]
    app_ports = [p for p in non_ephemeral if p not in INSPECTOR_PORTS]

    def rank(p: int) -> tuple[int, int]:
        if p in explicit:
            return (0, p)
        if p in app_ports:
            return (1, p)
        if p in non_ephemeral:
            return (2, p)
        return (3, p)

    return min(ports, key=rank)


def match_servers(
    terms: dict[str, dict[str, Any]],
    procs: dict[int, dict[str, Any]],
    listeners: list[dict[str, Any]],
    detached_fds: dict[int, list[str]] | None = None,
) -> dict[str, list[dict[str, Any]]]:
    term_by_pid: dict[int, str] = {}
    session_to_term: dict[str, str] = {}
    excluded_pids: set[int] = set()

    for addr, info in terms.items():
        pid = info.get("pid")
        if isinstance(pid, int):
            term_by_pid[pid] = addr
            excluded_pids.add(pid)
        fg = info.get("foreground") or {}
        fg_pid = fg.get("pid")
        is_agent_term = bool(info.get("status") or info.get("reported"))
        if is_agent_term and isinstance(fg_pid, int):
            excluded_pids.add(fg_pid)
        sess = (info.get("labels") or {}).get("claude.session")
        if isinstance(sess, str) and sess:
            session_to_term[sess] = addr

    def ancestor_chain(pid: int) -> list[int]:
        chain: list[int] = []
        cur = pid
        seen: set[int] = set()
        while cur and cur not in seen and cur in procs:
            seen.add(cur)
            chain.append(cur)
            cur = procs[cur]["ppid"]
        return chain

    matched_by_pid: dict[int, tuple[str, dict[str, Any]]] = {}
    for item in listeners:
        pid = item["pid"]
        if pid in excluded_pids:
            continue
        p = procs.get(pid)
        comm = p["comm"] if p else item.get("cmd", "")
        args = p["args"] if p else item.get("cmd", "")
        if is_agent_process(item.get("cmd", ""), comm, args):
            continue

        owner: str | None = None
        for anc in ancestor_chain(pid):
            if anc in term_by_pid:
                owner = term_by_pid[anc]
                break

        if owner is None and detached_fds and pid in detached_fds:
            for path in detached_fds[pid]:
                m = CLAUDE_TASK_FD_RE.search(path)
                if m and m.group(1) in session_to_term:
                    owner = session_to_term[m.group(1)]
                    break

        if owner is not None:
            matched_by_pid[pid] = (owner, item)

    # Collapse child listeners whose ancestor is already a matched listener for the same terminal
    # (e.g. workerd spawned by vite).
    result: dict[str, list[dict[str, Any]]] = {}
    for pid, (owner, item) in matched_by_pid.items():
        ancestors = ancestor_chain(pid)[1:]
        if any(a in matched_by_pid and matched_by_pid[a][0] == owner for a in ancestors):
            continue
        p = procs.get(pid)
        comm = p["comm"] if p else item.get("cmd", "")
        args = p["args"] if p else item.get("cmd", "")
        primary = pick_primary_port(item["ports"], args)
        non_eph = sorted(pt for pt in item["ports"] if pt < EPHEMERAL_MIN)
        entry = {
            "port": primary,
            "name": server_label(item.get("cmd", ""), comm, args),
            "pid": pid,
            "ports": non_eph or sorted(item["ports"]),
        }
        result.setdefault(owner, []).append(entry)

    # Deduplicate by primary port per terminal and sort by port.
    for owner in list(result):
        seen_ports: set[int] = set()
        unique: list[dict[str, Any]] = []
        for entry in sorted(result[owner], key=lambda x: (x["port"], x["pid"])):
            if entry["port"] in seen_ports:
                continue
            seen_ports.add(entry["port"])
            unique.append(entry)
        result[owner] = unique
    return result


def scan() -> dict[str, list[dict[str, Any]]]:
    with ThreadPoolExecutor(max_workers=3) as ex:
        f_ls = ex.submit(run_cmd, ["hc", "ls", "--json"])
        f_ps = ex.submit(run_cmd, ["ps", "-eo", "pid=,ppid=,comm=,args="])
        f_lsof = ex.submit(run_cmd, ["lsof", "-nP", "-iTCP", "-sTCP:LISTEN", "-F", "pcn"])
        ls_raw = f_ls.result()
        ps_raw = f_ps.result()
        lsof_raw = f_lsof.result()

    listeners = parse_lsof_listeners(lsof_raw)
    if not listeners or not ls_raw:
        return {}
    try:
        ls_data = json.loads(ls_raw)
    except ValueError:
        return {}

    addrs = [
        t["address"]
        for t in ls_data.get("terminals", [])
        if t.get("state") == "live" and isinstance(t.get("address"), str) and "/" not in t["address"]
    ]
    if not addrs:
        return {}

    def get_term(addr: str) -> tuple[str, dict[str, Any] | None]:
        out = run_cmd(["hc", "get", addr, "--json"])
        if not out:
            return addr, None
        try:
            return addr, json.loads(out)
        except ValueError:
            return addr, None

    terms: dict[str, dict[str, Any]] = {}
    with ThreadPoolExecutor(max_workers=8) as ex:
        for addr, info in ex.map(get_term, addrs):
            if info:
                terms[addr] = info

    procs = parse_ps(ps_raw)

    # Check stdio fds only for reparented (ppid == 1) listeners when live Claude sessions exist.
    has_sessions = any((info.get("labels") or {}).get("claude.session") for info in terms.values())
    detached_pids = [
        item["pid"]
        for item in listeners
        if procs.get(item["pid"], {}).get("ppid") == 1
        and not is_agent_process(
            item.get("cmd", ""),
            procs.get(item["pid"], {}).get("comm", ""),
            procs.get(item["pid"], {}).get("args", ""),
        )
    ]
    detached_fds: dict[int, list[str]] | None = None
    if has_sessions and detached_pids:
        pid_arg = ",".join(str(p) for p in detached_pids)
        detached_fds = parse_lsof_fds(run_cmd(["lsof", "-a", "-p", pid_arg, "-d", "1,2", "-Fn"]))

    return match_servers(terms, procs, listeners, detached_fds)


def main() -> None:
    print(json.dumps(scan()))


if __name__ == "__main__":
    main()
