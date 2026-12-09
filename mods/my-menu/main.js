// Context menus (Herdr's items). Opened as a popup with
// props { tab: "pane" | "tab" | "space" | "global", target }.
// ↑/↓ move, Enter runs, Esc closes. An item is [label, command, args];
// a command "worktree" opens the worktree dialog instead.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { run, props, closeOverlay, openOverlay, theme, keys, window, terminals, spaces, panes, exec, shared, setShared, checking } from "herdr";

const CURSOR = "/Applications/Cursor.app/Contents/Resources/app/bin/cursor";
const OPEN_CURSOR = "my-workspace-status.open-in-cursor";

// Where a space is now: its first terminal's live folder, else where it was made.
function place(s) {
  const tabs = new Set((s.tabs ?? []).map((c) => c.id));
  return panes().find((p) => tabs.has(p.tab) && p.cwd)?.cwd || s.folder;
}

// A space's checkout: { kind: "main" | "linked", top } or null.
async function checkout(folder, on) {
  const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: folder, on });
  const common = await exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: folder, on });
  if (top.code !== 0 || common.code !== 0) return null;
  const root = top.stdout.trim();
  return { kind: common.stdout.trim() === `${root}/.git` ? "main" : "linked", top: root };
}

function paneTarget(tg) {
  const all = terminals();
  const term = all.find((t) => t.address === tg.terminal);
  const pane = panes().find((p) => p.pane === tg.pane);
  const space = pane && spaces().find((s) => (s.tabs ?? []).some((t) => t.id === pane.tab));
  const local = term ? !term.address.includes("/") : !space?.machine;
  const folder = pane?.cwd || term?.cwd || (space ? place(space) : null);
  return { all, term, pane, local, folder };
}

function tabTarget(tg) {
  const space = spaces().find((s) => s.id === tg.space);
  const pane = panes().find((p) => p.tab === tg.id && p.cwd);
  const local = !space?.machine;
  const folder = pane?.cwd || (space ? place(space) : null);
  return { space, local, folder };
}

function openInCursor({ folder, file, exact }, root) {
  if (file) {
    exec(CURSOR, folder ? [folder, file] : [file]).catch(() => {});
    return;
  }
  if (exact || root) {
    exec(CURSOR, [exact ? folder : root]).catch(() => {});
    return;
  }
  exec("sh", ["-c", 'top=$(git -C "$1" rev-parse --show-toplevel 2>/dev/null); exec "$2" "${top:-$1}"', "open-cursor", folder, CURSOR]).catch(() => {});
}

function items(p, git) {
  p = p ?? {};
  const tg = p.target ?? {};
  switch (p.tab) {
    case "pane": {
      // A kept sub-agent can go back under its parent, still running.
      const { all, term, pane, local, folder } = paneTarget(tg);
      const parent = term?.parent && all.find((t) => t.address === term.parent);
      // Once they go to the program, Shift+right-click still opens this menu.
      const toProgram = term?.labels?.["herdr.right-click"] === "program";
      // A terminal shown outside a tab (a layout terminal block, a window) has
      // no pane to split, zoom or close: its pane is the block's id.
      const inTab = Boolean(pane);
      return [
        ...(inTab
          ? [
              ["Rename", "pane.rename", { pane: tg.pane }],
              ["Split right", "pane.split", { direction: "right", pane: tg.pane }],
              ["Split down", "pane.split", { direction: "down", pane: tg.pane }],
              ["Zoom", "pane.zoom", { pane: tg.pane }],
            ]
          : []),
        ...(local && folder ? [["Open in Cursor", OPEN_CURSOR, { folder }]] : []),
        ...(term
          ? [
              toProgram
                ? ["Use Herdr right-click menu", "terminal.right_click", { terminal: term.address, to: "menu" }]
                : ["Send right-clicks to pane", "terminal.right_click", { terminal: term.address, to: "program" }],
            ]
          : []),
        ...(parent ? [[`Send back to ${parent.name || parent.address}`, "terminal.park", { terminal: term.address }]] : []),
        ...(inTab ? [["Close pane", "pane.close", { pane: tg.pane }]] : []),
      ];
    }
    case "tab": {
      const { local, folder } = tabTarget(tg);
      return [
        ["Rename", "tab.rename", { id: tg.id }],
        ["New tab", "tab.new", { space: tg.space }],
        ...(local && folder ? [["Open in Cursor", OPEN_CURSOR, { folder }]] : []),
        ["Close", "tab.close", { id: tg.id }],
      ];
    }
    case "file": {
      const list = [];
      if (tg.dir && tg.path && tg.path !== tg.root) {
        list.push(["Open folder in Cursor", OPEN_CURSOR, { folder: tg.path, exact: true, subfolder: true }]);
      } else if (!tg.dir && tg.path) {
        list.push(["Open file in Cursor", OPEN_CURSOR, { folder: tg.root, file: tg.path, exact: true }]);
      }
      if (tg.root) {
        list.push(["Open worktree in Cursor", OPEN_CURSOR, { folder: tg.root, exact: true }]);
      }
      return list;
    }
    case "space": {
      const space = spaces().find((s) => s.id === tg.id);
      const folder = space && place(space);
      const pinned = (shared("space.pinned") ?? []).includes(tg.id);
      return [
        ["Rename", "space.rename", { id: tg.id }],
        [pinned ? "Unpin" : "Pin", "space.pin", { id: tg.id }],
        ...(folder && !space.machine ? [["Open in Cursor", OPEN_CURSOR, { folder }]] : []),
        ...(git === "linked" ? [["Remove worktree", "worktree", { space: tg.id, action: "remove" }]] : []),
        // Pinned or not; Herdr asks first, and spaces-pr drops the pin once it's gone.
        ["Delete space", "space.close", { id: tg.id }],
      ];
    }
    default:
      return [
        ["New space", "space.new", {}],
        ["Keybinds", "app.help", {}],
        ["Theme: graphite", "app.theme", { name: "graphite" }],
        ["Theme: ink", "app.theme", { name: "ink" }],
        ["Theme: moss", "app.theme", { name: "moss" }],
        ["Theme: atom one dark", "app.theme", { name: "atom-one-dark" }],
      ];
  }
}

