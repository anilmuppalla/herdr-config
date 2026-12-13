"""`herdr-task settle`: T3Code's settle rules, run by the daemon so they hold while Herdr is closed.

A thread is a Herdr tab: the core terminals labeled herdr.tab=<id>. It is settled when every one of
them carries herdr.settled=<ms>. The state lives in herdr-core, so every Herdr window, the sidebar
(mods/my-threads) and this job agree, and it survives restarts.

  - A tab with an agent and no agent activity for 7 days settles, unless an agent is working,
    blocked, or finished unseen, or another program runs in it. Shell-only tabs never do: core has
    no activity time for them.
  - Any agent status change after settling un-settles it ("any new message reactivates it").
  - Un-settling restarts the 7 days (herdr.unsettled=<ms>), so an old thread doesn't settle again
    on the next scan.
  - A tab only partly labeled (a terminal joined it) is active: its stray labels go.
"""

from __future__ import annotations

import json
import subprocess
import time
from typing import Any, Callable

SETTLED = "herdr.settled"
UNSETTLED = "herdr.unsettled"  # when someone un-settled it: the 7 quiet days count from here
AUTO_SETTLE_MS = 7 * 86_400_000
SHELLS = {"zsh", "bash", "fish", "sh", "dash", "ksh", "tcsh", "csh", "nu", "xonsh", "pwsh", "login"}


def _ms(value: Any) -> int | None:
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def _state(t: dict[str, Any]) -> str | None:
    return (t.get("status") or {}).get("state")


def _needs_look(t: dict[str, Any]) -> bool:
    """Working, waiting on you, or finished with a turn nobody has looked at yet."""
    state = _state(t)
    if state in ("working", "blocked"):
        return True
    return state == "done" and str((t.get("labels") or {}).get("herdr.seen")) != str(t.get("turn"))


def _busy(t: dict[str, Any]) -> bool:
    """Runs a program other than a shell or an agent (a dev server, a build)."""
    return not t.get("reported") and ((t.get("foreground") or {}).get("name") or "") not in SHELLS


def plan(terminals: list[dict[str, Any]], now: int) -> list[tuple[str, str]]:
    """The label writes (address, value; "" removes) that bring each tab in line with the rules."""
    tabs: dict[tuple[str, str], list[dict[str, Any]]] = {}
    for t in terminals:
        tab = (t.get("labels") or {}).get("herdr.tab")
        if tab and t.get("state", "live") == "live":
            # Tab ids are local to a machine: devbox/t1 and t1 can carry the same one.
            machine = t["address"].rsplit("/", 1)[0] if "/" in t["address"] else ""
            tabs.setdefault((machine, tab), []).append(t)
    writes: list[tuple[str, str]] = []
    for ts in tabs.values():
        marks = [_ms((t.get("labels") or {}).get(SETTLED)) for t in ts]
        agents = [t for t in ts if t.get("reported")]
        if all(m is not None for m in marks):
            since = max(m for m in marks if m is not None)
            if any((_ms(t.get("status_ms")) or 0) > since for t in agents):
                writes += [(t["address"], "") for t in ts]
            continue
        if any(m is not None for m in marks):
            writes += [(t["address"], "") for t, m in zip(ts, marks) if m is not None]
            continue
        if not agents or any(_needs_look(t) or _busy(t) for t in ts):
            continue
        last = max([_ms(t.get("status_ms")) or 0 for t in agents] + [_ms((t.get("labels") or {}).get(UNSETTLED)) or 0 for t in ts])
        if last and now - last >= AUTO_SETTLE_MS:
            writes += [(t["address"], str(now)) for t in ts]
    return writes


def run(list_terminals: Callable[[], list[dict[str, Any]]], label: Callable[[str, str], None], now: int | None = None) -> dict[str, list[str]]:
    now = int(time.time() * 1000) if now is None else now
    out: dict[str, list[str]] = {"settled": [], "unsettled": []}
    for address, value in plan(list_terminals(), now):
        label(address, value)
        out["settled" if value else "unsettled"].append(address)
    return out


# ---- hc ---------------------------------------------------------------------------------


def _hc(*args: str, timeout: int = 15) -> subprocess.CompletedProcess[str]:
    from herdr_tasks import find_hc

    return subprocess.run([find_hc(), *args], capture_output=True, text=True, timeout=timeout)


def hc_terminals() -> list[dict[str, Any]]:
    """Every live terminal on this machine's core, in full (`hc ls` leaves out labels and times)."""
    from herdr_tasks import hc_get, hc_ls

    full = []
    for brief in hc_ls():
        t = hc_get(brief.get("address", ""))
        if t:
            full.append(t)
    return full


def hc_label(address: str, value: str) -> None:
    r = _hc("label", address, f"{SETTLED}={value}")
    if r.returncode != 0:
        raise RuntimeError((r.stderr or r.stdout).strip() or f"hc label {address} failed")


def main_run() -> dict[str, list[str]]:
    return run(hc_terminals, hc_label)


if __name__ == "__main__":
    print(json.dumps(main_run()))
