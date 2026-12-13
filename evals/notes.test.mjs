// Request 2026-12-12: "I want to take notes - can you add a rich markdown editor to the side
// panel?" Passing: Notes is a panel in the right side panel; notes are Markdown files in
// ~/notes; the toolbar formats the selection; typing is saved after a pause; a note changed
// on disk is never overwritten without asking.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { reset, world, cx, settle } from "herdr";
import { byId, click } from "gpui-kit";
import Notes, { SAVE_MS, cleanName } from "../mods/my-notes/main.js";
import * as format from "../mods/my-notes/format.js";
import Tabs from "../mods/my-tabs/main.js";

const DIR = "/home/test/notes";

beforeEach(() => reset({
  files: { [`${DIR}/Ideas.md`]: "# Ideas\n\nfirst\n" },
  exec: (cmd, args) => cmd === "/bin/ls" && args.at(-1) === DIR
    ? { code: 0, stdout: Object.keys(world.files).filter((p) => p.startsWith(`${DIR}/`)).map((p) => p.slice(DIR.length + 1)).join("\n") + "\n", stderr: "" }
    : null,
}));

/** A context whose timers wait until the eval fires them. */
function timedCx() {
  const c = cx(), pending = [];
  c.timer.after = (ms, fn) => pending.push({ ms, fn });
  c.fire = () => pending.splice(0).forEach(({ fn }) => fn(c));
  return c;
}

async function openNotes() {
  const c = timedCx(), view = new Notes();
  view.init({}, c);
  await settle(c);
  return { c, view };
}

function type(view, c, text) {
  view.editor.set_selected_range({ start: view.editor.value().length, end: view.editor.value().length });
  view.editor.replace(text);
  view.editor.emit("change", c);
}

test("Notes is a button in the side panel and a block in its stack", () => {
  const layout = JSON.parse(readFileSync(new URL("../layouts/my-layout.json", import.meta.url)));
  const find = (n, id) => n?.id === id ? n : (n?.children ?? []).map((k) => find(k, id)).find(Boolean);
  assert.equal(find(layout, "panel-body").children.find((k) => k.id === "notes")?.content?.mod, "my-notes");
  world.props = { part: "panel-head" };
  world.layout = layout;
  const c = cx(), tabs = new Tabs();
  tabs.init({ part: "panel-head" }, c);
  click(tabs.render(c), "panel-notes", c);
  assert.deepEqual(world.runs.find(([n]) => n === "layout.select")?.[1], { stack: "panel-body", child: "notes" });
});

test("opens the latest note from ~/notes in a Markdown editor", async () => {
  const { view } = await openNotes();
  assert.equal(view.current, "Ideas");
  assert.equal(view.editor.value(), "# Ideas\n\nfirst\n");
  assert.equal(view.editor.options.language, "markdown");
});

test("typing is saved to the file after a pause", async () => {
  const { c, view } = await openNotes();
  type(view, c, "second\n");
  assert.equal(world.files[`${DIR}/Ideas.md`], "# Ideas\n\nfirst\n", "not saved on every keystroke");
  c.fire();
  await settle(c);
  assert.equal(world.files[`${DIR}/Ideas.md`], "# Ideas\n\nfirst\nsecond\n");
  assert.ok(SAVE_MS <= 1500);
});

test("a note changed on disk is not overwritten; Keep mine writes it after asking", async () => {
  const { c, view } = await openNotes();
  world.files[`${DIR}/Ideas.md`] = "# Ideas\n\nfrom another editor\n";
  type(view, c, "mine\n");
  c.fire();
  await settle(c);
  assert.equal(world.files[`${DIR}/Ideas.md`], "# Ideas\n\nfrom another editor\n");
  const ui = view.render(c);
  assert.ok(byId(ui, "conflict-keep") && byId(ui, "conflict-reload"));
  click(ui, "conflict-keep", c);
  await settle(c);
  assert.equal(world.files[`${DIR}/Ideas.md`], "# Ideas\n\nfirst\nmine\n");
});

test("Reload drops unsaved edits and shows the file as it is on disk", async () => {
  const { c, view } = await openNotes();
  world.files[`${DIR}/Ideas.md`] = "theirs\n";
  type(view, c, "mine\n");
  c.fire();
  await settle(c);
  click(view.render(c), "conflict-reload", c);
  await settle(c);
  assert.equal(view.editor.value(), "theirs\n");
  assert.equal(world.files[`${DIR}/Ideas.md`], "theirs\n");
  assert.equal(view.conflict, false);
});

test("a new note is a file in ~/notes starting with its name as a heading", async () => {
  const { c, view } = await openNotes();
  await view.create("Plan / Q1", c);
  assert.equal(world.files[`${DIR}/Plan - Q1.md`], "# Plan - Q1\n\n");
  assert.equal(view.current, "Plan - Q1");
  assert.equal(cleanName("../secret.md"), "-secret", "no paths outside ~/notes");
});

test("toolbar buttons format the selection", async () => {
  const { c, view } = await openNotes();
  view.editor.set_selected_range({ start: 9, end: 14 }); // "first"
  click(view.render(c), "tool-bold", c);
  assert.equal(view.editor.value(), "# Ideas\n\n**first**\n");
  assert.deepEqual(view.editor.selected_range(), { start: 11, end: 16 });
  click(view.render(c), "tool-bold", c);
  assert.equal(view.editor.value(), "# Ideas\n\nfirst\n", "bold again removes it");
});

test("formatting edits", () => {
  const ed = (fn, text, start, end) => format.apply(text, fn(text, { start, end }));
  assert.equal(ed((s, r) => format.wrap(s, r, "*"), "a b", 2, 3), "a *b*");
  assert.equal(ed(format.heading, "title", 0, 0), "# title");
  assert.equal(ed(format.heading, "## title", 3, 3), "### title");
  assert.equal(ed(format.heading, "### title", 0, 0), "title");
  assert.equal(ed((s, r) => format.prefixLines(s, r, "- [ ] "), "a\nb\nc", 0, 3), "- [ ] a\n- [ ] b\nc");
  assert.equal(ed((s, r) => format.prefixLines(s, r, "- "), "- a\n- b", 0, 7), "a\nb");
  const link = format.link("see docs", { start: 4, end: 8 });
  assert.equal(format.apply("see docs", link), "see [docs](https://)");
  assert.equal(format.apply("see docs", link).slice(link.select.start, link.select.end), "https://");
  assert.equal(ed(format.code, "x = 1", 0, 5), "`x = 1`");
  assert.equal(ed(format.code, "a\nb", 0, 3), "```\na\nb\n```");
});

test("Preview renders the note as Markdown", async () => {
  const { c, view } = await openNotes();
  click(view.render(c), "mode-preview", c);
  assert.equal(view.preview, true);
  assert.ok(JSON.stringify(view.render(c).kids).includes("first"));
});
