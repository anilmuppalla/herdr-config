// Feedback 2026-12-12: "given that the vertical side bar is activity based, I think the terminal
// focus can simply be 1 terminal, instead of all the terminals in the space as horizontally
// arranged". The top bar listed every tab of the space; the threads sidebar already switches
// between them. Anil chose a title bar.
// Passing: the top bar shows only the selected thread (its session name, status and close),
// draws no other tab of the space and has no sideways scroll; + still opens the new menu.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { reset, world, cx } from "herdr";
import { byId, text, walk, click } from "gpui-kit";
import Tabs from "../mods/my-tabs/main.js";

const tabs = [
  { id: "a", name: "1", named: false, active: false, settled: false, status: "idle" },
  { id: "b", name: "2", named: false, active: true, settled: false, status: "working" },
  { id: "c", name: "fix login", named: true, active: false, settled: false, status: "blocked" },
];

beforeEach(() => reset({
  spaces: [{ id: "s1", active: true, folder: "/code", tabs }],
  panes: [
    { pane: "pa", tab: "a", terminal: "t1", program: { name: "Claude Code", key: "claude", agent: true }, title: "Older thread" },
    { pane: "pb", tab: "b", terminal: "t2", program: { name: "Codex", key: "codex", agent: true }, title: "Codex" },
    { pane: "pc", tab: "c", terminal: "t3", program: { name: "Cursor", key: "cursor", agent: true }, title: "Cursor" },
  ],
  terminals: [{ address: "t2", labels: { "claude.title": "Terminal focus on single terminal" } }],
  layout: { id: "root", type: "row", children: [] },
  theme: new Proxy({}, { get: (_, k) => `theme:${String(k)}` }),
}));

function bar() {
  const c = cx(), view = new Tabs();
  view.init({}, c);
  return { el: view.render(c), c };
}

test("the bar shows only the selected thread, not every tab of the space", () => {
  const { el } = bar();
  assert.ok(text(el).includes("Terminal focus on single terminal"), text(el));
  assert.ok(!text(el).includes("Older thread"), text(el));
  assert.ok(!text(el).includes("fix login"), text(el));
  assert.ok(!byId(el, "tab-a"));
  assert.ok(!byId(el, "tab-c"));
  assert.ok(!walk(el).some((e) => e.calls.some(([n]) => n === "overflow_x_scrollbar" || n === "overflow_x_scroll")), "scrolls");
});

test("the title keeps the thread's status and close, and + still opens the new menu", () => {
  const { el, c } = bar();
  assert.ok(walk(byId(el, "title")).some((e) => e.calls.some(([n]) => n === "spin")), "no working spinner");
  click(el, "close-b", c);
  assert.deepEqual(world.runs.filter(([n]) => n === "tab.close"), [["tab.close", { id: "b" }]]);
  click(el, "tab-new", c);
  assert.ok(world.overlays.some((o) => o.mod === "my-new-menu"));
});

// Feedback 2026-12-12: "the plus can be closer to the tab - like chrome tabs". The title
// stretched across the bar and pushed + to the far right.
// Passing: the title takes only its own width, + comes right after it, and the bar's free
// space sits after +.
test("+ sits right after the title, as in Chrome", () => {
  const { el } = bar();
  const row = walk(el).find((e) => e.kids.includes(byId(el, "title")));
  const at = row.kids.indexOf(byId(el, "title"));
  assert.equal(row.kids[at + 1], byId(el, "tab-new"), "+ is not next to the title");
  assert.ok(!byId(el, "title").calls.some(([n]) => n === "flex_1"), "the title stretches");
  assert.ok(row.kids.slice(at + 2).some((k) => k?.calls?.some(([n]) => n === "flex_1")), "no space after +");
});
