// Feedback 2026-12-12: "this is what T3Code does - the side panel is just Active threads and
// Settled threads", "with this UI wrapped the metadata cleanly" (a screenshot of a T3Code thread
// card). Anil picked the preview with the age by the clock and the agent icon with its status.
// Passing: the left sidebar (my-threads) lists every tab with a terminal as a card, under Active
// or Settled. A card shows its space's mark and name, the age and Settle (Unsettle when
// settled), the title, the machine and the agent's icon with a status dot, each on one line that
// truncates. Active is newest first. Clicking a card shows its space and tab; Settle and Unsettle
// run tab.settle and tab.unsettle for that tab only; Settled folds. Agent keys follow the cards.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { reset, world, cx, settle } from "herdr";
import { byId, text, walk, click } from "gpui-kit";
import Threads, { initials } from "../mods/my-threads/main.js";

const NOW = Date.now();
const claude = { key: "claude", name: "Claude Code", icon: "icons/claude.svg", tint: false, agent: true, shell: false };
const codex = { key: "codex", name: "Codex", icon: "icons/codex.svg", tint: false, agent: true, shell: false };
const zsh = { key: "shell", name: "zsh", icon: null, tint: false, agent: false, shell: true };
const tab = (id, o = {}) => ({ id, index: 1, name: "1", named: false, active: false, status: null, panes: 1, zoomed: false, settled: false, settled_at: null, changed_at: null, working_since: null, ...o });

function world1() {
  reset({
    spaces: [
      { id: "s1", index: 1, name: "Anil's Suno Success", named: true, folder: "/x", machine: null, branch: "main", active: true, status: "idle", tabs: [
        tab("t1", { active: true, changed_at: NOW - 4 * 60000 }),
        tab("home", { name: "Home", named: true, settled: true, settled_at: NOW }),
      ] },
      { id: "s2", index: 2, name: "general-mobile-apps", named: false, folder: "/y", machine: null, branch: "fix", active: false, status: "working", tabs: [
        tab("t2", { status: "working", changed_at: NOW - 1000 }),
        tab("t3", { name: "zsh", settled: true, settled_at: NOW - 86400000 * 2 }),
      ] },
      { id: "s3", index: 3, name: "glockenspiel", named: false, folder: "/z", machine: "devbox", branch: "main", active: false, status: "blocked", tabs: [
        tab("t4", { status: "blocked", changed_at: NOW - 12 * 60000 }),
      ] },
    ],
    panes: [
      { pane: "p1", terminal: "a1", tab: "t1", title: "✳ Thread Context Unknown", name: null, cwd: "/x", branch: "main", status: "idle", program: claude, focused: true },
      { pane: "ph", terminal: null, mod: "my-space-home", tab: "home", title: "Home", name: null, program: zsh, focused: false },
      { pane: "p2", terminal: "a2", tab: "t2", title: "Fix the share sheet crash on iOS 18 when a clip has no cover art", name: null, cwd: "/y", branch: "fix", status: "working", program: codex, focused: false },
      { pane: "p3", terminal: "a3", tab: "t3", title: "~/Code", name: null, cwd: "/y", branch: "fix", status: null, program: zsh, focused: false },
      { pane: "p4", terminal: "devbox/a4", tab: "t4", title: "OPE-54 planner retries", name: null, cwd: "/z", branch: "main", status: "blocked", program: claude, focused: false },
    ],
    agents: [
      { address: "a1", pane: "p1", space: "s1", tab: "t1", status: "idle", program: claude, title: "Thread Context Unknown" },
      { address: "a2", pane: "p2", space: "s2", tab: "t2", status: "working", program: codex, title: "Fix" },
      { address: "devbox/a4", pane: "p4", space: "s3", tab: "t4", status: "blocked", program: claude, title: "OPE-54" },
    ],
    // Settled state is a label in herdr-core (herdr.settled=<ms>); Herdr's own settled mirrors it.
    terminals: [{ address: "a3", labels: { "herdr.settled": String(NOW - 86400000 * 2) } }],
    theme: new Proxy({}, { get: (_, k) => `theme:${String(k)}` }),
    exec: (cmd) => (cmd === "scutil" ? { code: 0, stdout: "Anil’s MacBook Pro\n", stderr: "" } : null),
  });
}