function menuIcon(command, args) {
  if (command === OPEN_CURSOR) return "icons/cursor.svg";
  const name = command.endsWith(".close") ? "x" : command.endsWith(".rename") ? "square-pen" : command.endsWith(".new") ? "plus" : command === "worktree" ? "git-branch" : command === "space.pin" ? "pin" : command === "app.help" ? "terminal" : command === "app.theme" ? "settings" : command === "pane.split" ? (args?.direction === "down" ? "panel-bottom" : "panel-right") : command === "pane.zoom" ? "square" : "terminal";
  return `mods/workspace-chrome/${name}.svg`;
}

const HOME = "my-space-home"; // a pinned space's Home tab (spaces-pr keeps one)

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

// The key bound to a command, for the hint on the right.
function shortcut(name, args) {
  if (name === OPEN_CURSOR && (args?.file || args?.subfolder)) return "";
  // `pane.split:right` binds pane.split with { direction: "right" }.
  const value = args && Object.values(args)[0];
  const k = keys().find((b) => b.section === "global" && (b.action === name || b.action === `${name}:${value}`));
  return formatShortcut(k?.keys, window()?.platform === "macos");
}

export default class Menu extends View {
  init(_props, cx) {
    this.at = 0;
    this.git = null;
    this.root = null;
    this.handle = cx.focus_handle();
    this.handle.focus();
    if (checking()) return;
    const p = props();
    if (p?.tab === "space") {
      const space = spaces().find((s) => s.id === p.target?.id);
      const folder = space && place(space);
      if (folder)
        cx.spawn(async (cx) => {
          const info = await checkout(folder, space.machine).catch(() => null);
          this.git = info?.kind ?? null;
          this.root = info?.top ?? null;
          cx.notify();
        });
    } else if (p?.tab === "pane") {
      const { local, folder } = paneTarget(p.target ?? {});
      if (local && folder)
        cx.spawn(async () => {
          const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: folder }).catch(() => null);
          if (top?.code === 0 && top.stdout.trim()) this.root = top.stdout.trim();
        });
    } else if (p?.tab === "tab") {
      const { local, folder } = tabTarget(p.target ?? {});
      if (local && folder)
        cx.spawn(async () => {
          const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: folder }).catch(() => null);
          if (top?.code === 0 && top.stdout.trim()) this.root = top.stdout.trim();
        });
    }
  }

  choose(i, cx) {
    const it = items(props(), this.git)[i];
    if (!it) return;
    if (it[1] === OPEN_CURSOR) {
      openInCursor(it[2], this.root);
      closeOverlay(props()?.overlay);
      return;
    }
    closeOverlay(props()?.overlay);
    const pinned = shared("space.pinned") ?? [];
    if (it[1] === "space.pin") {
      const id = it[2].id;
      const tabs = spaces().find((s) => s.id === id)?.tabs ?? [];
      const own = panes().filter((p) => tabs.some((t) => t.id === p.tab));
      const homes = own.filter((p) => p.mod === HOME);
      if (pinned.includes(id)) {
        setShared("space.pinned", pinned.filter((x) => x !== id));
        // Only Home panes go, and only while another pane keeps the space open.
        if (own.length > homes.length) for (const h of homes) run("pane.close", { pane: h.pane });
      } else {
        setShared("space.pinned", [...pinned, id]);
        if (!homes.length) run("tab.new", { space: id, name: "Home", mod: HOME, props: { space: id }, focus: false });
      }
    } else if (it[1] === "worktree") openOverlay({ mod: "claude-worktree", kind: "dialog", ...(it[2].action === "open" ? { width: 560, height: 480 } : { width: 440, height: 320 }), props: it[2] });
    else run(it[1], it[2]);
  }

  render(cx) {
    const t = theme();
    const list = items(props(), this.git);
    return v_flex()
      .id("menu")
      .track_focus(this.handle)
      .w_full()
      .min_h(0)
      .p(5)
      .bg(t.popover)
      .text_size(12.8)
      .on_key_down((e, cx) => {
        if (e.key === "down") this.at = (this.at + 1) % list.length;
        else if (e.key === "up") this.at = (this.at + list.length - 1) % list.length;
        else if (e.key === "enter") this.choose(this.at, cx);
        else if (e.key === "escape") closeOverlay(props().overlay);
        else return;
        cx.notify();
      })
      .children(
        list.map((it, i) =>
          v_flex()
            .when(i > 0 && (it[1].endsWith(".close") || it[1] === "app.help" || (it[1] === "app.theme" && list[i - 1][1] !== "app.theme")), el => el.child(div().mx(7).my(4).h(1).bg(t.border)))
            .child(h_flex()
            .id(`mi-${i}`)
            .h(31)
            .px(8)
            .gap(9)
            .rounded(7)
            .items_center()
            .justify_between()
            .text_color(t.foreground)
            .when(i === this.at, (el) => el.bg(t.selected))
            .hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => this.choose(i, cx))
            .child(svg(menuIcon(it[1], it[2])).size(14).flex_none().text_color(t.muted))
            .child(div().flex_1().child(it[0]))
            .child(div().text_size(11).text_color(t.dim).child(shortcut(it[1], it[2])))),
        ),
      );
  }
}
