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
  exec: (cmd, args) => (cmd === "sh" && args[2] === "ls" && args[3] === DIR ? { code: 0, stdout: listing(), stderr: "" } : null),
}));

// What listing ~/notes prints: notes at the top and in space folders, newest first.
const listing = () => Object.keys(world.files).filter((p) => p.startsWith(`${DIR}/`) && p.endsWith(".md"))
  .map((p) => p.slice(DIR.length + 1)).filter((p) => p.split("/").length <= 2 && !p.startsWith(".")).join("\n") + "\n";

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

test("Notes is a button in the side panel and a block in its column", () => {
  const layout = JSON.parse(readFileSync(new URL("../layouts/my-layout.json", import.meta.url)));
  const find = (n, id) => n?.id === id ? n : (n?.children ?? []).map((k) => find(k, id)).find(Boolean);
  assert.equal(find(layout, "panel-body").children.find((k) => k.id === "notes")?.content?.mod, "my-notes");
  world.props = { part: "panel-head" };
  world.layout = layout;
  const c = cx(), tabs = new Tabs();
  tabs.init({ part: "panel-head" }, c);
  click(tabs.render(c), "panel-notes", c);
  assert.ok(world.runs.some(([n, a]) => n === "layout.show" && a.id === "notes"));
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

// Codex review of the first build, 2026-12-12: each finding below failed before its fix.
test("review: switching notes during a conflict keeps the unsaved edits and the banner", async () => {
  const { c, view } = await openNotes();
  world.files[`${DIR}/Other.md`] = "other\n";
  world.files[`${DIR}/Ideas.md`] = "changed elsewhere\n";
  type(view, c, "mine\n");
  c.fire();
  await settle(c);
  await view.open("Other", c);
  assert.equal(view.current, "Ideas");
  assert.equal(view.conflict, true);
  assert.ok(view.editor.value().endsWith("mine\n"));
});

/** Holds reads of `path` (only the first `count` of them, if given) until the returned
 *  function is called. */
function holdReads(path, count = Infinity) {
  let release;
  const held = new Promise((r) => { release = r; });
  world.slowRead = (p) => (p === path && count-- > 0 ? held : null);
  return () => { world.slowRead = null; release(); };
}

test("review: a slow open of one note does not replace a note opened after it", async () => {
  const { c, view } = await openNotes();
  world.files[`${DIR}/B.md`] = "b\n";
  world.files[`${DIR}/C.md`] = "c\n";
  const release = holdReads(`${DIR}/B.md`);
  const b = view.open("B", c);
  await view.open("C", c);
  release();
  await b;
  assert.equal(view.current, "C");
  assert.equal(view.editor.value(), "c\n");
});

test("review: two autosaves in a row do not report a false conflict", async () => {
  const { c, view } = await openNotes();
  type(view, c, "one\n");
  const first = view.save();
  type(view, c, "two\n");
  const second = view.save();
  await Promise.all([first, second]);
  assert.equal(view.conflict, false);
  assert.equal(world.files[`${DIR}/Ideas.md`], "# Ideas\n\nfirst\none\ntwo\n");
});

test("review: Keep mine on one note does not touch a note opened meanwhile", async () => {
  const { c, view } = await openNotes();
  world.files[`${DIR}/B.md`] = "b\n";
  world.files[`${DIR}/Ideas.md`] = "theirs\n";
  type(view, c, "mine\n");
  c.fire();
  await settle(c);
  const release = holdReads(`${DIR}/Ideas.md`);
  const keep = view.keepMine(c);
  await view.open("B", c, { discard: true }); // Reload, then B, picked before the read came back
  release();
  await keep;
  assert.equal(world.files[`${DIR}/Ideas.md`], "theirs\n", "A is only overwritten while it is open");
  type(view, c, "more\n");
  await view.save();
  assert.equal(view.conflict, false);
  assert.equal(world.files[`${DIR}/B.md`], "b\nmore\n");
});

test("review: a note deleted elsewhere is created again on save, not a conflict", async () => {
  const { c, view } = await openNotes();
  delete world.files[`${DIR}/Ideas.md`];
  await view.open("Ideas", c, { discard: true });
  type(view, c, "fresh\n");
  await view.save();
  assert.equal(view.conflict, false);
  assert.equal(world.files[`${DIR}/Ideas.md`], "fresh\n");
});

test("review: Italic inside bold adds italic instead of removing the bold", () => {
  const t = "**word**";
  assert.equal(format.apply(t, format.wrap(t, { start: 2, end: 6 }, "*")), "***word***");
  assert.equal(format.apply(t, format.wrap(t, { start: 0, end: 8 }, "*")), "***word***");
  const both = "***word***";
  assert.equal(format.apply(both, format.wrap(both, { start: 3, end: 7 }, "*")), "**word**");
  assert.equal(format.apply(both, format.wrap(both, { start: 3, end: 7 }, "**")), "*word*");
});

test("review: Heading at the start of a note that begins with a blank line", () => {
  const e = format.heading("\ntitle", { start: 0, end: 0 });
  assert.ok(e.start <= e.end);
  assert.equal(format.apply("\ntitle", e), "# \ntitle");
});

test("review: Code keeps backticks in the selection inside one code span", () => {
  const t = "use `x` now";
  assert.equal(format.apply(t, format.code(t, { start: 0, end: t.length })), "``use `x` now``");
  const fenced = "a\n```\nb";
  assert.equal(format.apply(fenced, format.code(fenced, { start: 0, end: fenced.length })), "````\na\n```\nb\n````");
});

// Codex re-review of the fixes, 2026-12-12.
test("re-review: switching notes when the save finds an external edit keeps the draft", async () => {
  const { c, view } = await openNotes();
  world.files[`${DIR}/Other.md`] = "other\n";
  world.files[`${DIR}/Ideas.md`] = "theirs\n";
  type(view, c, "mine\n"); // no autosave yet
  await view.open("Other", c);
  assert.equal(view.current, "Ideas");
  assert.equal(view.conflict, true);
  assert.ok(view.editor.value().endsWith("mine\n"));
});

test("re-review: an old Keep mine does not accept a newer conflict", async () => {
  const { c, view } = await openNotes();
  world.files[`${DIR}/Ideas.md`] = "theirs\n";
  type(view, c, "mine\n");
  await view.save();
  const release = holdReads(`${DIR}/Ideas.md`, 1);
  const keep = view.keepMine(c);
  await view.open("Ideas", c, { discard: true }); // Reload while Keep mine reads
  world.files[`${DIR}/Ideas.md`] = "theirs again\n";
  type(view, c, "mine again\n");
  await view.save(); // a new conflict
  release();
  await keep;
  assert.equal(view.conflict, true);
  assert.equal(world.files[`${DIR}/Ideas.md`], "theirs again\n");
});

test("re-review: a note deleted while open is created again by the next save", async () => {
  const { c, view } = await openNotes();
  delete world.files[`${DIR}/Ideas.md`];
  type(view, c, "still here\n");
  await view.save();
  assert.equal(view.conflict, false);
  assert.equal(world.files[`${DIR}/Ideas.md`], "# Ideas\n\nfirst\nstill here\n");
});

test("re-review: Code on a selected code span removes it", () => {
  const code = (t) => format.apply(t, format.code(t, { start: 0, end: t.length }));
  assert.equal(code("`x`"), "x");
  assert.equal(code("``a `b` c``"), "a `b` c");
  assert.equal(code("`` `x` ``"), "`x`");
});

test("re-review: Code next to unselected backticks makes one span with them", () => {
  const t = "``use `x` now";
  assert.equal(format.apply(t, format.code(t, { start: 2, end: t.length })), "``` ``use `x` now ```");
});

test("re-review: Code on a huge selection full of backticks still works", () => {
  const t = "a`".repeat(150000);
  assert.doesNotThrow(() => format.code(t, { start: 0, end: t.length }));
});

// Codex third pass, 2026-12-12.
test("third pass: typing while the next note loads is saved, and a conflict stops the switch", async () => {
  const { c, view } = await openNotes();
  world.files[`${DIR}/B.md`] = "b\n";
  let release = holdReads(`${DIR}/B.md`);
  let opening = view.open("B", c);
  await settle(c);
  type(view, c, "typed while loading\n");
  release();
  await opening;
  assert.equal(world.files[`${DIR}/Ideas.md`], "# Ideas\n\nfirst\ntyped while loading\n");
  assert.equal(view.current, "B");

  await view.open("Ideas", c);
  release = holdReads(`${DIR}/B.md`);
  opening = view.open("B", c);
  await settle(c);
  world.files[`${DIR}/Ideas.md`] = "theirs\n";
  type(view, c, "draft\n");
  release();
  await opening;
  assert.equal(view.current, "Ideas");
  assert.equal(view.conflict, true);
  assert.ok(view.editor.value().endsWith("draft\n"));
});

test("third pass: Code on two separate code spans wraps them instead of breaking both", () => {
  const t = "`a` and `b`";
  assert.equal(format.apply(t, format.code(t, { start: 0, end: t.length })), "`` `a` and `b` ``");
});

// Seen in the app 2026-12-12: the closed side panel's card listed Sources and Schedules but
// not Notes, so a closed panel had no way back to notes. The card is gone; the rail must keep Notes.
test("the closed panel's rail has a Notes button that opens Notes", async () => {
  world.props = { part: "panel-head" };
  world.layout = { id: "root", type: "row", children: [{ id: "panel", type: "column", size: { px: 44 }, children: [
    { id: "panel-head", type: "block" }, { id: "panel-body", type: "column", hidden: true, children: [{ id: "notes", type: "block", hidden: true }] }] }] };
  world.spaces = [{ id: "s1", active: true, folder: "/x", machine: null, tabs: [] }];
  const c = cx(), tabs = new Tabs();
  tabs.init({ part: "panel-head" }, c);
  await settle(c);
  click(tabs.render(c), "panel-notes", c);
  assert.ok(world.runs.some(([n, a]) => n === "layout.show" && a.id === "notes"));
});

// Feedback 2026-12-12: "I want a rich text editor - my plan is to use to write down longer
// thoughts that I can then use in agent session". Herdr has no rich-text widget, so the
// closest is Split: the editor above a preview that follows every keystroke.
test("Split shows the editor and a preview that updates as you type", async () => {
  const { c, view } = await openNotes();
  click(view.render(c), "mode-split", c);
  let notified = 0;
  c.notify = () => { notified++; };
  type(view, c, "a new thought\n");
  assert.ok(notified > 0, "typing redraws the preview");
  const ui = view.render(c);
  assert.ok(byId(ui, "tool-bold"), "toolbar shows in Split");
  assert.ok(byId(ui, "notes-split-preview"), "preview shows in Split");
  assert.ok(JSON.stringify(ui.kids).includes("a new thought"));
});

test("Split is remembered and cmd-e cycles Edit, Split, Preview", async () => {
  let { c, view } = await openNotes();
  click(view.render(c), "mode-split", c);
  ({ c, view } = await openNotes());
  assert.equal(view.mode, "split");
  world.commands.push("toggle-preview");
  view.init({}, c);
  await settle(c);
  assert.equal(view.mode, "preview");
});

// Feedback 2026-12-12: "the notes also should be associated with the spaces", "you'd create
// a notes vault in obsidian", and a way to reference a note in an agent session. Passing:
// each space has its own folder in ~/notes, linked by the space's id; Open in Obsidian opens
// the note's file; Send to agent types a reference to the note into the agent's prompt.
const SPACES = [
  { id: "s1", name: "herdr-app-mods", active: true, folder: "/x", machine: null, tabs: [] },
  { id: "s2", name: "general-code", active: false, folder: "/y", machine: null, tabs: [] },
];
const MAP = `${DIR}/.spaces.json`;
const activate = (id) => world.spaces.forEach((s) => { s.active = s.id === id; });

test("spaces: the panel shows the active space's notes and follows space switches", async () => {
  world.spaces = structuredClone(SPACES);
  world.files[MAP] = JSON.stringify({ s1: "herdr-app-mods" });
  world.files[`${DIR}/herdr-app-mods/Plan.md`] = "plan\n";
  const { c, view } = await openNotes();
  assert.equal(view.current, "herdr-app-mods/Plan");
  activate("s2");
  view.render(c);
  await settle(c);
  assert.equal(view.current, null, "general-code has no notes yet");
  assert.match(JSON.stringify(view.render(c).kids), /No notes for general-code yet/);
  activate("s1");
  view.render(c);
  await settle(c);
  assert.equal(view.current, "herdr-app-mods/Plan");
});

test("spaces: a new note in a space makes its folder and links it by the space's id", async () => {
  world.spaces = structuredClone(SPACES);
  const { c, view } = await openNotes();
  await view.create("Idea", c);
  assert.equal(world.files[`${DIR}/herdr-app-mods/Idea.md`], "# Idea\n\n");
  assert.deepEqual(JSON.parse(world.files[MAP]), { s1: "herdr-app-mods" });
  assert.ok(world.execs.some(([cmd, args]) => cmd === "mkdir" && args.at(-1) === `${DIR}/herdr-app-mods`));
});

test("spaces: a renamed space keeps its notes; two spaces with one name get two folders", async () => {
  world.spaces = structuredClone(SPACES);
  world.files[MAP] = JSON.stringify({ s1: "herdr-app-mods" });
  world.files[`${DIR}/herdr-app-mods/Plan.md`] = "plan\n";
  world.spaces[0].name = "renamed";
  world.spaces[1].name = "herdr-app-mods";
  const { c, view } = await openNotes();
  assert.equal(view.current, "herdr-app-mods/Plan");
  activate("s2");
  view.render(c);
  await settle(c);
  await view.create("Other", c);
  assert.equal(world.files[`${DIR}/herdr-app-mods 2/Other.md`], "# Other\n\n");
});

test("spaces: the note list shows this space's notes, then every other note", async () => {
  world.spaces = structuredClone(SPACES);
  world.files[MAP] = JSON.stringify({ s1: "herdr-app-mods", s2: "general-code" });
  world.files[`${DIR}/herdr-app-mods/Plan.md`] = "plan\n";
  world.files[`${DIR}/general-code/Bug.md`] = "bug\n";
  const { c, view } = await openNotes();
  click(view.render(c), "note-picker", c);
  await settle(c);
  const ui = view.render(c);
  for (const id of ["note-herdr-app-mods/Plan", "note-Ideas", "note-general-code/Bug"]) assert.ok(byId(ui, id), id);
  click(ui, "note-general-code/Bug", c);
  await settle(c);
  assert.equal(view.editor.value(), "bug\n");
});

test("switching spaces does not take the keyboard from the terminal", async () => {
  world.spaces = structuredClone(SPACES);
  world.files[MAP] = JSON.stringify({ s1: "herdr-app-mods", s2: "general-code" });
  world.files[`${DIR}/herdr-app-mods/Plan.md`] = "plan\n";
  world.files[`${DIR}/general-code/Bug.md`] = "bug\n";
  const { c, view } = await openNotes();
  let focused = 0;
  activate("s2");
  const make = view.makeEditor.bind(view);
  view.makeEditor = (v) => { const e = make(v); e.focus = () => { focused++; }; return e; };
  view.render(c);
  await settle(c);
  assert.equal(view.current, "general-code/Bug");
  assert.equal(focused, 0);
});

test("Open in Obsidian saves, then opens the note's file through Obsidian", async () => {
  const { c, view } = await openNotes();
  type(view, c, "more\n");
  click(view.render(c), "open-obsidian", c);
  await settle(c);
  assert.equal(world.files[`${DIR}/Ideas.md`], "# Ideas\n\nfirst\nmore\n");
  const open = world.execs.find(([cmd]) => cmd === "open");
  assert.deepEqual(open?.[1], [`obsidian://open?path=${encodeURIComponent(`${DIR}/Ideas.md`)}`]);
});

// A fake macOS clipboard behind clipboard.js: save copies it aside, set replaces it, and
// restore puts the saved one back only if nothing was copied since set.
function sendWorld(app, terminal = "t1") {
  world.spaces = structuredClone(SPACES);
  world.agents = [{ address: "t1", app, space: "s1", status: "idle" }, { address: "t2", app: "codex", space: "s1", status: "idle" }];
  world.focused = { space: "s1", terminal };
  world.clip = { value: "a copied screenshot", count: 1, saved: {} };
  const prev = world.exec;
  world.exec = async (cmd, args) => {
    if (cmd !== "osascript") return prev(cmd, args);
    const [op, a, b] = args.slice(3), clip = world.clip;
    await world.holdClip?.(op);
    if (op === "save") clip.saved[a] = clip.value;
    if (op === "set") { clip.value = a; clip.count++; }
    if (op === "restore" && String(clip.count) === b) { clip.value = clip.saved[a]; clip.count++; }
    return { code: 0, stdout: String(clip.count), stderr: "" };
  };
  world.files[MAP] = JSON.stringify({ s1: "herdr-app-mods", s2: "general-code" });
  world.files[`${DIR}/herdr-app-mods/Plan.md`] = "plan\n";
  world.files[`${DIR}/general-code/Bug.md`] = "bug\n";
}
const copies = () => world.execs.filter(([cmd, args]) => cmd === "osascript" && args[3] === "set").map(([, args]) => args[4]);

for (const [app, want] of [["claude-code", `${DIR}/herdr-app-mods/Plan.md `], ["codex", `${DIR}/herdr-app-mods/Plan.md `], ["cursor", `${DIR}/herdr-app-mods/Plan.md `]]) {
  test(`Send to agent types the note into the focused ${app} prompt without pressing Enter`, async () => {
    sendWorld(app);
    const { c, view } = await openNotes();
    click(view.render(c), "send-agent", c);
    await settle(c);
    assert.deepEqual(copies(), [want]);
    assert.equal(world.clip.value, "a copied screenshot", "the clipboard is put back, images too");
    const runs = world.runs.map(([n, a]) => [n, a]);
    assert.deepEqual(runs.slice(-2), [["pane.focus", { terminal: "t1" }], ["terminal.paste", {}]]);
    assert.ok(!world.execs.some(([cmd, args]) => cmd === "hc" && args[0] === "send"), "never hc send, which presses Enter");
  });
}

test("Send to agent quotes a path with spaces", async () => {
  sendWorld("claude-code");
  world.files[`${DIR}/herdr-app-mods/Big idea.md`] = "x\n";
  const { c, view } = await openNotes();
  await view.open("herdr-app-mods/Big idea", c);
  click(view.render(c), "send-agent", c);
  await settle(c);
  assert.equal(copies()[0], `"${DIR}/herdr-app-mods/Big idea.md" `);
});

test("Send to agent with no agent focused and several in the space asks which one", async () => {
  sendWorld("claude-code", "t9");
  const { c, view } = await openNotes();
  click(view.render(c), "send-agent", c);
  await settle(c);
  assert.deepEqual(copies(), []);
  assert.equal(world.notes.length, 1);
});

// Codex review of space notes and Send to agent, 2026-12-12.
test("review: Send pastes the note it was clicked on, even if the space changes meanwhile", async () => {
  sendWorld("claude-code");
  const { c, view } = await openNotes();
  let release;
  const held = new Promise((r) => { release = r; });
  world.holdClip = (op) => (op === "save" ? held : null);
  click(view.render(c), "send-agent", c);
  await settle(c);
  activate("s2");
  view.render(c);
  await settle(c);
  assert.equal(view.current, "general-code/Bug");
  world.holdClip = null;
  release();
  await settle(c);
  assert.deepEqual(copies(), [`${DIR}/herdr-app-mods/Plan.md `]);
});

test("review: something copied right after Send is kept, and two quick sends keep the original", async () => {
  sendWorld("claude-code");
  const { c, view } = await openNotes();
  click(view.render(c), "send-agent", c);
  click(view.render(c), "send-agent", c);
  await settle(c);
  assert.equal(world.clip.value, "a copied screenshot");
  const restores = world.execs.filter(([cmd, args]) => cmd === "osascript" && args[3] === "restore");
  assert.equal(restores.length, 2);
  // A copy made between set and restore wins: the fake keeps it, as clipboard.js does.
  world.execs.length = 0;
  world.holdClip = (op) => { if (op === "restore") { world.clip.value = "copied meanwhile"; world.clip.count++; } };
  click(view.render(c), "send-agent", c);
  await settle(c);
  assert.equal(world.clip.value, "copied meanwhile");
});

test("review: spaces whose names differ only in case get separate folders", async () => {
  world.spaces = structuredClone(SPACES);
  world.spaces[0].name = "Project";
  world.spaces[1].name = "project";
  world.files[MAP] = JSON.stringify({ s1: "Project" });
  const { c, view } = await openNotes();
  activate("s2");
  view.render(c);
  await settle(c);
  await view.create("Plan", c);
  assert.ok(world.files[`${DIR}/project 2/Plan.md`]);
});

test("review: a note created in one space does not open in the space switched to meanwhile", async () => {
  world.spaces = structuredClone(SPACES);
  world.files[MAP] = JSON.stringify({ s2: "general-code" });
  world.files[`${DIR}/general-code/Bug.md`] = "bug\n";
  const { c, view } = await openNotes();
  const release = holdReads(MAP, 1);
  const creating = view.create("Idea", c);
  await settle(c);
  activate("s2");
  view.render(c);
  release();
  await creating;
  await settle(c);
  assert.ok(world.files[`${DIR}/herdr-app-mods/Idea.md`], "the note is still made in its space");
  assert.equal(view.current, "general-code/Bug");
});

test("review: after a conflict that held up a space switch is resolved, the switch happens", async () => {
  world.spaces = structuredClone(SPACES);
  world.files[MAP] = JSON.stringify({ s1: "herdr-app-mods", s2: "general-code" });
  world.files[`${DIR}/herdr-app-mods/Plan.md`] = "plan\n";
  world.files[`${DIR}/general-code/Bug.md`] = "bug\n";
  const { c, view } = await openNotes();
  world.files[`${DIR}/herdr-app-mods/Plan.md`] = "theirs\n";
  type(view, c, "mine\n");
  activate("s2");
  view.render(c);
  await settle(c);
  assert.equal(view.current, "herdr-app-mods/Plan", "held by the conflict");
  click(view.render(c), "conflict-keep", c);
  await settle(c);
  assert.equal(world.files[`${DIR}/herdr-app-mods/Plan.md`], "plan\nmine\n");
  assert.equal(view.current, "general-code/Bug");
});

// Codex check of those fixes, 2026-12-12.
test("check: an agent closed while Send waits gets nothing pasted, and the clipboard comes back", async () => {
  sendWorld("claude-code");
  const { c, view } = await openNotes();
  world.holdClip = (op) => { if (op === "set") world.agents = world.agents.filter((a) => a.address !== "t1"); };
  click(view.render(c), "send-agent", c);
  await settle(c);
  assert.ok(!world.runs.some(([n]) => n === "terminal.paste"));
  assert.equal(world.clip.value, "a copied screenshot");
});

test("check: a slow listing during a space switch doesn't record the old space's note for the new one", async () => {
  world.spaces = structuredClone(SPACES);
  world.files[MAP] = JSON.stringify({ s1: "herdr-app-mods", s2: "general-code" });
  world.files[`${DIR}/herdr-app-mods/Plan.md`] = "plan\n";
  world.files[`${DIR}/general-code/Bug.md`] = "bug\n";
  const { c, view } = await openNotes();
  localStorage.setItem("current:s2", "general-code/Bug");
  const release = holdReads(`${DIR}/herdr-app-mods/Plan.md`, 1);
  const reopen = view.showSpace(c); // s1 again, its read held
  await settle(c);
  let releaseList;
  const listing = new Promise((r) => { releaseList = r; });
  const exec = world.exec;
  world.exec = async (cmd, args) => (cmd === "sh" && args[2] === "ls" ? (await listing, exec(cmd, args)) : exec(cmd, args));
  activate("s2");
  view.render(c); // s2's listing is slow
  await settle(c);
  release();
  await reopen;
  await settle(c);
  assert.equal(localStorage.getItem("current:s2"), "general-code/Bug", "s2's last note isn't replaced by s1's");
  releaseList();
  await settle(c);
  assert.equal(view.current, "general-code/Bug");
});

test("check: folder names that macOS treats as the same (CAFÉ, Café) get separate folders", async () => {
  world.spaces = structuredClone(SPACES);
  world.spaces[0].name = "CAFÉ";
  world.spaces[1].name = "Café";
  world.files[MAP] = JSON.stringify({ s1: "CAFÉ" });
  const { c, view } = await openNotes();
  activate("s2");
  view.render(c);
  await settle(c);
  await view.create("Plan", c);
  assert.ok(world.files[`${DIR}/Café 2/Plan.md`]);
});

// Feedback 2026-12-12: "where I cannot see it". In a space with no notes, Send to agent and
// Open in Obsidian were hidden, so Anil couldn't find them. Passing: both always show, and
// do nothing until a note is open.
test("Send to agent and Open in Obsidian show even before a space has a note", async () => {
  world.spaces = structuredClone(SPACES);
  const { c, view } = await openNotes();
  assert.equal(view.current, null);
  const ui = view.render(c);
  for (const id of ["send-agent", "open-obsidian"]) {
    assert.ok(byId(ui, id), `${id} shows`);
    click(ui, id, c);
  }
  await settle(c);
  assert.ok(!world.execs.some(([cmd]) => cmd === "open" || cmd === "osascript"), "and does nothing yet");
});