beforeEach(world1);

async function sidebar() {
  const c = cx(), view = new Threads();
  view.init({}, c);
  await settle(c);
  return { view, c, el: view.render(c) };
}
const hover = (view, el, id, c) => { byId(el, id).handlers.on_hover(true, c); return view.render(c); };
const cardIds = (el) => walk(el).flatMap((e) => e.ids).filter((id) => /^thread-[^-]+$/.test(id));

test("Active and Settled lists hold every tab with a terminal; mod-only tabs are left out", async () => {
  const { el } = await sidebar();
  assert.match(text(byId(el, "active-head")), /Active\s+3/);
  assert.match(text(byId(el, "settled-head")), /Settled\s+1/);
  assert.deepEqual(cardIds(el), ["thread-t2", "thread-t1", "thread-t4", "thread-t3"], "Active newest first, then Settled");
  assert.ok(!byId(el, "thread-home"), "a Home tab with only a mod pane is not a thread");
});

test("a card shows space, age, title, machine and agent, each line truncating", async () => {
  const { el } = await sidebar();
  const card = byId(el, "thread-t1");
  const words = text(card);
  for (const w of ["AS", "Anil's Suno Success", "4m", "Thread Context Unknown", "Anil’s MacBook Pro"])
    assert.ok(words.includes(w), `${w} missing from: ${words}`);
  assert.ok(!words.includes("✳"), "the agent's status glyph is dropped from the title");
  for (const id of ["thread-t1-space", "thread-t1-title", "thread-t1-machine"])
    assert.ok(byId(card, id).calls.some(([n]) => n === "truncate"), `${id} truncates`);
  assert.ok(text(byId(el, "thread-t4")).includes("devbox"), "a remote space shows its machine");
});

test("the agent icon carries a status dot for working, blocked and done", async () => {
  const { el } = await sidebar();
  const dot = (id) => walk(byId(el, id)).some((e) => e.calls.some(([n, v]) => n === "bg" && v === `theme:${id === "thread-t2-agent" ? "working" : "blocked"}`));
  assert.ok(dot("thread-t2-agent"), "working dot");
  assert.ok(dot("thread-t4-agent"), "blocked dot");
  assert.ok(!walk(byId(el, "thread-t1-agent")).some((e) => e.calls.some(([n, v]) => n === "bg" && /working|blocked|done/.test(String(v)))), "idle has no dot");
});

test("clicking a card shows its space and tab", async () => {
  const { el, c } = await sidebar();
  click(el, "thread-t4", c);
  assert.deepEqual(world.runs, [["space.select", { id: "s3" }], ["tab.select", { id: "t4" }]]);
});

const labels = () => world.execs.filter(([cmd, args]) => cmd === "hc" && args[0] === "label").map(([, args]) => [args[1], args[2].replace(/=\d+$/, "=<now>")]);

test("Settle labels that tab's terminals and mirrors it in Herdr; opening a settled row leaves it settled", async () => {
  const { view, el, c } = await sidebar();
  click(hover(view, el, "thread-t2", c), "thread-t2-settle", c);
  assert.deepEqual(labels(), [["a2", "herdr.settled=<now>"]]);
  assert.deepEqual(world.runs, [["tab.settle", { id: "t2" }]]);
  assert.ok(byId(byId(view.render(c), "settled"), "thread-t2"), "listed as settled at once");
  click(el, "thread-t3", c);
  assert.deepEqual(world.runs.slice(1), [["space.select", { id: "s2" }], ["tab.select", { id: "t3" }]]);
  assert.equal(labels().length, 1, "opening it writes no label (T3: it stays settled)");
});

