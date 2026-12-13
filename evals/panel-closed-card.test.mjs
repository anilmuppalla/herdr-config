// Feedback 2026-12-12: "can you make the closed view like this", with a screenshot of a card:
// the machine with a folder button, Open in Cursor, the branch, publishing, and Changes with
// "Uncommitted +0 −0". Anil chose the card to replace the 44px icon rail of the closed right panel.
// Passing: closed, the panel is CLOSED_PX wide and draws that card; each row does what it says
// (opens its panel, opens Cursor, lists worktrees), and Changes shows the space's diff counts.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { reset, world, cx, settle } from "herdr";
import { click, byId, text } from "gpui-kit";
import Tabs from "../mods/my-tabs/main.js";

const FOLDER = "/Users/test/Code/glockenspiel";
const closed = { id: "root", type: "row", children: [
  { id: "panel", type: "column", size: { px: 44 }, children: [
    { id: "panel-head", type: "block", size: { weight: 1 } },
    { id: "panel-body", type: "stack", hidden: true, active: "files", children: [] },
  ] },
] };

beforeEach(() => reset({
  props: { part: "panel-head" },
  layout: closed,
  spaces: [{ id: "s1", name: "general-code", active: true, folder: FOLDER, branch: "main", machine: null, tabs: [{ id: "tb1", active: true }] }],
  panes: [{ pane: "p1", tab: "tb1", terminal: "t1", focused: true, cwd: FOLDER, branch: "main" }],
  focused: { space: "s1", tab: "tb1", pane: "p1", terminal: "t1", cwd: FOLDER },
  exec: (cmd, args) => (cmd !== "git" ? null
    : args.includes("--shortstat") ? { code: 0, stdout: " 3 files changed, 12 insertions(+), 4 deletions(-)\n", stderr: "" }
    : args.includes("--porcelain") ? { code: 0, stdout: " M a.js\n M b.js\n M c.js\n?? new.js\n", stderr: "" } : null),
}));

async function card() {
  const c = cx(), view = new Tabs();
  view.init({ part: "panel-head" }, c);
  await settle(c);
  return { c, view, el: view.render(c) };
}

test("closed, the panel widens from the old 44px rail to the card's width", async () => {
  await card();
  const resize = world.runs.find(([name, a]) => name === "layout.resize" && a.id === "panel");
  assert.ok(resize && resize[1].px >= 260, `panel resized: ${JSON.stringify(resize)}`);
});

test("the card names the machine, Cursor, the branch and the space's uncommitted changes", async () => {
  const { el } = await card();
  const words = text(el);
  for (const want of ["This computer", "Open in Cursor", "main", "Pull requests", "Changes", "Uncommitted", "+12", "−4"])
    assert.ok(words.includes(want), `missing "${want}" in: ${words}`);
});

test("each row opens what it names", async () => {
  const { el, c } = await card();
  for (const [id, child] of [["card-files", "files"], ["card-changes", "changes"], ["card-prs", "prs"], ["card-sources", "sources"], ["card-schedules", "schedules"]]) {
    world.runs.length = 0;
    click(el, id, c);
    assert.ok(world.runs.some(([n, a]) => n === "layout.select" && a.child === child), `${id} → ${JSON.stringify(world.runs)}`);
    assert.ok(world.runs.some(([n, a]) => n === "layout.show" && a.id === "panel-body"), `${id} opens the panel`);
  }
  click(el, "card-branch", c);
  assert.deepEqual(world.overlays.at(-1)?.props, { space: "s1", folder: FOLDER, action: "open" });
  world.execs.length = 0;
  click(el, "card-cursor", c);
  assert.ok(world.execs.some(([cmd, args]) => cmd === "sh" && args.includes(FOLDER)), JSON.stringify(world.execs));
});

test("Open in Cursor is left out for a space on another machine", async () => {
  world.spaces[0].machine = "vps";
  const { el } = await card();
  assert.equal(byId(el, "card-cursor"), undefined);
  assert.ok(text(el).includes("vps"));
});

test("a folder with only untracked files still shows Uncommitted", async () => {
  world.exec = (cmd, args) => (cmd === "git" && args.includes("--porcelain") ? { code: 0, stdout: "?? new.js\n", stderr: "" } : null);
  const { el } = await card();
  assert.ok(text(el).includes("Uncommitted"), text(el));
});
