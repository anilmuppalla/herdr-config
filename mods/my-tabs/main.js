import { View, div, svg, image } from "gpui-kit";
import { h_flex, v_flex, ScrollHandle } from "gpui-base";
import { spaces, panes, run, openOverlay, theme, window, shared, setShared, layout, settings, terminals, machines, hc, home, appHome, notify, readTextFile, props } from "herdr";

// The side chat: one always-on Claude per space, labeled herdr.side=<space id> and left
// without herdr.space/herdr.tab labels so it never shows as a tab or in the agents list.
// It is started by ~/.config/herdr-app/side/launch.sh and shown in the panel's "side" block.
const SIDE = "herdr.side";
// A side chat this mod started gets this long to replace the launcher's shell with Claude.
const SIDE_GRACE_MS = 20000;
const SHELLS = new Set(["zsh", "bash", "sh", "fish"]);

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
    { id: "side", label: "Orchestrator", icon: "mods/my-tabs/orchestrator.svg" },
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
    this.panels = JSON.parse(localStorage.getItem("panels") ?? "{}");
    this.starting = new Set();
    this.sides = {};
    this.launched = {};
    this.checked = {};
    this.cleaned = Date.now();
  }

  // The side chat shown for a space, if it is still running Claude. terminals() can lag
  // behind a launch, so a just-started one counts as usable during the grace period.
  sideUsable(spaceId) {
    const address = this.sides[spaceId];
    if (!address) return false;
    if (Date.now() - (this.launched[spaceId] ?? 0) < SIDE_GRACE_MS) return true;
    const term = terminals().find(x => x.address === address);
    return term?.state === "live" && !term.program?.shell;
  }

  // The "side" stack holds "side-waiting" (the my-side placeholder) and one terminal block
  // per space, "side-<space id>". Switching spaces only selects a child, which changes
  // nothing else. A space's first side chat (or a replacement) adds its child with
  // layout.set, once. The tree comes from the layout's own file (layout() is the drawn
  // tree and misplaces blocks when set back). layout.set drops what is shown and hidden,
  // so the drawn state is copied into the tree first. Writes run one at a time.
  setSideChild(spaceId, address) {
    const id = `side-${spaceId}`;
    this.writing = (this.writing ?? Promise.resolve()).then(async () => {
      const name = shared("layout");
      const text = name && await readTextFile(`${appHome()}/layouts/${name}.json`);
      const tree = text && JSON.parse(text), stack = tree && find(tree, "side");
      if (!stack) return;
      const live = new Set(spaces().map(s => `side-${s.id}`));
      const children = stack.children.filter(c => c.id === "side-waiting" || (live.has(c.id) && c.id !== id));
      children.push({ id, type: "block", content: { terminal: address } });
      if (JSON.stringify(children) === JSON.stringify(stack.children)) return;
      stack.children = children;
      const drawn = {};
      const collect = n => { if (n?.id) drawn[n.id] = n; (n?.children ?? []).forEach(collect); };
      collect(layout());
      const carry = n => {
        const d = drawn[n.id];
        if (d) { n.hidden = Boolean(d.hidden); if (d.active) n.active = d.active; if (d.size) n.size = d.size; }
        (n.children ?? []).forEach(carry);
      };
      carry(tree);
      if (spaces().find(p => p.active)?.id === spaceId) stack.active = id;
      run("layout.set", { layout: tree });
    }).catch(() => {});
    return this.writing;
  }

  selectSide(id) {
    if (find(layout(), "side")?.active !== id) run("layout.select", { stack: "side", child: id });
  }

  // One check at a time per space, at most every few seconds. The core is asked directly
  // which side chats the space has, so a lagging terminals() never causes a second one.
  // A slow start never takes over another space's panel.
  async ensureSide(space) {
    if (this.starting.has(space.id) || Date.now() - (this.checked[space.id] ?? 0) < 5000) return;
    this.starting.add(space.id);
    this.checked[space.id] = Date.now();
    try {
      const listed = await hc(["ls", "--label", `${SIDE}=${space.id}`, "--json"]);
      if (listed.code !== 0) return; // a failed listing is not an empty one
      const live = (JSON.parse(listed.stdout || "{}").terminals ?? []).filter(x => x.state === "live");
      // A lost terminal comes back as a plain shell; anything else is the launcher or Claude.
      const keep = live.find(x => !SHELLS.has(x.agent));
      for (const x of live) if (x !== keep) await hc(["kill", x.address]);
      let address = keep?.address;
      if (!address) {
        const r = await hc(["run", "--json", "--bg", "--no-parent", "--label", `${SIDE}=${space.id}`, "--cwd", home(),
          "--", `${appHome()}/side/launch.sh`, space.id, space.folder || home()]);
        if (r.code !== 0) { notify({ title: "Orchestrator didn't start", body: r.stderr.trim(), level: "error" }); return; }
        address = JSON.parse(r.stdout).address;
        this.launched[space.id] = Date.now();
      }
      this.sides[space.id] = address;
      await this.setSideChild(space.id, address);
      if (spaces().find(p => p.active)?.id === space.id) this.selectSide(`side-${space.id}`);
    } finally {
      this.starting.delete(space.id);
    }
  }

  // End side chats whose space is gone. Only once this computer's layout has loaded.
  cleanupSides() {
    if (Date.now() - this.cleaned < 60000) return;
    this.cleaned = Date.now();
    if (!machines().some(m => m.name === null && m.layout === "ready")) return;
    const ids = new Set(spaces().map(s => s.id));
    if (!ids.size) return;
    for (const x of terminals()) {
      const owner = x.labels?.[SIDE];
      if (x.state === "live" && owner && !ids.has(owner)) hc(["kill", x.address]);
    }
  }

  syncSide(space, panel, body) {
    this.cleanupSides();
    if (!space || !panel || !body || body.hidden || body.active !== "side") return;
    const id = `side-${space.id}`;
    const has = find(layout(), "side")?.children?.some(c => c.id === id);
    if (!space.machine && has && this.sideUsable(space.id)) return this.selectSide(id);
    this.selectSide("side-waiting");
    if (!space.machine) this.ensureSide(space);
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
    const items = panelItems().map(item);
    return open
      ? h_flex().size_full().gap(3).items_center().bg(t.chrome).children(items)
      : v_flex().size_full().gap(4).items_center().bg(t.chrome).children(items);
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
    this.syncSide(space, panel, body);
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
