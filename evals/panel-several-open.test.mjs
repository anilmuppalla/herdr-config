// Feedback 2026-12-12: "the side panel can only open one of the panes". Anil wants several of
// Files, Changes, PRs, Sources, Schedules and Notes open at once, stacked top to bottom, and the
// closed panel to stay the icon rail.
// Passing: the layout's panel body is a column of blocks; a panel button shows or hides its own
// block without touching the others; hiding the last one folds the panel to the rail; a rail
// icon opens the panel with that block shown; Sources and Schedules count as on screen when
// shown beside another panel.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { reset, world, cx } from "herdr";
import { click, byId } from "gpui-kit";
import Tabs from "../mods/my-tabs/main.js";

const IDS = ["files", "changes", "prs", "sources", "schedules", "notes"];
const panel = (shown, open = true) => ({ id: "root", type: "row", children: [
  { id: "panel", type: "column", size: { px: open ? 400 : 44 }, children: [
    { id: "panel-head", type: "block" },
    { id: "panel-body", type: "column", hidden: !open, children: IDS.map((id) => ({ id, type: "block", hidden: !shown.includes(id) })) },
  ] },
] });

beforeEach(() => reset({ props: { part: "panel-head" }, shared: { "workspace.panels": ["files", "changes"] } }));

function head(layout) {
  world.layout = layout;
  const c = cx(), view = new Tabs();
  view.init({ part: "panel-head" }, c);
  return { c, el: view.render(c) };
}
const ran = (name, id) => world.runs.some(([n, a]) => n === name && a.id === id);

test("the layout's panel body is a column holding every panel", () => {
  const layout = JSON.parse(readFileSync(new URL("../layouts/my-layout.json", import.meta.url)));
  const find = (n, id) => n?.id === id ? n : (n?.children ?? []).map((k) => find(k, id)).find(Boolean);
  const body = find(layout, "panel-body");
  assert.equal(body.type, "column");
  assert.deepEqual(body.children.map((k) => k.id), IDS);
});

test("a hidden panel's button shows it beside the open ones", () => {
  const { el, c } = head(panel(["files"]));
  click(el, "panel-changes", c);
  assert.ok(ran("layout.show", "changes"), JSON.stringify(world.runs));
  assert.ok(!ran("layout.hide", "files"), "files stays open");
});

test("a shown panel's button hides only that panel", () => {
  const { el, c } = head(panel(["files", "changes"]));
  click(el, "panel-files", c);
  assert.ok(ran("layout.hide", "files"));
  assert.ok(!ran("layout.hide", "panel-body"), "the panel stays open");
});

test("hiding the last shown panel folds the panel to the rail", () => {
  const { el, c } = head(panel(["changes"]));
  click(el, "panel-changes", c);
  assert.ok(ran("layout.hide", "panel-body"));
  assert.ok(world.runs.some(([n, a]) => n === "layout.resize" && a.id === "panel" && a.px === 44));
});

test("closed, the panel is the icon rail and an icon opens the panel with that one shown", () => {
  const { el, c } = head(panel(["files"], false));
  assert.ok(byId(el, "panel-rail-scroll"), "rail");
  click(el, "panel-notes", c);
  assert.ok(ran("layout.show", "panel-body"));
  assert.ok(ran("layout.show", "notes"));
});

for (const id of ["sources", "schedules"]) {
  test(`${id} counts as on screen when shown beside another panel`, async () => {
    world.layout = panel(["files", id]);
    const mod = await import(`../mods/my-${id}/main.js`);
    assert.equal(mod.onScreen(), true);
  });
}

// Review 2026-12-12: a rail icon reopened the panels shown before beside the one clicked, and a
// shown panel without a button (Files turned off) could not be hidden.
test("a rail icon opens only its panel; the toggle brings back the ones shown before", () => {
  let { el, c } = head(panel(["files", "changes"], false));
  click(el, "panel-notes", c);
  assert.ok(ran("layout.hide", "files") && ran("layout.hide", "changes") && ran("layout.show", "notes"), JSON.stringify(world.runs));
  world.runs.length = 0;
  ({ el, c } = head(panel(["files", "changes"], false)));
  click(el, "panel-toggle", c);
  assert.ok(ran("layout.show", "panel-body") && !ran("layout.hide", "files"), JSON.stringify(world.runs));
});

test("opening with only a button-less panel shown swaps it for the first panel with a button", () => {
  world.shared["workspace.panels"] = ["changes"];
  const { el, c } = head(panel(["files"], false));
  click(el, "panel-toggle", c);
  assert.ok(ran("layout.hide", "files") && ran("layout.show", "changes"), JSON.stringify(world.runs));
});