// Feedback 2026-12-12: "learn how settle works in T3 and apply it here, also add an un-settle
// thread like in the [screenshot] if I want to recover a thread". T3Code (apps/web Sidebar.tsx,
// SidebarThreadRow.tsx, docs/user/thread-sidebar.md): a row shows its age, and hovering swaps it
// for Settle (the clock beside it is Snooze, which Herdr lacks); a settled row's age swaps for
// an Un-settle button; settling the open thread opens the next active one; an Undo toast
// follows; threads idle for 7 days settle by themselves unless working or waiting on you.
test("T3: the age shows until hover, then Settle takes its place; no clock", async () => {
  const { view, el, c } = await sidebar();
  assert.ok(!byId(el, "thread-t2-settle"), "no Settle before hover");
  assert.ok(!walk(byId(el, "thread-t2")).some((e) => e.calls.some(([n, v]) => n === "child" && v === "Settle")));
  const hovered = hover(view, el, "thread-t2", c);
  assert.match(text(byId(hovered, "thread-t2-settle")), /Settle/);
  assert.ok(!text(byId(hovered, "thread-t2")).includes("now"), "the age gives way");
});

test("T3: hovering a settled row shows Un-settle, which moves it back without opening it", async () => {
  const { view, el, c } = await sidebar();
  assert.ok(!byId(el, "thread-t3-unsettle"), "hidden until hover");
  const hovered = hover(view, el, "thread-t3", c);
  const btn = byId(hovered, "thread-t3-unsettle");
  assert.ok(btn.calls.some(([n, v]) => n === "tooltip" && v === "Un-settle thread"));
  click(hovered, "thread-t3-unsettle", c);
  assert.deepEqual(labels(), [["a3", "herdr.settled="]]);
  assert.match(world.execs.at(-1)[1][3], /^herdr\.unsettled=\d+$/, "un-settling dates it, so auto-settle waits 7 days again");
  assert.deepEqual(world.runs, [["tab.unsettle", { id: "t3" }]]);
  assert.ok(byId(byId(view.render(c), "threads-scroll"), "thread-t3"), "back in Active at once");
});

test("T3: settling the open thread opens the next active one first", async () => {
  const { view, el, c } = await sidebar();
  click(hover(view, el, "thread-t1", c), "thread-t1-settle", c);
  assert.deepEqual(world.runs, [["space.select", { id: "s3" }], ["tab.select", { id: "t4" }], ["tab.settle", { id: "t1" }]]);
  world.runs = [];
  world.spaces[2].tabs[0].active = false; world.spaces[2].active = false;
  world.spaces[0].active = false; world.spaces[2].active = true; world.spaces[2].tabs[0].active = true;
  const el2 = view.render(c);
  click(hover(view, el2, "thread-t4", c), "thread-t4-settle", c);
  assert.deepEqual(world.runs.slice(0, 2), [["space.select", { id: "s2" }], ["tab.select", { id: "t2" }]], "wraps to the top");
});

test("T3: settling shows a toast that un-settles the thread when clicked", async () => {
  const { view, el, c } = await sidebar();
  click(hover(view, el, "thread-t2", c), "thread-t2-settle", c);
  const n = world.notes.at(-1);
  assert.deepEqual(n.action, { name: "my-threads.undo-1" });
  assert.equal(n.timeout, 5000);
  view.command("undo-1");
  assert.deepEqual(labels().at(-1), ["a2", "herdr.settled="]);
});


