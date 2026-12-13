// The Notes panel, 2026-12-12. Anil asked for "a rich markdown editor to the side panel" to
// "write down longer thoughts that I can then use in agent session", then: "the notes also
// should be associated with the spaces", "you'd create a notes vault in obsidian", and "we
// don't need the edit in the herdr, the notes can simply be file browser". Passing: Notes is a
// panel listing ~/notes (an Obsidian vault) by space; a click opens the note in Obsidian; +
// makes a note in the space's folder; ➤ types the note's path into the focused agent's
// prompt without pressing Enter, the same for Claude Code, Codex and Cursor.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { reset, world, cx, settle } from "herdr";
import { byId, click, text } from "gpui-kit";
import Notes from "../mods/my-notes/main.js";
import Tabs from "../mods/my-tabs/main.js";

const DIR = "/home/test/notes";
const MAP = `${DIR}/.spaces.json`;
// Obsidian's vault list: another vault also named "notes" comes first.
const OBSIDIAN = "/home/test/Library/Application Support/obsidian/obsidian.json";
const VAULTS = JSON.stringify({ vaults: { w1: { path: "/Work/notes" }, v1: { path: DIR, open: true } } });
const SPACES = [
  { id: "s1", name: "herdr-app-mods", active: true, folder: "/x", machine: null, tabs: [] },
  { id: "s2", name: "general-code", active: false, folder: "/y", machine: null, tabs: [] },
];
const activate = (id) => world.spaces.forEach((s) => { s.active = s.id === id; });

// What listing ~/notes prints: every note in any folder (but hidden ones), newest first.
const listing = () => Object.keys(world.files).filter((p) => p.startsWith(`${DIR}/`) && p.endsWith(".md"))
  .map((p) => p.slice(DIR.length + 1)).filter((p) => !p.split("/").some((part) => part.startsWith("."))).map((p) => `./${p}`).join("\n") + "\n";

beforeEach(() => reset({
  spaces: structuredClone(SPACES),
  files: {
    [MAP]: JSON.stringify({ s1: "herdr-app-mods", s2: "general-code" }),
    [OBSIDIAN]: VAULTS,
    [`${DIR}/herdr-app-mods/Plan.md`]: "plan\n",
    [`${DIR}/general-code/Bug.md`]: "bug\n",
    [`${DIR}/Hello.md`]: "hello\n",
  },
  exec: (cmd, args) => (cmd === "sh" && args[2] === "ls" && args[3] === DIR ? { code: 0, stdout: listing(), stderr: "" } : null),
}));

async function notes() {
  const c = cx(), view = new Notes();
  view.init({}, c);
  await settle(c);
  return { c, view };
}
const obsidianOpens = () => world.execs.filter(([cmd]) => cmd === "open").map(([, args]) => decodeURIComponent(args[0]));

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

// Seen in the app: the closed side panel had no way back to notes.
test("the closed panel's rail has a Notes button that opens Notes", async () => {
  world.props = { part: "panel-head" };
  world.layout = { id: "root", type: "row", children: [{ id: "panel", type: "column", size: { px: 44 }, children: [
    { id: "panel-head", type: "block" }, { id: "panel-body", type: "column", hidden: true, children: [{ id: "notes", type: "block", hidden: true }] }] }] };
  const c = cx(), tabs = new Tabs();
  tabs.init({ part: "panel-head" }, c);
  await settle(c);
  click(tabs.render(c), "panel-notes", c);
  assert.ok(world.runs.some(([n, a]) => n === "layout.show" && a.id === "notes"));
});

test("browser: lists the active space's notes, then every other note, with no editor", async () => {
  const { c, view } = await notes();
  const ui = view.render(c);
  for (const id of ["note-herdr-app-mods/Plan", "note-general-code/Bug", "note-Hello"]) assert.ok(byId(ui, id), id);
  assert.ok(text(ui).indexOf("Plan") < text(ui).indexOf("Other notes"), "this space's notes come first");
  for (const gone of ["mode-edit", "mode-split", "tool-bold"]) assert.ok(!byId(ui, gone), `${gone} is gone`);
});

test("browser: follows the active space", async () => {
  const { c, view } = await notes();
  activate("s2");
  const words = text(view.render(c));
  assert.ok(words.indexOf("Bug") < words.indexOf("Other notes"));
  assert.ok(words.indexOf("Plan") > words.indexOf("Other notes"));
});

test("browser: clicking a note opens it in Obsidian", async () => {
  const { c, view } = await notes();
  click(view.render(c), "note-herdr-app-mods/Plan", c);
  await settle(c);
  assert.deepEqual(obsidianOpens(), [`obsidian://open?path=${DIR}/herdr-app-mods/Plan.md`]);
});

