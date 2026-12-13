// The left sidebar as T3Code draws it: every tab is a thread. Active threads are cards that show
// their space, how long since they changed (Settle on hover), their title, machine and agent with
// a status dot. Settled threads are one-line rows in a section at the bottom (Un-settle on hover).
// Settle follows T3Code: the open thread hands over to the next, an Undo toast follows, opening a
// settled thread leaves it settled, and new agent activity brings it back.
// Settled state lives in herdr-core as the label herdr.settled=<ms> on every terminal of the tab,
// so it holds with Herdr closed and every window agrees. `herdr-task settle` (tasks/herdr_settle.py,
// run by the daemon) settles threads quiet for 7 days and un-settles them on new activity. Herdr's
// own per-window tab.settle only mirrors the label, to keep settled tabs out of the tab bar.
// Every size follows the UI text size. Folded to a rail, the sidebar shows one agent icon per
// active thread.
import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { spaces, panes, agents, terminals, setAgentOrder, run, exec, hc, nextCommand, theme, shared, setShared, settings, layout, window, notify, checking } from "herdr";

const CHROME = "mods/workspace-chrome";
const ICONS = "mods/my-threads";
const FOLD_KEY = "threads.settled.folded";
const SETTLED_SHOWN = 10;
const SETTLED = "herdr.settled"; // the labels, shared with tasks/herdr_settle.py
const UNSETTLED = "herdr.unsettled"; // when someone un-settled it: auto-settle's 7 days restart
const WANTED_MS = 10000; // how long a label just written is shown before core must agree
const MIGRATED_KEY = "threads.labels.migrated";

function find(node, id) {
  if (!node || typeof node !== "object") return null;
  if (node.id === id) return node;
  for (const c of node.children ?? []) { const f = find(c, id); if (f) return f; }
  return null;
}
const sidebarPx = () => find(layout(), "sidebar")?.size?.px ?? Infinity;
const narrow = () => sidebarPx() < 160;

// From the rail back to the width it had (the brand block hides its own toggle on a macOS rail).
function widenSidebar() {
  setShared("sidebar.collapsed", false);
  run("layout.resize", { id: "sidebar", px: shared("sidebar.width") ?? 268 });
}

// The same space colors as the spaces sidebar (shared "space.colors").
const MARK = { ansi6: "#22a99a", ansi3: "#e3814f", ansi4: "#5b8def", ansi5: "#8b7cf6", ansi2: "#3fae6a", ansi1: "#d9649a" };
const PALETTE = ["ansi6", "ansi3", "ansi4", "ansi5", "ansi2", "ansi1"];
// Gives each space without a color the one fewest spaces have, and drops colors of spaces gone.
function assignColors(sp) {
  const ids = new Set(sp.map((s) => s.id)), was = shared("space.colors") ?? {};
  const kept = Object.fromEntries(Object.entries(was).filter(([id]) => ids.has(id)));
  let changed = Object.keys(kept).length !== Object.keys(was).length;
  for (const s of sp) {
    if (kept[s.id] || s.name === "~") continue;
    const uses = (c) => Object.values(kept).filter((v) => v === c).length;
    kept[s.id] = PALETTE.reduce((best, c) => (uses(c) < uses(best) ? c : best));
    changed = true;
  }
  if (changed) setShared("space.colors", kept);
}
const spaceFill = (t, id) => {
  const c = (shared("space.colors") ?? {})[id] ?? "ansi6";
  return c.startsWith("#") ? c : (MARK[c] ?? t[c]);
};

