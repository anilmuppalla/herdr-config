// Feedback 2026-12-10: "the general code space new terminal should start with main, but it
// does not". A new terminal in `general-code` opened in an OPE-54 worktree: Herdr's plain
// tab.new starts in the space's focused pane's folder, and that pane was a worktree agent.
// Passing: the + menu's Terminal and cmd-t (my-tabs.new-tab) start in the space's own folder.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { reset, world, cx, settle } from "herdr";
import { click } from "gpui-kit";
import Tabs from "../mods/my-tabs/main.js";
import NewMenu from "../mods/my-new-menu/main.js";

const MAIN = "/Users/test/Code/glockenspiel";
const WORKTREE = `${MAIN}/.claude/worktrees/ope-54-midi-model-selector`;

beforeEach(() => reset({
  spaces: [{ id: "s1", name: "general-code", active: true, folder: MAIN, machine: null, tabs: [{ id: "tb1", name: "1", active: true }] }],
  panes: [{ pane: "p1", tab: "tb1", terminal: "t1", focused: true, cwd: WORKTREE }],
  focused: { space: "s1", tab: "tb1", pane: "p1", terminal: "t1", cwd: WORKTREE },
}));

const newTabs = () => world.runs.filter(([name]) => name === "tab.new").map(([, args]) => args);

test("cmd-t (my-tabs.new-tab) opens the terminal in the space's folder, not the focused worktree", async () => {
  world.commands.push("new-tab");
  const c = cx();
  new Tabs().init({}, c);
  await settle(c);
  assert.deepEqual(newTabs(), [{ space: "s1", folder: MAIN }]);
});

test("the + menu's Terminal row opens the terminal in the space's folder", () => {
  const c = cx();
  const menu = new NewMenu();
  menu.init({}, c);
  click(menu.render(c), "terminal", c);
  assert.deepEqual(newTabs(), [{ space: "s1", folder: MAIN }]);
});