test("browser: notes made or removed in Obsidian show up without a reload", async () => {
  let fire;
  world.watchFolder = (dir) => (dir === DIR ? new Promise((r) => { fire = r; }) : null);
  const { c, view } = await notes();
  world.files[`${DIR}/herdr-app-mods/From Obsidian.md`] = "x\n";
  fire([`${DIR}/herdr-app-mods/From Obsidian.md`]);
  await settle(c);
  assert.ok(byId(view.render(c), "note-herdr-app-mods/From Obsidian"));
});

// Feedback 2026-12-12: "When I click the add button let it use the default new markdown view
// that obsidian uses, so that I can skip write the name of the file here". Passing: + asks for
// nothing; it makes sure the space has a folder and opens Obsidian's new note in it
// (Obsidian names it Untitled, Untitled 1, ...).
const newNoteLinks = () => world.execs.filter(([cmd, args]) => cmd === "open" && args[0].startsWith("obsidian://new")).map(([, args]) => args[0]);

test("new note: + opens Obsidian's new note in the space's folder without asking for a name", async () => {
  const { c, view } = await notes();
  click(view.render(c), "new-note", c);
  await settle(c);
  assert.deepEqual(newNoteLinks(), [`obsidian://new?vault=v1&file=${encodeURIComponent("herdr-app-mods/Untitled")}`]);
  assert.ok(!byId(view.render(c), "cancel-name"), "no name field");
});

test("new note: a space with no notes says so, and New note does the same as +", async () => {
  world.spaces.push({ id: "s3", name: "empty", active: false, folder: "/z", machine: null, tabs: [] });
  activate("s3");
  const { c, view } = await notes();
  const ui = view.render(c);
  assert.match(text(ui), /No notes for empty yet/);
  click(ui, "first-note", c);
  await settle(c);
  assert.deepEqual(newNoteLinks(), [`obsidian://new?vault=v1&file=${encodeURIComponent("empty/Untitled")}`]);
});

test("new note: a space without a folder gets one, linked by its id; a rename keeps it", async () => {
  world.files[MAP] = JSON.stringify({ s2: "general-code" });
  const { c, view } = await notes();
  click(view.render(c), "new-note", c);
  await settle(c);
  assert.deepEqual(JSON.parse(world.files[MAP]), { s2: "general-code", s1: "herdr-app-mods" });
  world.files[`${DIR}/herdr-app-mods/Untitled.md`] = "";
  await view.list();
  world.spaces[0].name = "renamed";
  const words = text(view.render(c));
  assert.ok(words.indexOf("Untitled") < words.indexOf("Other notes"));
});

test("new note: folder names macOS treats as one (Project/project, CAFÉ/Café) stay apart", async () => {
  world.spaces[0].name = "Project";
  world.spaces[1].name = "project";
  world.files[MAP] = JSON.stringify({ s1: "Project" });
  activate("s2");
  const { c, view } = await notes();
  click(view.render(c), "new-note", c);
  await settle(c);
  world.spaces.push({ id: "s3", name: "Cafe\u0301", active: false, folder: "/z", machine: null, tabs: [] });
  world.files[MAP] = JSON.stringify({ s1: "CAFÉ" });
  activate("s3");
  await view.loadMap();
  click(view.render(c), "new-note", c);
  await settle(c);
  assert.deepEqual(newNoteLinks().map((l) => decodeURIComponent(l.split("file=")[1])), ["project 2/Untitled", "Cafe\u0301 2/Untitled"]);
});

// Codex review: a folder made on disk just before Obsidian looks makes Obsidian's own
// "create folder" fail, and no note is made. Obsidian makes the folder itself.
test("review: + leaves making the space's folder to Obsidian", async () => {
  world.spaces.push({ id: "s3", name: "empty", active: false, folder: "/z", machine: null, tabs: [] });
  activate("s3");
  const { c, view } = await notes();
  click(view.render(c), "new-note", c);
  await settle(c);
  assert.equal(newNoteLinks().length, 1);
  assert.ok(!world.execs.some(([cmd, args]) => cmd === "mkdir" && args.at(-1) === `${DIR}/empty`));
});

// Codex review: Obsidian reads "Ideas.../Untitled" as a path with "../" and makes nothing.
test("review: a space named with trailing dots gets a folder Obsidian accepts", async () => {
  world.spaces[0].name = "Ideas.. .";
  world.files[MAP] = JSON.stringify({ s2: "general-code" });
  const { c, view } = await notes();
  click(view.render(c), "new-note", c);
  await settle(c);
  assert.deepEqual(newNoteLinks().map((l) => decodeURIComponent(l.split("file=")[1])), ["Ideas/Untitled"]);
});

// Codex review: macOS ignores case, so Obsidian may list ~/notes as ~/Notes.
test("review: + finds the vault when Obsidian lists its folder in another case", async () => {
  world.files[OBSIDIAN] = JSON.stringify({ vaults: { w1: { path: "/Work/notes" }, v1: { path: "/home/test/Notes" } } });
  const { c, view } = await notes();
  click(view.render(c), "new-note", c);
  await settle(c);
  assert.match(newNoteLinks()[0], /^obsidian:\/\/new\?vault=v1&/);
});

