// Feedback 2026-12-12: the open side panel's buttons (Files, Changes, PRs, Sources, Schedules,
// Notes) scrolled sideways: "it has a scroll, but I think we can replace it". Anil chose icons
// only, and "the one selected should be obvious".
// Passing: open, the bar is icons with their names as tooltips, no labels and no scroll area;
// a shown panel's button has the accent border and accent icon, the others don't.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { reset, world, cx } from "herdr";
import { byId, text, walk } from "gpui-kit";
import Tabs from "../mods/my-tabs/main.js";

const IDS = ["files", "changes", "prs", "sources", "schedules", "notes"];
const layout = (shown) => ({ id: "root", type: "row", children: [
  { id: "panel", type: "column", size: { px: 300 }, children: [
    { id: "panel-head", type: "block" },
    { id: "panel-body", type: "column", children: IDS.map((id) => ({ id, type: "block", hidden: !shown.includes(id) })) },
  ] },
] });

beforeEach(() => reset({
  props: { part: "panel-head" }, shared: { "workspace.panels": ["files", "changes"] },
  theme: new Proxy({}, { get: (_, k) => `theme:${String(k)}` }),
}));

function head(shown) {
  world.layout = layout(shown);
  const c = cx(), view = new Tabs();
  view.init({ part: "panel-head" }, c);
  return view.render(c);
}
const uses = (el, method, color) => walk(el).some((e) => e.calls.some(([n, v]) => n === method && v === color));

test("the open bar is icons with tooltips: no labels, no sideways scroll", () => {
  const el = head(["files"]);
  for (const label of ["Files", "Changes", "PRs", "Sources", "Schedules", "Notes"])
    assert.ok(!text(el).includes(label), `label ${label} drawn: ${text(el)}`);
  assert.ok(!walk(el).some((e) => e.calls.some(([n]) => n === "overflow_x_scrollbar" || n === "overflow_x_scroll")), "scrolls");
  assert.ok(byId(el, "panel-notes").calls.some(([n, v]) => n === "tooltip" && v === "Notes"));
});

test("shown panels are marked with the accent; hidden ones are not", () => {
  const el = head(["files", "notes"]);
  for (const id of ["files", "notes"]) {
    assert.ok(uses(byId(el, `panel-${id}`), "border_color", "theme:accent"), `${id} border`);
    assert.ok(uses(byId(el, `panel-${id}`), "text_color", "theme:accent"), `${id} icon`);
  }
  for (const id of ["changes", "prs"]) {
    assert.ok(!uses(byId(el, `panel-${id}`), "border_color", "theme:accent"), `${id} border`);
    assert.ok(!uses(byId(el, `panel-${id}`), "text_color", "theme:accent"), `${id} icon`);
  }
});

// Review 2026-12-12: fixed-width buttons ran past a panel narrower than the bar, out of reach.
test("open, the buttons can shrink to fit a narrow panel", () => {
  const el = head(["files"]);
  for (const id of IDS) assert.ok(byId(el, `panel-${id}`).calls.some(([n, v]) => n === "min_w" && v === 0), id);
});