// Feedback 2026-12-12: "and also a Settled section at the bottom" (T3Code's sidebar).
// Passing: Settled is outside the Active list's scroll, below it, shown even when empty; its
// rows are one line (mark, title, age); past 10 rows a "Show N more" row shows the rest.
test("Settled sits at the bottom, one line a thread, the newest ten first", async () => {
  for (let i = 0; i < 12; i++) {
    world.spaces[1].tabs.push(tab(`x${i}`, { settled: true, settled_at: NOW - (i + 1) * 3600000 }));
    world.terminals.push({ address: `ax${i}`, labels: { "herdr.settled": String(NOW - (i + 1) * 3600000) } });
    world.panes.push({ pane: `px${i}`, terminal: `ax${i}`, tab: `x${i}`, title: `Old thread ${i}`, name: null, cwd: "/y", branch: "fix", status: null, program: zsh, focused: false });
  }
  const { view, el, c } = await sidebar();
  const root = byId(el, "threads");
  assert.deepEqual(root.kids.map((k) => k.ids[0]), ["threads-scroll", "settled"], "Active scrolls, Settled below it");
  assert.ok(!byId(byId(el, "threads-scroll"), "thread-t3"), "settled threads are not in the Active list");
  assert.equal(walk(byId(el, "settled-list")).flatMap((e) => e.ids).filter((id) => /^thread-[^-]+$/.test(id)).length, 10);
  assert.match(text(byId(el, "settled-more")), /Show 3 more/);
  assert.ok(!byId(el, "thread-t3-machine"), "a settled row is one line");
  click(el, "settled-more", c);
  assert.ok(byId(view.render(c), "thread-x11"), "all of them once asked");
  world.spaces = []; world.panes = [];
  const empty = new Threads(); empty.init({}, c);
  assert.match(text(byId(empty.render(c), "settled-head")), /Settled\s+0/, "shown when empty");
});

test("Settled folds and stays folded", async () => {
  const { view, el, c } = await sidebar();
  click(el, "settled-head", c);
  const folded = view.render(c);
  assert.ok(!byId(folded, "thread-t3"), "folded");
  assert.ok(byId(folded, "thread-t2"), "Active stays");
  const again = new Threads(); again.init({}, c);
  assert.ok(!byId(again.render(c), "thread-t3"), "remembered");
});

test("the selected tab's card is marked", async () => {
  const { el } = await sidebar();
  assert.ok(byId(el, "thread-t1").calls.some(([n, v]) => n === "bg" && v === "theme:selected"));
  assert.ok(!byId(el, "thread-t2").calls.some(([n, v]) => n === "bg" && v === "theme:selected"));
});

test("initials: two letters, or a leading emoji", () => {
  assert.equal(initials("Anil's Suno Success"), "AS");
  assert.equal(initials("general-mobile-apps"), "GM");
  assert.equal(initials("glockenspiel"), "GL");
  assert.equal(initials("🚀 launch"), "🚀");
});

test("agent next/prev follow the card order", async () => {
  const seen = [], c = cx(), view = new Threads();
  view.init({}, c);
  view.publishOrder = (o) => seen.push(o);
  view.render(c);
  view.render(c);
  assert.equal(seen.length, 1, "published once while the order holds");
  assert.deepEqual(seen.at(-1), ["a2", "a1", "devbox/a4"]);
});

// Review 2026-12-12 (Codex): folded to the rail on macOS, nothing opened the sidebar again.
test("the rail has a button that opens the sidebar again", async () => {
  world.layout = { id: "root", type: "row", children: [{ id: "sidebar", type: "column", size: { px: 76 }, children: [] }] };
  world.shared["sidebar.width"] = 324;
  const { el, c } = await sidebar();
  assert.ok(byId(el, "thread-t2"), "the rail lists threads");
  click(el, "sidebar-widen", c);
  assert.deepEqual(world.runs.at(-1), ["layout.resize", { id: "sidebar", px: 324 }]);
});

// Review 2026-12-12 (Codex): in a split tab the blocked dot sat by the other agent's icon.
test("a split tab shows the agent that needs you, with its own status", async () => {
  world.panes.push({ pane: "p5", terminal: "a5", tab: "t1", title: "Approve rm -rf build?", name: null, cwd: "/x", branch: "main", status: "blocked", program: codex, focused: false });
  world.spaces[0].tabs[0].status = "blocked";
  const { el } = await sidebar();
  assert.ok(text(byId(el, "thread-t1-title")).includes("Approve rm -rf build?"));
  assert.ok(walk(byId(el, "thread-t1-agent")).some((e) => e.calls.some(([n, v]) => n === "bg" && v === "theme:blocked")));
});

