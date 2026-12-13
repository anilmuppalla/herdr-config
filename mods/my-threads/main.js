// The left sidebar as T3Code draws it: every tab is a thread, listed as a card under Active or
// Settled. A card shows its space, how long since it changed, Settle (Herdr's tab.settle), its
// title, its machine and its agent with a status dot. Folded to a rail, the sidebar shows one
// agent icon per active thread.
import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { spaces, panes, agents, terminals, setAgentOrder, run, exec, theme, shared, setShared, layout, window, checking } from "herdr";

const CHROME = "mods/workspace-chrome";
const ICONS = "mods/my-threads";
const FOLD_KEY = "threads.settled.folded";

function find(node, id) {
  if (!node || typeof node !== "object") return null;
  if (node.id === id) return node;
  for (const c of node.children ?? []) { const f = find(c, id); if (f) return f; }
  return null;
}
const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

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
    this.computer = "This computer";
    this.order = "";
    this.publishOrder = setAgentOrder;
    if (checking()) return;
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
    const fresh = new Map(terminals().map((x) => [x.address, x.labels?.["claude.title"]]));
    const out = [];
    for (const s of spaces()) {
      for (const tab of s.tabs) {
        const lead = leads.get(tab.id);
        if (!lead) continue; // only mod panes (a space's Home): not a thread
        out.push({
          id: tab.id, tab, space: s, lead,
          title: threadTitle(tab, lead, fresh.get(lead.terminal)),
          machine: s.machine ?? this.computer,
          selected: s.active && tab.active,
        });
      }
    }
    const by = (key) => (a, b) => (b.tab[key] ?? -Infinity) - (a.tab[key] ?? -Infinity);
    return {
      active: out.filter((x) => !x.tab.settled).sort(by("changed_at")),
      settled: out.filter((x) => x.tab.settled).sort(by("settled_at")),
    };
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
    return h_flex().id(`thread-${x.id}-agent`).flex_none().gap(5).items_center().child(pic)
      .when(LOUD.has(status), (el) => el.child(div().size(6).rounded(3).flex_none().bg(t[status])));
  }

  card(t, x) {
    const { tab, space } = x;
    const when = tab.settled ? tab.settled_at : tab.changed_at;
    const tip = [space.name, x.machine, x.lead.branch ?? space.branch, x.lead.program?.name].filter(Boolean).join(" · ");
    const settleBtn = h_flex().id(`thread-${x.id}-settle`).flex_none().gap(4).px(6).h(22).items_center().rounded(5)
      .text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => { cx.stop_propagation(); run(tab.settled ? "tab.unsettle" : "tab.settle", { id: tab.id }); })
      .child(svg(tab.settled ? `${ICONS}/undo.svg` : `${CHROME}/check.svg`).size(14).flex_none())
      .child(tab.settled ? "Unsettle" : "Settle");
    return v_flex().id(`thread-${x.id}`).flex_none().gap(6).px(12).py(10).rounded(10)
      .bg(x.selected ? t.selected : t.surface).border(1).border_color(x.selected ? t.border : "#00000000")
      .cursor_pointer().when(!x.selected, (el) => el.hover((s) => s.bg(t.hover))).tooltip(tip)
      .on_click(() => { run("space.select", { id: space.id }); run("tab.select", { id: tab.id }); })
      .child(h_flex().min_w(0).gap(8).items_center()
        .child(div().size(20).flex_none().rounded(5).bg(spaceFill(t, space.id)).flex().items_center().justify_center()
          .text_size(9).font_bold().text_color("#ffffff").child(initials(space.name)))
        .child(div().id(`thread-${x.id}-space`).flex_1().min_w(0).truncate().text_size(14).text_color(t.muted).child(space.name))
        .child(h_flex().flex_none().gap(5).items_center().text_size(13).text_color(t.muted)
          .child(svg(`${CHROME}/clock.svg`).size(15).flex_none())
          .when(when != null, (el) => el.child(age(when))))
        .child(settleBtn))
      .child(div().id(`thread-${x.id}-title`).min_w(0).truncate().text_size(16).text_color(t.foreground).child(x.title))
      .child(h_flex().min_w(0).gap(8).items_center()
        .child(svg(space.machine ? `${CHROME}/server.svg` : `${ICONS}/laptop.svg`).size(16).flex_none().text_color(t.muted))
        .child(div().id(`thread-${x.id}-machine`).flex_1().min_w(0).truncate().text_size(14).text_color(t.muted).child(x.machine))
        .child(this.agentIcon(t, x, 16)));
  }

  header(t, id, label, count, fold) {
    return h_flex().id(id).flex_none().h(28).px(8).gap(6).items_center().text_size(12).font_semibold().text_color(t.muted)
      .when(fold != null, (el) => el.cursor_pointer().hover((s) => s.text_color(t.foreground))
        .on_click((_e, cx) => { this.folded = !this.folded; localStorage.setItem(FOLD_KEY, this.folded ? "1" : "0"); cx.notify(); })
        .child(svg(`${CHROME}/chevron-${fold ? "right" : "down"}.svg`).size(11).flex_none()))
      .child(label).child(div().font_medium().text_color(t.dim).child(String(count)));
  }

  rail(t, list) {
    return v_flex().id("threads-rail").size_full().min_h(0).bg(t.chrome)
      .child(v_flex().flex_1().min_h(0).pt(8).gap(4).items_center().overflow_y_scrollbar()
        .children(list.map((x) => div().id(`thread-${x.id}`).size(32).flex_none().rounded(8).flex().items_center().justify_center()
          .when(x.selected, (el) => el.bg(t.selected)).when(!x.selected, (el) => el.hover((s) => s.bg(t.hover)))
          .tooltip(`${x.title} · ${x.space.name}`).cursor_pointer()
          .on_click(() => { run("space.select", { id: x.space.id }); run("tab.select", { id: x.id }); })
          .child(this.agentIcon(t, x, 16)))))
      .child(h_flex().flex_none().h(28).items_center().justify_center()
        .child(div().id("sidebar-widen").text_size(13).text_color(t.dim).cursor_pointer().hover((s) => s.text_color(t.foreground))
          .tooltip("Open sidebar").on_click(widenSidebar).child("»")));
  }

  render(_cx) {
    const t = theme();
    assignColors(spaces());
    const { active, settled } = this.threads();
    this.syncOrder([...active, ...settled]);
    if (narrow()) return this.rail(t, active);
    return v_flex().id("threads").size_full().min_h(0).bg(t.chrome)
      .child(v_flex().id("threads-scroll").flex_1().min_h(0).px(8).pt(4).pb(12).gap(6).overflow_y_scrollbar()
        .child(this.header(t, "active-head", "Active", active.length, null))
        .children(active.map((x) => this.card(t, x)))
        .when(settled.length > 0, (el) => el
          .child(div().h(4).flex_none())
          .child(this.header(t, "settled-head", "Settled", settled.length, this.folded))
          .when(!this.folded, (el) => el.children(settled.map((x) => this.card(t, x))))));
  }
}