const EMOJI = /^(?:[#*0-9]️?⃣|\p{Regional_Indicator}{2}|(?:\p{Emoji_Presentation}|(?=[\u{1F000}-\u{1FFFF}])\p{Extended_Pictographic}|\p{Extended_Pictographic}(?=️)|\p{Emoji_Modifier_Base}(?=\p{Emoji_Modifier}))️?[\p{Emoji_Modifier}\u{E0020}-\u{E007F}]*(?:‍\p{Extended_Pictographic}️?\p{Emoji_Modifier}?)*)(?![\p{Grapheme_Extend}\p{Emoji_Modifier}‍])/u;
/** A space's mark: its leading emoji, else the first letters of its first two words, else its first two letters. */
export function initials(name) {
  const e = EMOJI.exec(name ?? "")?.[0];
  if (e) return e;
  const words = (name ?? "").split(/[\s\-_./]+/).map((w) => w.replace(/[^\p{L}\p{N}]/gu, "")).filter(Boolean);
  const s = words.length > 1 ? [...words[0]][0] + [...words[1]][0] : [...(words[0] ?? "?")].slice(0, 2).join("");
  return s.toUpperCase();
}

// Drops what an agent puts before its title: a status glyph or spinner and the separator
// after it, and Codex's blinking "[ ! ] " mark (the spaces sidebar's rule).
const clean = (s) => (s ?? "").replace(/^(?:\[ [!.] \] |[✋⏳]️?(?=\s)|(?!(?:\p{Emoji}️|[#*]⃣))[^\p{L}\p{N}\p{Ps}\p{Pi}\p{Emoji_Presentation}])+/u, "").trim();

// Each tab's most urgent agent pane (the first of equals), else its focused terminal, else
// its first terminal: the card's icon, status and title all come from this one pane.
const RANK = { blocked: 4, done: 3, working: 2, idle: 1 };
function leadPanes(all) {
  const leads = new Map();
  const better = (p, cur) => (p.program?.agent || p.status) && (!(cur.program?.agent || cur.status) || (RANK[p.status] ?? 0) > (RANK[cur.status] ?? 0));
  for (const p of all) {
    if (!p.terminal) continue;
    const cur = leads.get(p.tab);
    if (!cur || better(p, cur) || (!(cur.program?.agent || cur.status) && !cur.focused && p.focused)) leads.set(p.tab, p);
  }
  return leads;
}

// A tab someone named, else the freshest title its agent or program set when that says something.
function threadTitle(tab, lead, fresh) {
  const prog = lead?.program?.name;
  if (tab.named && tab.name !== prog) return tab.name;
  // The agent's hook keeps this one fresh and it is always a title.
  if (clean(fresh)) return clean(fresh);
  const live = clean(lead?.title);
  const path = /^[~/]|^[A-Za-z]:\\/.test((lead?.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = live && live !== lead?.terminal && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== lead?.program?.key;
  return telling ? live : (/^\d+$/.test(tab.name) ? prog || tab.name : tab.name);
}

function age(ms) {
  const m = Math.floor(Math.max(0, Date.now() - ms) / 60000);
  if (m < 1) return "now";
  if (m < 60) return `${m}m`;
  return m < 1440 ? `${Math.floor(m / 60)}h` : `${Math.floor(m / 1440)}d`;
}

const LOUD = new Set(["working", "blocked", "done"]);

export default class Threads extends View {
  init(_props, cx) {
    this.folded = localStorage.getItem(FOLD_KEY) === "1";
    this.showAll = false;
    this.computer = "This computer";
    this.order = "";
    this.publishOrder = setAgentOrder;
    this.hovered = null; // the card or row under the pointer: its age gives way to Settle or Un-settle
    this.wanted = {}; // tab -> { value, at }: a label just written ("" cleared), shown until core agrees or 10 s pass
    this.mirrored = {}; // tab -> the Herdr settle state last asked for
    this.undos = {}; // Undo toast number -> the tab it un-settles
    this.undoCount = 0;
    this.migrated = localStorage.getItem(MIGRATED_KEY) === "1";
    if (checking()) return;
    // Tabs settled in Herdr before the label existed keep their place: label them once.
    if (!this.migrated) cx.spawn(async (cx) => {
      await Promise.all(this.threads().all.filter((x) => x.tab.settled && !x.settled)
        .map((x) => this.label(x, String(x.tab.settled_at ?? Date.now()))));
      localStorage.setItem(MIGRATED_KEY, "1");
      this.migrated = true;
      cx.notify();
    });
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        cx.notify(); // ends this loop if a newer build replaced this copy
        this.command(c);
      }
    });
    cx.spawn(async (cx) => {
      for (const [cmd, args] of [["scutil", ["--get", "ComputerName"]], ["hostname", ["-s"]]]) {
        try {
          const r = await exec(cmd, args, { timeout: 5000 });
          const name = r.code === 0 && r.stdout.trim();
          if (name) { this.computer = name; cx.notify(); return; }
        } catch { /* try the next */ }
      }
    });
    // Ages ("4m") move with the clock, not with Herdr's data.
    cx.timer.every(60000, (cx) => { if (window()?.visible !== false) cx.notify(); });
  }

  threads() {
    const all = panes(), leads = leadPanes(all);
    const labels = new Map(terminals().map((x) => [x.address, x.labels ?? {}]));
    const addresses = {};
    for (const p of all) if (p.terminal) (addresses[p.tab] ??= []).push(p.terminal);
    const lastReport = {};
    for (const a of agents()) lastReport[a.tab] = Math.max(lastReport[a.tab] ?? 0, a.since ?? 0);
    const out = [];
    for (const s of spaces()) {
      for (const tab of s.tabs) {
        const lead = leads.get(tab.id);
        if (!lead) continue; // only mod panes (a space's Home): not a thread
        const marks = addresses[tab.id].map((a) => Number(labels.get(a)?.[SETTLED]) || null);
        let settledAt = marks.every(Boolean) ? Math.max(...marks) : null;
        // Any agent status change since settling brings it back now, before the daemon clears the label.
        if (settledAt && lastReport[tab.id] > settledAt) settledAt = null;
        const want = this.wanted[tab.id];
        if (want) {
          const value = want.value ? Number(want.value) : null;
          if (value === settledAt || Date.now() - want.at > WANTED_MS) delete this.wanted[tab.id];
          else settledAt = value;
        }
        out.push({
          id: tab.id, tab, space: s, lead, addresses: addresses[tab.id],
          settled: settledAt != null, settledAt,
          title: threadTitle(tab, lead, labels.get(lead.terminal)?.["claude.title"]),
          machine: s.machine ?? this.computer,
          selected: s.active && tab.active,
        });
      }
    }
    return {
      all: out,
      active: out.filter((x) => !x.settled).sort((a, b) => (b.tab.changed_at ?? -Infinity) - (a.tab.changed_at ?? -Infinity)),
      settled: out.filter((x) => x.settled).sort((a, b) => b.settledAt - a.settledAt),
    };
  }

  // Writes the label on every terminal of the tab ("" removes it; un-settling also dates it). The
  // lists follow at once; if a write fails, they go back to what core says.
  label(x, value) {
    const want = (this.wanted[x.id] = { value, at: Date.now() });
    const kv = value ? [`${SETTLED}=${value}`] : [`${SETTLED}=`, `${UNSETTLED}=${Date.now()}`];
    return Promise.all(x.addresses.map((a) => hc(["label", a, ...kv]).then((r) => r?.code === 0, () => false)))
      .then((ok) => { if (!ok.every(Boolean) && this.wanted[x.id] === want) delete this.wanted[x.id]; });
  }

  // Herdr's own settle is per window and hides a tab from the tab bar: keep it in step with the
  // label, except for the open tab (Herdr un-settles a tab it shows).
  mirror(cx, list) {
    if (!this.migrated) return;
    for (const x of list) {
      const want = x.settled && !x.selected;
      if (want === Boolean(x.tab.settled)) { delete this.mirrored[x.id]; continue; }
      if (this.mirrored[x.id] === want) continue;
      this.mirrored[x.id] = want;
      cx.spawn(async () => run(want ? "tab.settle" : "tab.unsettle", { id: x.id }));
    }
  }

  // "undo-<n>": the Undo toast number n, each for its own thread.
  command(c) {
    const n = /^undo-(\d+)$/.exec(c ?? "")?.[1];
    const id = n && this.undos[n];
    if (!id) return;
    delete this.undos[n];
    const x = this.threads().all.find((y) => y.id === id);
    if (x?.settled) this.unsettle(x);
  }

  // agent.next / agent.prev walk the cards top to bottom.
  syncOrder(list) {
    const rank = new Map(list.map((x, i) => [x.id, i]));
    const order = agents().filter((a) => rank.has(a.tab)).sort((a, b) => rank.get(a.tab) - rank.get(b.tab)).map((a) => a.address);
    const key = order.join("\n");
    if (key === this.order) return;
    this.order = key;
    this.publishOrder(order);
  }

  agentIcon(t, x, size) {
    const p = x.lead.program, status = x.tab.status;
    const pic = p?.icon
      ? (p.tint ? svg(p.icon).size(size).flex_none().text_color(t.foreground) : image(p.icon).w(size).h(size).flex_none())
      : svg(`${CHROME}/terminal.svg`).size(size).flex_none().text_color(t.muted);
    return h_flex().id(`thread-${x.id}-agent`).flex_none().gap(size * 0.3).items_center().child(pic)
      .when(LOUD.has(status), (el) => el.child(div().size(size * 0.375).rounded(size).flex_none().bg(t[status])));
  }

  // Opening a settled thread leaves it settled, as in T3Code: Herdr un-settles the tab it shows,
  // but the label stays and the mirror settles it again once you leave.
  show(x) {
    run("space.select", { id: x.space.id });
    run("tab.select", { id: x.id });
  }

  // As T3Code: settling the open thread first opens the next active one below it (wrapping),
  // then a toast offers to undo.
  settle(x) {
    if (x.selected) {
      const active = this.threads().active, i = active.findIndex((y) => y.id === x.id);
      const next = [...active.slice(i + 1), ...active.slice(0, Math.max(i, 0))].find((y) => y.id !== x.id);
      if (next) this.show(next);
    }
    this.label(x, String(Date.now()));
    run("tab.settle", { id: x.id });
    this.mirrored[x.id] = true;
    this.hovered = null;
    const n = ++this.undoCount;
    this.undos[n] = x.id;
    notify({ title: "Thread settled", body: `${x.title}. Click to undo.`, timeout: 5000, action: { name: `my-threads.undo-${n}` } });
  }

  unsettle(x) {
    this.label(x, "");
    run("tab.unsettle", { id: x.id });
    this.mirrored[x.id] = false;
    this.hovered = null;
  }

  // Hover belongs to a card or a settled row, not the tab: one that changes list under the
  // pointer gets no exit event, and must not come back hovered.
  hoverKey = (x) => `${x.id}:${x.settled ? "settled" : "active"}`;
  hoverable(el, x) {
    const key = this.hoverKey(x);
    return el.on_hover((on, cx) => {
      if (on) this.hovered = key; else if (this.hovered === key) this.hovered = null;
      cx.notify();
    });
  }

  mark(t, x, px, dim) {
    return div().size(px).flex_none().rounded(px / 4).bg(dim ? t.raised : spaceFill(t, x.space.id)).flex().items_center().justify_center()
      .text_size(px * 0.45).font_bold().text_color(dim ? t.dim : "#ffffff").child(initials(x.space.name));
  }

  // An active thread: three lines that truncate, as T3Code draws them.
  card(t, x, S) {
    const { tab, space } = x;
    const tip = [space.name, x.machine, x.lead.branch ?? space.branch, x.lead.program?.name].filter(Boolean).join(" · ");
    const settleBtn = h_flex().id(`thread-${x.id}-settle`).flex_none().gap(S(3)).px(S(5)).h(S(20)).items_center().rounded(S(5))
      .text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => { cx.stop_propagation(); this.settle(x); })
      .child(svg(`${CHROME}/check.svg`).size(S(12)).flex_none())
      // In a narrow sidebar the word goes and the tooltip says it, so the button stays on the card.
      .when(sidebarPx() >= S(260), (el) => el.child("Settle")).when(sidebarPx() < S(260), (el) => el.tooltip("Settle"));
    const hovered = this.hovered === this.hoverKey(x);
    return this.hoverable(v_flex().id(`thread-${x.id}`), x).flex_none().gap(S(4)).px(S(10)).py(S(8)).rounded(S(8))
      .bg(x.selected ? t.selected : t.surface).border(1).border_color(x.selected ? t.border : "#00000000")
      .cursor_pointer().when(!x.selected, (el) => el.hover((s) => s.bg(t.hover))).tooltip(tip)
      .on_click(() => this.show(x))
      .child(h_flex().min_w(0).gap(S(7)).items_center().text_size(S(12)).text_color(t.muted)
        .child(this.mark(t, x, S(16), false))
        .child(div().id(`thread-${x.id}-space`).flex_1().min_w(0).truncate().text_size(S(12)).child(space.name))
        .when(!hovered && tab.changed_at != null, (el) => el.child(div().flex_none().child(age(tab.changed_at))))
        .when(hovered, (el) => el.child(settleBtn)))
      .child(div().id(`thread-${x.id}-title`).min_w(0).truncate().text_size(S(14)).text_color(t.foreground).child(x.title))
      .child(h_flex().min_w(0).gap(S(7)).items_center()
        .child(svg(space.machine ? `${CHROME}/server.svg` : `${ICONS}/laptop.svg`).size(S(13)).flex_none().text_color(t.muted))
        .child(div().id(`thread-${x.id}-machine`).flex_1().min_w(0).truncate().text_size(S(12)).text_color(t.muted).child(x.machine))
        .child(this.agentIcon(t, x, S(14))));
  }

  // A settled thread: one line, its space's mark dimmed, its title and how long it has been settled.
  row(t, x, S) {
    const hovered = this.hovered === this.hoverKey(x);
    const unsettle = div().id(`thread-${x.id}-unsettle`).flex_none().px(S(5)).h(S(22)).flex().items_center().rounded(S(5))
      .text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.raised).text_color(t.foreground)).tooltip("Un-settle thread")
      .on_click((_e, cx) => { cx.stop_propagation(); this.unsettle(x); })
      .child(svg(`${ICONS}/undo.svg`).size(S(14)).flex_none());
    return this.hoverable(h_flex().id(`thread-${x.id}`), x).flex_none().h(S(30)).px(S(10)).gap(S(8)).items_center().rounded(S(6))
      .cursor_pointer().hover((s) => s.bg(t.hover)).tooltip(`${x.space.name} · ${x.machine}`)
      .on_click(() => this.show(x))
      .child(this.mark(t, x, S(16), true))
      .child(div().id(`thread-${x.id}-title`).flex_1().min_w(0).truncate().text_size(S(13)).text_color(t.muted).child(x.title))
      .when(!hovered, (el) => el.child(div().flex_none().text_size(S(12)).text_color(t.dim).child(age(x.settledAt))))
      .when(hovered, (el) => el.child(unsettle));
  }

  rail(t, list) {
    return v_flex().id("threads-rail").size_full().min_h(0).bg(t.chrome)
      .child(v_flex().flex_1().min_h(0).pt(8).gap(4).items_center().overflow_y_scrollbar()
        .children(list.map((x) => div().id(`thread-${x.id}`).size(32).flex_none().rounded(8).flex().items_center().justify_center()
          .when(x.selected, (el) => el.bg(t.selected)).when(!x.selected, (el) => el.hover((s) => s.bg(t.hover)))
          .tooltip(`${x.title} · ${x.space.name}`).cursor_pointer()
          .on_click(() => this.show(x))
          .child(this.agentIcon(t, x, 16)))))
      .child(h_flex().flex_none().h(28).items_center().justify_center()
        .child(div().id("sidebar-widen").text_size(13).text_color(t.dim).cursor_pointer().hover((s) => s.text_color(t.foreground))
          .tooltip("Open sidebar").on_click(widenSidebar).child("»")));
  }

  // Settled sits at the bottom, as in T3Code: a header with its count, then the newest few.
  settledSection(t, settled, S) {
    const shown = this.showAll ? settled : settled.slice(0, SETTLED_SHOWN);
    const more = settled.length - shown.length;
    return v_flex().id("settled").flex_none().max_h("45%").border_t(1).border_color(t.border).px(S(8)).pt(S(4)).pb(S(8))
      .child(h_flex().id("settled-head").flex_none().h(S(30)).px(S(10)).gap(S(6)).items_center().text_size(S(12)).font_semibold()
        .text_color(t.muted).cursor_pointer().hover((s) => s.text_color(t.foreground))
        .on_click((_e, cx) => { this.folded = !this.folded; localStorage.setItem(FOLD_KEY, this.folded ? "1" : "0"); cx.notify(); })
        .child(div().flex_1().child("Settled"))
        .child(div().font_medium().text_color(t.dim).child(String(settled.length)))
        .child(svg(`${CHROME}/chevron-${this.folded ? "right" : "down"}.svg`).size(S(11)).flex_none()))
      .when(!this.folded, (el) => el.child(v_flex().id("settled-list").flex_shrink(1).min_h(0).overflow_y_scrollbar()
        .children(shown.map((x) => this.row(t, x, S)))
        .when(more > 0, (el) => el.child(h_flex().id("settled-more").flex_none().h(S(30)).px(S(10)).gap(S(8)).items_center().rounded(S(6))
          .text_size(S(12)).text_color(t.dim).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => { this.showAll = true; cx.notify(); })
          .child(svg(`${CHROME}/chevron-down.svg`).size(S(11)).flex_none()).child(`Show ${more} more`)))));
  }

  render(cx) {
    const t = theme();
    // Every size follows the UI text size; 13 is the default, where the card matches T3Code.
    const k = (Number(settings().ui_font_size) || 13) / 13, S = (px) => px * k;
    assignColors(spaces());
    const { all, active, settled } = this.threads();
    this.syncOrder([...active, ...settled]);
    this.mirror(cx, all);
    if (narrow()) return this.rail(t, active);
    return v_flex().id("threads").size_full().min_h(0).bg(t.chrome)
      .child(v_flex().id("threads-scroll").flex_1().min_h(0).px(S(8)).pt(S(4)).pb(S(8)).gap(S(4)).overflow_y_scrollbar()
        .child(h_flex().id("active-head").flex_none().h(S(26)).px(S(8)).gap(S(6)).items_center().text_size(S(12)).font_semibold().text_color(t.muted)
          .child("Active").child(div().font_medium().text_color(t.dim).child(String(active.length))))
        .children(active.map((x) => this.card(t, x, S))))
      .child(this.settledSection(t, settled, S));
  }
}