// Without Obsidian's vault list, the vault is asked for by its folder's name.
test("review: with no Obsidian vault list, + names the vault by its folder", async () => {
  delete world.files[OBSIDIAN];
  const { c, view } = await notes();
  click(view.render(c), "new-note", c);
  await settle(c);
  assert.match(newNoteLinks()[0], /^obsidian:\/\/new\?vault=notes&/);
});

// A fake macOS clipboard behind clipboard.js: save copies it aside, set replaces it, and
// restore puts the saved one back only if nothing was copied since set.
function sendWorld(app, terminal = "t1") {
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
}
const pasted = () => world.execs.filter(([cmd, args]) => cmd === "osascript" && args[3] === "set").map(([, args]) => args[4]);

for (const app of ["claude-code", "codex", "cursor"]) {
  test(`send: types the note's path into the focused ${app} prompt without pressing Enter`, async () => {
    sendWorld(app);
    const { c, view } = await notes();
    click(view.render(c), "send-herdr-app-mods/Plan", c);
    await settle(c);
    assert.deepEqual(pasted(), [`${DIR}/herdr-app-mods/Plan.md `]);
    assert.deepEqual(world.runs.slice(-2), [["pane.focus", { terminal: "t1" }], ["terminal.paste", {}]]);
    assert.ok(!world.execs.some(([cmd, args]) => cmd === "hc" && args[0] === "send"), "never hc send, which presses Enter");
    assert.equal(world.clip.value, "a copied screenshot", "the clipboard is put back, images too");
    assert.ok(!world.execs.some(([cmd]) => cmd === "open"), "sending doesn't open Obsidian");
  });
}

test("send: quotes a path with spaces", async () => {
  sendWorld("claude-code");
  world.files[`${DIR}/herdr-app-mods/Big idea.md`] = "x\n";
  const { c, view } = await notes();
  click(view.render(c), "send-herdr-app-mods/Big idea", c);
  await settle(c);
  assert.deepEqual(pasted(), [`"${DIR}/herdr-app-mods/Big idea.md" `]);
});

test("send: two quick sends keep the original clipboard; a copy made meanwhile is kept", async () => {
  sendWorld("claude-code");
  const { c, view } = await notes();
  click(view.render(c), "send-herdr-app-mods/Plan", c);
  click(view.render(c), "send-Hello", c);
  await settle(c);
  assert.equal(world.clip.value, "a copied screenshot");
  world.holdClip = (op) => { if (op === "restore") { world.clip.value = "copied meanwhile"; world.clip.count++; } };
  click(view.render(c), "send-Hello", c);
  await settle(c);
  assert.equal(world.clip.value, "copied meanwhile");
});

test("send: an agent closed while Send waits gets nothing, and the clipboard comes back", async () => {
  sendWorld("claude-code");
  const { c, view } = await notes();
  world.holdClip = (op) => { if (op === "set") world.agents = world.agents.filter((a) => a.address !== "t1"); };
  click(view.render(c), "send-herdr-app-mods/Plan", c);
  await settle(c);
  assert.ok(!world.runs.some(([n]) => n === "terminal.paste"));
  assert.equal(world.clip.value, "a copied screenshot");
});

test("send: with no agent focused and several in the space, asks which one", async () => {
  sendWorld("claude-code", "t9");
  const { c, view } = await notes();
  click(view.render(c), "send-herdr-app-mods/Plan", c);
  await settle(c);
  assert.deepEqual(pasted(), []);
  assert.equal(world.notes.length, 1);
});

// Codex review of the file browser, 2026-12-12.
test("review: notes in subfolders made in Obsidian are listed under their space", async () => {
  world.files[`${DIR}/herdr-app-mods/Meetings/Dec 12.md`] = "x\n";
  world.files[`${DIR}/.obsidian/templates/T.md`] = "x\n";
  const { c, view } = await notes();
  const ui = view.render(c);
  assert.ok(byId(ui, "note-herdr-app-mods/Meetings/Dec 12"));
  assert.ok(text(ui).indexOf("Dec 12") < text(ui).indexOf("Other notes"));
  assert.ok(!byId(ui, "note-.obsidian/templates/T"), "Obsidian's own folder stays out");
});

test("review: the list keeps following Obsidian after a folder watch fails", async () => {
  let calls = 0, fire;
  world.watchFolder = () => (++calls === 1 ? Promise.reject(new Error("too many watches")) : new Promise((r) => { fire = r; }));
  const { c, view } = await notes();
  assert.equal(calls, 2, "watches again after a failure");
  world.files[`${DIR}/herdr-app-mods/Later.md`] = "x\n";
  fire([`${DIR}/herdr-app-mods/Later.md`]);
  await settle(c);
  assert.ok(byId(view.render(c), "note-herdr-app-mods/Later"));
});