// Review 2026-12-12 (Codex): Claude's hook title was dropped when the terminal title was a path.
test("the agent's hook title wins over a path in the terminal title", async () => {
  world.terminals[0].labels["claude.title"] = "Fix @mention filtering";
  const { el } = await sidebar();
  assert.equal(text(byId(el, "thread-t3-title")), "Fix @mention filtering");
});

test("a space without a color gets one no other space has", async () => {
  world.shared["space.colors"] = { s1: "ansi6", s2: "ansi3" };
  await sidebar();
  const c = world.shared["space.colors"];
  assert.ok(c.s3 && !["ansi6", "ansi3"].includes(c.s3), JSON.stringify(c));
});

// Feedback 2026-12-12: "I think the font can be smaller, like in T3", "the default needs to be
// proportional". Passing: at the default UI text size (13) a title is 14 and the space and
// machine lines 12, as in T3Code; a bigger UI text size scales every one of them alike.
const size = (el, id) => byId(el, id).calls.find(([n]) => n === "text_size")?.[1];
test("card text follows the UI text size, T3's sizes at the default", async () => {
  let { el } = await sidebar();
  assert.equal(size(el, "thread-t1-title"), 14);
  assert.equal(size(el, "thread-t1-space"), 12);
  assert.equal(size(el, "thread-t1-machine"), 12);
  world1();
  world.settings = { ui_font_size: 16 };
  ({ el } = await sidebar());
  const k = 16 / 13;
  assert.ok(Math.abs(size(el, "thread-t1-title") - 14 * k) < 0.01, String(size(el, "thread-t1-title")));
  assert.ok(Math.abs(size(el, "thread-t1-machine") - 12 * k) < 0.01, String(size(el, "thread-t1-machine")));
});

// Review 2026-12-12 (Codex): Settled could take the whole sidebar, and in a narrow sidebar with a
// big UI text size Settle ran past the card's edge.
test("Settled never takes more than about half the sidebar; a narrow card keeps Settle as an icon", async () => {
  world.layout = { id: "root", type: "row", children: [{ id: "sidebar", type: "column", size: { px: 200 }, children: [] }] };
  const { view, el, c } = await sidebar();
  assert.ok(byId(el, "settled").calls.some(([n, v]) => n === "max_h" && v === "45%"));
  const btn = byId(hover(view, el, "thread-t2", c), "thread-t2-settle");
  assert.ok(!text(btn).includes("Settle"), "no word");
  assert.ok(btn.calls.some(([n, v]) => n === "tooltip" && v === "Settle"), "tooltip");
});

// Review 2026-12-12 (Codex): a card that settled under the pointer kept its hover as a settled row.

test("a card that settles under the pointer is not a hovered settled row", async () => {
  const { view, el, c } = await sidebar();
  hover(view, el, "thread-t2", c);
  world.terminals.push({ address: "a2", labels: { "herdr.settled": String(NOW) } });
  assert.ok(!byId(view.render(c), "thread-t2-unsettle"));
});

// Feedback 2026-12-12: auto-settle lived in the sidebar and stopped while Herdr was closed ("thats
// bad design"); "herdr-task should be doing the auto-settle, perhaps a different task".
// Passing: the sidebar settles nothing by itself (`herdr-task settle` does, see
// test_auto_settle.py); it reads the herdr.settled label, shows agent activity since settling as
// Active at once, mirrors the label into Herdr's own settle, and labels tabs Herdr had settled.
test("the sidebar settles nothing by itself: herdr-task does", async () => {
  for (const x of world.spaces[0].tabs) x.changed_at = NOW - 30 * 86400000;
  world.spaces[0].active = false;
  await sidebar();
  assert.deepEqual(labels(), []);
  assert.ok(!world.runs.some(([n]) => n === "tab.settle"));
});

