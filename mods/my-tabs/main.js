import { View, div, svg, image } from "gpui-kit";
import { h_flex, v_flex, ScrollHandle } from "gpui-base";
import { spaces, panes, run, openOverlay, theme, window, shared, setShared, layout, settings, terminals, props, nextCommand, checking, focused, exec } from "herdr";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// An unnamed tab (or one named after its program) shows its session name: the title
// the Claude hook keeps fresh (claude.title label), else the terminal's own title when
// it says more than the program name or a folder. Works for agents that don't report
// OSC 7501 status (such as cursor-agent) as well as Claude and Codex.
function sessionName(pane, titles) {
  if (!pane?.terminal || pane.program?.shell) return null;
  const fresh = titles.get(pane.terminal);
  if (fresh) return fresh;
  const raw = pane.title ?? "", live = raw.replace(/^[^\p{L}\p{N}]+/u, "").trim();
  const path = /^[~/]|^[A-Za-z]:\\/.test(raw.replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = live
    && live !== pane.terminal
    && live !== pane.program?.name
    && !path
    && !/^[\w.-]+@[\w.-]+(:|$)/.test(live) // a shell's "user@host: ~/dir"
    && live.toLowerCase() !== pane.program?.key;
  return telling ? live : null;
}

// The right sidebar ("panel") holds "panel-head", a copy of this mod with part
// "panel-head" that draws the panel buttons, above the "panel-body" stack. Closed, the
// body hides and the sidebar folds to a card about the shown space: its machine, Open in
// Cursor, its branch, PRs and uncommitted changes, and a row per panel. Open or closed,
// and which panel shows, is the same in every space. The open width is shared state: the
// tab bar and panel-head copies each have their own localStorage.
const CLOSED_PX = 300;
const CURSOR = "/Applications/Cursor.app/Contents/Resources/app/bin/cursor";

// The folder and branch the card describes, as the status bar picks them: the focused
// pane's in this space, else the space's own.
function cardTarget() {
  const space = spaces().find(s => s.active), f = focused();
  const pane = f && space && f.space === space.id ? panes().find(p => p.pane === f.pane) : null;
  return { space, dir: pane?.cwd || space?.folder || null, branch: pane?.branch ?? space?.branch ?? null };
}

function panelItems() {
  const enabled = shared("workspace.panels") ?? ["files", "changes"];
  return [
    enabled.includes("files") && { id: "files", label: "Files", icon: "mods/files/file.svg" },
    enabled.includes("changes") && { id: "changes", label: "Changes", icon: "mods/changes/changes.svg" },
    { id: "prs", label: "PRs", icon: "mods/my-prs/prs.svg" },
    { id: "sources", label: "Sources", icon: "mods/my-sources/link.svg" },
    { id: "schedules", label: "Schedules", icon: "mods/my-schedules/clock.svg" },
    { id: "notes", label: "Notes", icon: "mods/my-notes/notes.svg" },
  ].filter(Boolean);
}

function openPanel(child) {
  run("layout.select", { stack: "panel-body", child });
  if (!find(layout(), "panel-body")?.hidden) return;
  run("layout.show", { id: "panel-body" });
  run("layout.resize", { id: "panel", px: Number(shared("panel.width")) || 368 });
  run("layout.resize", { id: "panel-head", px: 30 });
}

function closePanel() {
  const root = layout();
  if (find(root, "panel-body")?.hidden) return;
  const px = find(root, "panel")?.size?.px;
  if (px) setShared("panel.width", px);
  run("layout.hide", { id: "panel-body" });
  run("layout.resize", { id: "panel", px: CLOSED_PX });
  run("layout.resize", { id: "panel-head", weight: 1 });
}

export default class Tabs extends View {
  init(_props, cx) {
    this.pressed = null;
    this.scroll = ScrollHandle.new();
    this.headScroll = ScrollHandle.new();
    this.diff = null; // { dir, files, add, del } for the card's Changes row
    if (!checking() && props()?.part === "panel-head") {
      // A panel closed to the old 44px rail widens to the card.
      const root = layout();
      if (find(root, "panel-body")?.hidden && (find(root, "panel")?.size?.px ?? 0) < CLOSED_PX) run("layout.resize", { id: "panel", px: CLOSED_PX });
      cx.timer.every(4000, (cx) => this.refreshDiff(cx));
      this.refreshDiff(cx);
    }
    // my-tabs.new-tab (cmd-t): a terminal tab in the space's own folder. Plain tab.new starts
    // where the focused pane is, which may be an agent's worktree. Only the tab bar copy listens.
    if (checking() || props()?.part) return;
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        cx.notify(); // ends this loop if a newer build replaced this copy
        if (c === "new-tab") {
          const space = spaces().find((s) => s.active);
          run("tab.new", { space: space?.id, ...(space?.folder ? { folder: space.folder } : {}) });
        }
      }
    });
  }

  // The card folder's uncommitted files (untracked too) and lines added and removed since
  // HEAD, while the card shows.
  refreshDiff(cx) {
    if (!find(layout(), "panel-body")?.hidden || window()?.visible === false) return;
    const { space, dir } = cardTarget();
    if (!dir || this.diffPending) return;
    this.diffPending = true;
    const on = space.machine, key = `${on ?? ""}:${dir}`;
    cx.spawn(async (cx) => {
      const status = await exec("git", ["status", "--porcelain"], { cwd: dir, on }).catch(() => null);
      const stat = status?.code === 0 ? await exec("git", ["diff", "HEAD", "--shortstat"], { cwd: dir, on }).catch(() => null) : null;
      this.diffPending = false;
      const n = (re) => Number(stat?.stdout.match(re)?.[1] ?? 0);
      this.diff = status?.code === 0
        ? { key, files: status.stdout.split("\n").filter(Boolean).length, add: n(/(\d+) insertions?/), del: n(/(\d+) deletions?/) }
        : { key, none: true };
      cx.notify();
    });
  }

  // The closed panel: a card like a project's quick menu. Every row opens what it names.
  renderCard(cx) {
    const t = theme(), list = panelItems();
    const { space, dir, branch } = cardTarget();
    const key = `${space?.machine ?? ""}:${dir}`;
    if (dir && this.diff?.key !== key) this.refreshDiff(cx);
    const diff = this.diff?.key === key && !this.diff.none ? this.diff : null;
    const stop = (_e, cx) => cx.stop_propagation();
    const icon = (path, tint = true) => (tint ? svg(path).text_color(t.muted) : image(path)).size(16).flex_none();
    const row = (id, lead, label, action, trail) => h_flex().id(id).h(34).px(10).gap(10).items_center().rounded(8)
      .text_size(13).text_color(t.foreground).hover(s => s.bg(t.hover))
      .on_mouse_down("left", stop).on_click(action)
      .child(lead).child(label).child(div().flex_1()).when(Boolean(trail), el => el.child(trail));
    const chevron = () => svg("mods/my-workspace-chrome/chevron-down.svg").size(14).flex_none().text_color(t.dim);
    const has = (id) => list.some(p => p.id === id);
    const section = (rows) => v_flex().p(6).gap(1).children(rows.filter(Boolean));
    const machine = space?.machine;
    const top = section([
      row("card-machine", icon(machine ? "mods/my-workspace-chrome/server.svg" : "mods/my-workspace-chrome/monitor.svg"), div().truncate().child(machine ?? "This computer"),
        () => openPanel(has("files") ? "files" : list[0]?.id),
        has("files") && div().id("card-files").size(24).flex().items_center().justify_center().rounded(6).hover(s => s.bg(t.selected))
          .tooltip("Files").on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); openPanel("files"); })
          .child(svg("mods/my-workspace-chrome/folder.svg").size(16).text_color(t.muted))),
      !machine && dir && row("card-cursor", icon("icons/cursor.svg"), "Open in Cursor",
        () => exec("sh", ["-c", 'top=$(git -C "$1" rev-parse --show-toplevel 2>/dev/null); exec "$2" "${top:-$1}"', "open-cursor", dir, CURSOR]).catch(() => {})),
    ]);
    const git = section([
      branch && row("card-branch", icon("mods/my-workspace-chrome/git-branch.svg"), div().truncate().child(branch),
        () => openOverlay({ mod: "worktree", kind: "dialog", width: 460, props: { space: space.id, folder: dir, action: "open" } }), chevron()),
      row("card-prs", icon("mods/my-prs/prs.svg"), "Pull requests", () => openPanel("prs")),
      has("changes") && row("card-changes", icon("mods/my-changes/changes.svg"),
        h_flex().gap(8).items_center().min_w(0).child("Changes").when(Boolean(diff?.files), el => el.child(div().text_color(t.muted).child("Uncommitted"))),
        () => openPanel("changes"),
        diff && h_flex().gap(6).text_color(t.muted).child(`+${diff.add}`).child(`−${diff.del}`)),
    ]);
    const more = section([
      row("card-sources", icon("mods/my-sources/link.svg"), "Sources", () => openPanel("sources")),
      row("card-schedules", icon("mods/my-schedules/clock.svg"), "Schedules", () => openPanel("schedules")),
      row("card-notes", icon("mods/my-notes/notes.svg"), "Notes", () => openPanel("notes")),
    ]);
    const card = v_flex().flex_none().rounded(14).border(1).border_color(t.border).bg(t.background)
      .child(top).child(div().h(1).bg(t.border)).child(git).child(div().h(1).bg(t.border)).child(more);
    return v_flex().id("panel-card").size_full().bg(t.chrome).overflow_y_scrollbar().child(card);
  }

  // The panel buttons at the top of the right sidebar, when it is open.
  renderHead(cx) {
    const t = theme(), body = find(layout(), "panel-body");
    const open = Boolean(body && !body.hidden);
    if (!open) return this.renderCard(cx);
    const item = ({ id, label, icon }) => {
      const on = body.active === id;
      return h_flex().id(`panel-${id}`).h(26).px(8).gap(5).flex_none().items_center().justify_center().rounded(6)
        .text_size(12).bg(on ? t.selected : t.chrome).text_color(on ? t.foreground : t.muted)
        .hover(s => s.bg(t.hover)).tooltip(label)
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click(() => on ? closePanel() : openPanel(id))
        .child(svg(icon).size(14)).child(label);
    };
    const list = panelItems();
    // Like the left sidebar's button: folds the panel to its card.
    const toggle = div().id("panel-toggle").size(26).flex_none().flex().items_center().justify_center().rounded(6)
      .text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)).tooltip("Close panel")
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click(() => closePanel())
      .child(svg("mods/my-tabs/panel.svg").size(15));
    const items = [toggle, ...list.map(item)];
    // A narrow panel scrolls its buttons; the shown one is kept in view on resize.
    const active = list.findIndex(p => p.id === body.active);
    return h_flex().id("panel-head-scroll").size_full().min_w(0).gap(3).items_center().bg(t.chrome)
      .overflow_x_scrollbar().track_scroll(this.headScroll).children(items)
      .on_size_change((_size, cx) => { if (active >= 0) { this.headScroll.scroll_to_item(active); cx.notify(); } });
  }

  // Herdr selects the tab to the right when the selected tab closes: select the one that
  // was on its left instead (the new first tab if it was first).
  selectLeftOnClose(space, shown) {
    const last = this.lastTabs;
    this.lastTabs = space && { space: space.id, ids: shown.map(tab => tab.id), selected: shown.find(tab => tab.active)?.id };
    if (!last || !space || last.space !== space.id || !last.selected || space.tabs.some(tab => tab.id === last.selected)) return;
    const open = new Set(shown.map(tab => tab.id));
    const left = last.ids.slice(0, last.ids.indexOf(last.selected)).reverse().find(id => open.has(id)) ?? shown[0]?.id;
    if (left && left !== this.lastTabs.selected) run("tab.select", { id: left });
  }

  render(cx) {
    if (props()?.part === "panel-head") return this.renderHead(cx);
    const t = theme();
    const space = spaces().find(p => p.active);
    // Settled tabs are put away: a pinned space's Home while other tabs are open.
    const shown = (space?.tabs ?? []).filter(tab => !tab.settled);
    this.selectLeftOnClose(space, shown);
    const active = shown.findIndex(tab => tab.active);
    const selected = shown[active]?.id;
    if (selected !== this.selected || active !== this.selectedIndex) {
      this.selected = selected;
      this.selectedIndex = active;
      if (active >= 0) this.scroll.scroll_to_item(active);
    }
    const stop = (_e, cx) => cx.stop_propagation();
    const button = (id, label, action) => div().id(id).size(26).flex_none().flex().items_center().justify_center().rounded(6).text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", stop).on_click(action).child(label);
    const allPanes = panes(), titles = new Map(terminals().map(x => [x.address, x.labels?.["claude.title"]]));
    const item = (c, i) => {
      const lead = allPanes.find(p => p.tab === c.id && p.program?.agent)
        ?? allPanes.find(p => p.tab === c.id && p.terminal && !p.program?.shell)
        ?? allPanes.find(p => p.tab === c.id);
      const program = lead?.program;
      const autoNamed = !c.named || c.name === program?.name || c.name === "Cursor";
      const name = autoNamed ? sessionName(lead, titles) ?? c.name : c.name;
      return h_flex().id(`tab-${c.id}`).h(29).px(10).gap(7).rounded(7).items_center().flex_none().text_size(12.8)
        // A rename or status dot on this or an earlier tab can push the active one out.
        .when(i <= active, el => el.on_size_change((_size, cx) => { this.scroll.scroll_to_item(active); cx.notify(); }))
        .border(1).border_color(c.active ? t.accent : t.chrome).bg(c.active ? t.selected : t.chrome).text_color(c.active ? t.foreground : t.muted)
        .hover(s => s.bg(t.hover))
        .on_mouse_down("left", (e, cx) => { cx.stop_propagation(); this.pressed = i; if (e.click_count === 2) run("tab.rename", { id: c.id }); })
        .on_mouse_up("left", () => {
          const from = this.pressed; this.pressed = null;
          if (from !== null && from !== i) run("tab.move", { id: shown[from].id, index: space.tabs.findIndex(x => x.id === c.id) + 1 });
          else run("tab.select", { id: c.id });
        })
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "my-menu", kind: "popup", width: 220, props: { tab: "tab", target: { id: c.id, space: space.id } } }); })
        .when(Boolean(program?.icon), el => el.child(program.tint ? svg(program.icon).size(14).text_color(t.muted) : image(program.icon).size(14)))
        .child(div().max_w(170).truncate().child(c.zoomed ? `${name} Z` : name))
        .when(c.status === "working", el => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
        .when(c.status === "blocked" || c.status === "done", el => el.child(div().size(6).rounded(3).bg(t[c.status])))
        // A pinned space's Home tab (my-space-home) keeps the space open: no close button.
        .when(c.active && !((shared("space.pinned") ?? []).includes(space.id) && panes().some(p => p.tab === c.id && p.mod === "my-space-home")), el => el.child(div().id(`close-${c.id}`).text_color(t.dim).on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); run("tab.close", { id: c.id }); }).child(svg("mods/pane/close.svg").size(12))));
    };
    const root = layout(), sidebar = find(root, "sidebar"), w = window();
    // Old saved rails and a dragged-narrow sidebar can be smaller than the window buttons.
    const lightsPadding = w?.platform === "macos" && w.titlebar === "none" && !w.fullscreen && root?.traffic_lights
      ? Math.max(10, (root.traffic_lights[0] + 64) / settings().zoom - (sidebar?.hidden ? 0 : sidebar?.size?.px ?? 0))
      : 10;
    return h_flex().size_full().min_w(0).px(10).pl(lightsPadding).gap(3).items_center().bg(t.chrome).border_b(1).border_color(t.border)
      .on_mouse_up("left", () => { this.pressed = null; })
      .child(h_flex().id("tab-scroll").flex_1().min_w(0).h_full().items_center().gap(3).overflow_x_scrollbar().track_scroll(this.scroll)
        .on_size_change((_size, cx) => { if (active >= 0) { this.scroll.scroll_to_item(active); cx.notify(); } })
        .children(shown.map(item)))
      .child(button("tab-new", "+", () => openOverlay({ mod: "my-new-menu", kind: "popup", width: 250, height: 512 })))
      .when(w?.buttons, el => el.child(button("minimize", w.platform === "windows" ? svg("mods/my-tabs/win-min.svg").size(16) : "−", () => run("window.minimize")))
        .child(button("maximize", w.platform === "windows" ? svg(`mods/my-tabs/${w.maximized ? "win-restore" : "win-max"}.svg`).size(16) : "□", () => run("window.maximize")))
        .child(button("close-window", w.platform === "windows" ? svg("mods/my-tabs/win-close.svg").size(16) : svg("mods/pane/close.svg").size(13), () => run("window.close"))));
  }
}
