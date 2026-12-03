import { View, div, svg, image } from "gpui-kit";
import { h_flex, v_flex, ScrollHandle } from "gpui-base";
import { spaces, panes, run, openOverlay, theme, window, shared, setShared, layout, settings, terminals, props } from "herdr";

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
// body hides and the sidebar folds to a rail of the same buttons as icons. The open width
// is shared state: the tab bar and panel-head copies each have their own localStorage.
const RAIL_PX = 44;

function panelItems() {
  const enabled = shared("workspace.panels") ?? ["files", "changes"];
  return [
    enabled.includes("files") && { id: "files", label: "Files", icon: "mods/files/file.svg" },
    enabled.includes("changes") && { id: "changes", label: "Changes", icon: "mods/changes/changes.svg" },
    { id: "prs", label: "PRs", icon: "mods/my-prs/prs.svg" },
    { id: "sources", label: "Sources", icon: "mods/my-sources/link.svg" },
    { id: "schedules", label: "Schedules", icon: "mods/my-schedules/clock.svg" },
    { id: "board", label: "Board", icon: "mods/my-board/board.svg" },
    { id: "global", label: "Orchestrator", icon: "mods/my-board/global.svg" },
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
  if (px > RAIL_PX * 2) setShared("panel.width", px);
  run("layout.hide", { id: "panel-body" });
  run("layout.resize", { id: "panel", px: RAIL_PX });
  run("layout.resize", { id: "panel-head", weight: 1 });
}

export default class Tabs extends View {
  init() {
    this.pressed = null;
    this.scroll = ScrollHandle.new();
    this.headScroll = ScrollHandle.new();
    this.panels = JSON.parse(localStorage.getItem("panels") ?? "{}");
    // The per-space orchestrator tab ("side") was replaced by the global one.
    for (const id in this.panels) if (this.panels[id] === "side") this.panels[id] = "global";
  }

  // The side panel is remembered per space: switching shows that space's choice
  // (closed if it never had one), and opening or closing it records it.
  syncPanel(space, panel, body, enabled) {
    if (!space || !panel) return;
    const now = !body || body.hidden ? null : body.active ?? null;
    if (space.id !== this.space) {
      const first = this.space === undefined;
      this.space = space.id; this.pending = null;
      if (!(first && !(space.id in this.panels))) {
        const stored = this.panels[space.id] ?? null, want = enabled.includes(stored) ? stored : null;
        if (want !== now) {
          this.pending = { want, until: Date.now() + 1000 };
          if (want) openPanel(want);
          else closePanel();
          return;
        }
      }
    }
    // Until the restore lands (or something else won), the old state isn't a choice.
    if (this.pending) {
      if (this.pending.want !== now && Date.now() < this.pending.until) return;
      this.pending = null;
    }
    if (this.panels[space.id] === now) return;
    this.panels[space.id] = now;
    localStorage.setItem("panels", JSON.stringify(this.panels));
  }

  // The panel buttons at the top of the right sidebar: a row with labels when it is open,
  // a column of icons when it is folded to a rail.
  renderHead() {
    const t = theme(), body = find(layout(), "panel-body");
    const open = Boolean(body && !body.hidden);
    const item = ({ id, label, icon }) => {
      const on = open && body.active === id;
      return h_flex().id(`panel-${id}`).h(26).gap(5).flex_none().items_center().justify_center().rounded(6)
        .when(open, el => el.px(8)).when(!open, el => el.w(28))
        .text_size(12).bg(on ? t.selected : t.chrome).text_color(on ? t.foreground : t.muted)
        .hover(s => s.bg(t.hover)).tooltip(label)
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click(() => on ? closePanel() : openPanel(id))
        .child(svg(icon).size(14)).when(open, el => el.child(label));
    };
    const list = panelItems(), items = list.map(item);
    // A narrow panel scrolls its buttons; the shown one is kept in view on resize.
    const active = open ? list.findIndex(p => p.id === body.active) : -1;
    return open
      ? h_flex().id("panel-head-scroll").size_full().min_w(0).gap(3).items_center().bg(t.chrome)
        .overflow_x_scrollbar().track_scroll(this.headScroll).children(items)
        .on_size_change((_size, cx) => { if (active >= 0) { this.headScroll.scroll_to_item(active); cx.notify(); } })
      : v_flex().id("panel-rail-scroll").size_full().min_h(0).gap(4).items_center().bg(t.chrome)
        .overflow_y_scrollbar().children(items);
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

  render() {
    if (props()?.part === "panel-head") return this.renderHead();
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
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "menu", kind: "popup", width: 200, props: { tab: "tab", target: { id: c.id, space: space.id } } }); })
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
    const panel = find(root, "panel"), body = find(root, "panel-body");
    this.syncPanel(space, panel, body, panelItems().map(p => p.id));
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