test("a label settles a thread on every window; Herdr's own settle follows it", async () => {
  world.terminals.push({ address: "devbox/a4", labels: { "herdr.settled": String(NOW - 1000) } });
  world.spaces[1].tabs[1].settled = false; // t3 labeled but shown elsewhere as active
  const { el } = await sidebar();
  await settle();
  assert.ok(byId(byId(el, "settled"), "thread-t4"), "t4 is settled by its label");
  assert.deepEqual(world.runs.filter(([n]) => n.startsWith("tab.")).sort(), [["tab.settle", { id: "t3" }], ["tab.settle", { id: "t4" }]]);
});

test("Herdr's settle without the label is undone; the open tab is left to Herdr", async () => {
  world.terminals = [];
  localStorage.setItem("threads.labels.migrated", "1");
  world.spaces[2].tabs[0].settled = true; // t4: settled in Herdr only
  world.terminals.push({ address: "a1", labels: { "herdr.settled": String(NOW) } }); // t1: open
  const { el } = await sidebar();
  await settle();
  assert.deepEqual(world.runs.filter(([n]) => n.startsWith("tab.")).sort(), [["tab.unsettle", { id: "t3" }], ["tab.unsettle", { id: "t4" }]]);
  assert.ok(byId(byId(el, "settled"), "thread-t1"), "the open thread stays listed as settled");
});

test("agent activity after settling shows the thread as active before the daemon clears the label", async () => {
  world.terminals.push({ address: "a2", labels: { "herdr.settled": String(NOW - 60000) } });
  world.agents[1].since = NOW - 1000; // working since after it was settled
  const { el } = await sidebar();
  assert.ok(byId(byId(el, "threads-scroll"), "thread-t2"));
});

test("tabs Herdr settled before the label existed are labeled once", async () => {
  world.terminals = [];
  const { view } = await sidebar();
  assert.deepEqual(labels(), [["a3", `herdr.settled=<now>`]]);
  assert.ok(byId(byId(view.render(cx()), "settled"), "thread-t3"));
  assert.equal(localStorage.getItem("threads.labels.migrated"), "1");
});

// Review 2026-12-12 (Codex) on the label build: a failed label write left the sidebar wrong; any
// agent status change after settling is activity, not only a loud one; each Undo toast must undo
// its own thread.
test("a failed label write goes back to what core says", async () => {
  const { view, el, c } = await sidebar();
  world.exec = (cmd, args) => (cmd === "hc" && args[0] === "label" ? { code: 1, stdout: "", stderr: "no such terminal" } : null);
  click(hover(view, el, "thread-t2", c), "thread-t2-settle", c);
  await settle();
  assert.ok(byId(byId(view.render(c), "threads-scroll"), "thread-t2"), "still active");
});

test("an agent that worked and went idle after settling brings the thread back", async () => {
  world.agents[0].since = NOW; // a1 in t1, idle now, reported after the label
  world.terminals.push({ address: "a1", labels: { "herdr.settled": String(NOW - 60000) } });
  const { el } = await sidebar();
  assert.ok(byId(byId(el, "threads-scroll"), "thread-t1"));
});

test("each Undo toast un-settles its own thread", async () => {
  const { view, el, c } = await sidebar();
  click(hover(view, el, "thread-t2", c), "thread-t2-settle", c);
  click(hover(view, view.render(c), "thread-t4", c), "thread-t4-settle", c);
  world.terminals.push({ address: "a2", labels: { "herdr.settled": String(NOW) } }, { address: "devbox/a4", labels: { "herdr.settled": String(NOW) } });
  view.command("undo-1");
  assert.deepEqual(labels().at(-1), ["a2", "herdr.settled="]);
});
