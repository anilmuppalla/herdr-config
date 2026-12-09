import { View, div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { spaces, agents, panes, focused, theme, run, window, keys, exec, nextCommand, notify, checking } from "herdr";

const CURSOR = "/Applications/Cursor.app/Contents/Resources/app/bin/cursor";

function formatShortcut(keys, mac) {
  const labels = mac
    ? { control: "⌃", alt: "⌥", shift: "⇧", platform: "⌘", function: "Fn" }
    : { control: "Ctrl", alt: "Alt", shift: "⇧", platform: "Super", function: "Fn" };
  const modifier = new Map([
    ["ctrl", "control"], ["alt", "alt"], ["shift", "shift"], ["fn", "function"],
    ["cmd", "platform"], ["super", "platform"], ["win", "platform"],
    ["secondary", mac ? "platform" : "control"],
  ]);
  const keyLabels = new Map([...Object.entries(labels), ["escape", "Esc"], ["pageup", "Page Up"], ["pagedown", "Page Down"]]);
  const lowerAscii = text => text.replace(/[A-Z]/g, letter => letter.toLowerCase());

  return (keys ?? "").split(/\p{White_Space}+/u).filter(Boolean).map(stroke => {
    const parts = stroke.split("-");
    const held = new Set();
    let key;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const lower = lowerAscii(part);
      const mod = modifier.get(lower);
      if (mod) {
        held.add(mod);
      } else if (i === parts.length - 1) {
        if (/^[A-Z]$/.test(part)) held.add("shift");
        key = lower;
      } else if (parts[i + 1] === "" && stroke.endsWith("-")) {
        key = "-";
        break;
      } else if (parts[i + 1].length > 1 && parts[i + 1].startsWith(">")) {
        key = part;
        i++;
      } else {
        return stroke;
      }
    }
    // A modifier-only stroke presses the first held key in GPUI's priority order.
    if (key === undefined) {
      key = ["shift", "control", "alt", "platform", "function"].find(mod => held.has(mod));
      if (key === undefined) return stroke;
      held.delete(key);
    }
    const first = [...key][0] ?? "";
    const label = keyLabels.get(key) ?? first.toUpperCase() + key.slice(first.length);
    return [...Object.keys(labels).filter(mod => held.has(mod)).map(mod => labels[mod]), label].join(mac ? "" : " ");
  }).join(", ");
}

export default class WorkspaceStatus extends View {
  init(_props, cx) {
    if (checking()) return;
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        cx.notify(); // ends this loop if a newer build replaced this copy
        if (c === "open-in-cursor") this.openInCursor(cx);
      }
    });
  }

  openInCursor(cx) {
    const space = spaces().find(s => s.active);
    const f = focused();
    const machine = f?.pane === null && f?.terminal?.includes("/")
      ? f.terminal.split("/")[0]
      : (space?.machine ?? null);
    if (machine) {
      notify({ title: "Open in Cursor", body: `Space is on ${machine}, not this computer`, level: "info", timeout: 2500 });
      return;
    }
    const here = Boolean(f && space && f.space === space.id);
    const tabs = new Set((space?.tabs ?? []).map(t => t.id));
    const focusedPaneCwd = here && f.pane ? panes().find(p => p.pane === f.pane)?.cwd : null;
    const spacePaneCwd = panes().find(p => tabs.has(p.tab) && p.cwd)?.cwd;
    const dir = focusedPaneCwd || (here ? f.cwd : null) || spacePaneCwd || space?.folder;
    if (!dir) {
      notify({ title: "Open in Cursor", body: "No folder for this space", level: "info", timeout: 2500 });
      return;
    }
    cx.spawn(async () => {
      try {
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: dir }).catch(() => null);
        const target = top?.code === 0 && top.stdout.trim() ? top.stdout.trim() : dir;
        const r = await exec(CURSOR, [target]);
        if (r.code !== 0) notify({ title: "Could not open Cursor", body: (r.stderr || r.stdout || `exit ${r.code}`).trim(), level: "error" });
      } catch (e) {
        notify({ title: "Could not open Cursor", body: String(e), level: "error" });
      }
    });
  }

  // The palette key as actually bound, not a hardcoded one; without a
  // binding the hint stays useful ("commands") instead of lying.
  hint(t) {
    const b = keys().find((k) => k.section === "global" && k.action === "app.palette");
    const key = formatShortcut(b?.keys, window()?.platform === "macos");
    return key ? `${key}  commands` : "commands";
  }

  render() {
    const t = theme();
    const space = spaces().find(s => s.active);
    // Scope to the shown workspace: its agents only, and the focused pane's branch.
    const list = agents().filter(a => a.space === space?.id);
    const needs = list.filter(a => a.status === "blocked").length;
    const f = focused();
    const here = Boolean(f && space && f.space === space.id);
    const paneBranch = here ? panes().find(p => p.pane === f.pane)?.branch : null;
    const branch = paneBranch ?? space?.branch;
    // Folder: the focused pane's live folder, else where the space starts terminals.
    const dir = (here ? f.cwd : null) || space?.folder || "";
    // A worktree's folder repeats the space name; name its repo instead.
    const wt = dir.match(/\/([^/]+)\/\.claude\/worktrees\//) || dir.match(/\/\.herdr\/worktrees\/([^/]+)\//);
    const folder = wt?.[1] ?? (dir.replace(/\/+$/, "").split("/").pop() || "~");
    const showFolder = folder !== space?.name;
    const label = (icon, text) => h_flex().gap(6).items_center().child(svg(`mods/workspace-chrome/${icon}.svg`).size(13)).child(text);
    return h_flex().size_full().px(14).gap(16).items_center().bg(t.chrome).border_t(1).border_color(t.border).text_size(11.8).text_color(t.muted)
      .child(label(space?.machine ? "server" : "monitor", space?.machine ?? "This computer"))
      .when(Boolean(space?.name), el => el.child(label("layers", space.name)))
      .when(showFolder, el => el.child(label("folder", folder)))
      .when(Boolean(branch), el => el.child(label("branch", branch)))
      .child(h_flex().gap(6).items_center().child(div().size(6).rounded(3).bg(t.dim)).child(`${list.length} ${list.length === 1 ? "agent" : "agents"}`)
        .when(needs > 0, el => el.child(div().text_color(t.blocked).child(`· ${needs} ${needs === 1 ? "needs" : "need"} you`))))
      .child(div().flex_1())
      .child(div().id("palette").text_color(t.dim).on_click(() => run("app.palette")).child(this.hint(t)));
  }
}
