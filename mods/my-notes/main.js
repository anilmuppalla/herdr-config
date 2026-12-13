// Notes in the right side panel. Each note is a Markdown file in ~/notes, so any other
// editor can open it too; ~/notes is an Obsidian vault and Open in Obsidian opens the note
// there. Each space has its own folder, ~/notes/<space name>, linked by the space's id in
// ~/notes/.spaces.json so a rename keeps it; the panel shows the active space's notes.
// Send to agent types a reference to the note into the focused agent's prompt, without
// pressing Enter, for Claude Code, Codex and Cursor alike. The editor highlights Markdown as you type (headings and bold in
// bold, code, lists, quotes and links in color), the toolbar and cmd-b / cmd-i / cmd-k
// format the selection, Split shows a live preview under the editor, Preview shows only the
// rendered note (cmd-e cycles Edit, Split, Preview), and every change is saved about a
// second after typing stops. If the file changed on disk since it was opened, nothing is
// overwritten: a banner offers Reload or Keep mine.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, EditorState, Editor, InputState, Input, TextView } from "gpui-base";
import { exec, home, theme, settings, readTextFile, writeTextFile, nextCommand, checking, appHome, spaces, agents, focused, run, notify } from "herdr";
import * as format from "./format.js";

export const SAVE_MS = 800;
const MODES = ["edit", "split", "preview"]; // Split: the editor above a live preview
const ICON = (name) => `mods/my-notes/${name}.svg`;

export const notesDir = () => `${home()}/notes`;
export const notePath = (name) => `${notesDir()}/${name}.md`;
const mapPath = () => `${notesDir()}/.spaces.json`;
const activeSpace = () => spaces().find((s) => s.active) ?? null;
/** A note is named by its path under ~/notes without ".md": "Hello" or "<space folder>/Plan". */
const baseName = (note) => note.split("/").pop();

/** What Send to agent types: the note's path, which Claude Code, Codex and Cursor all read. */
export const agentRef = (path) => (/\s/.test(path) ? `"${path}" ` : `${path} `);
// Saves, sets and restores the clipboard, images and files included (see clipboard.js).
const clipboard = (...args) => exec("osascript", ["-l", "JavaScript", `${appHome()}/mods/my-notes/clipboard.js`, ...args]);

/** A file name from what the person typed: no slashes or leading dots, no ".md". */
export const cleanName = (raw) =>
  String(raw ?? "").replace(/\.md$/i, "").replace(/[/\\:]/g, "-").replace(/^\.+/, "").trim();

const TOOLS = [
  { id: "bold", icon: "bold", edit: (s, r) => format.wrap(s, r, "**") },
  { id: "italic", icon: "italic", edit: (s, r) => format.wrap(s, r, "*") },
  { id: "heading", icon: "heading", edit: format.heading },
  { id: "bullet", icon: "list", edit: (s, r) => format.prefixLines(s, r, "- ") },
  { id: "task", icon: "task", edit: (s, r) => format.prefixLines(s, r, "- [ ] ") },
  { id: "quote", icon: "quote", edit: (s, r) => format.prefixLines(s, r, "> ") },
  { id: "link", icon: "link", edit: format.link },
  { id: "code", icon: "code", edit: format.code },
];

export default class Notes extends View {
  init(_props, cx) {
    this.notes = [];       // every note, most recently changed first
    this.spaceId = null;   // the space whose notes show
    this.map = {};         // space id -> its folder in ~/notes
    this.mapText = null;   // .spaces.json as last read or written
    this.ready = false;
    this.current = null;   // open note's name
    this.saved = null;     // what the open note's file held when last read or written
    this.editor = null;
    const mode = localStorage.getItem("mode") ?? (localStorage.getItem("preview") === "1" ? "preview" : "edit");
    this.mode = MODES.includes(mode) ? mode : "edit";
    this.picking = false;  // the note list is showing
    this.naming = null;    // InputState while naming a new note
    this.conflict = false; // the file changed on disk under unsaved edits
    this.seq = 0;
    this.conflicts = 0;    // counts conflicts, so Keep mine answers only the one it was shown for
    this.opening = 0;      // the latest open; an older one that finishes late is dropped
    this.saving = Promise.resolve(); // saves run one at a time, each from the last one's result
    this.sending = Promise.resolve(); // sends run one at a time, so each puts back the real clipboard
    this.held = false;     // a conflict held up a space switch; it happens once resolved
    if (checking()) return;
    cx.spawn(async (cx) => {
      await exec("mkdir", ["-p", notesDir()]).catch(() => {});
      await this.loadMap();
      await this.showSpace(cx);
      this.ready = true;
      cx.notify();
      for (;;) {
        const command = await nextCommand();
        const tool = TOOLS.find((t) => t.id === command);
        if (tool) this.format(tool, cx);
        if (command === "toggle-preview") this.setMode(MODES[(MODES.indexOf(this.mode) + 1) % MODES.length]);
        cx.notify();
      }
    });
  }

  async close() {
    await this.save();
  }

  async list() {
    const r = await exec("sh", ["-c", 'cd "$1" 2>/dev/null && ls -1t -- *.md */*.md 2>/dev/null', "ls", notesDir()]).catch(() => null);
    this.notes = (r?.stdout ?? "").split("\n").filter((f) => f.endsWith(".md") && !f.startsWith(".")).map((f) => f.slice(0, -3));
  }

  async loadMap() {
    this.mapText = await readTextFile(mapPath()).catch(() => null);
    try { this.map = JSON.parse(this.mapText ?? "{}") ?? {}; } catch { this.map = {}; }
  }

  /** The space's folder in ~/notes. With `create`, a space without one gets a folder named
   *  after it (another space holding that name gets " 2"), linked by the space's id. */
  async folderFor(space, create) {
    if (!space) return null;
    if (this.map[space.id] || !create) return this.map[space.id] ?? null;
    for (let tries = 0; tries < 3; tries++) {
      await this.loadMap();
      if (this.map[space.id]) return this.map[space.id];
      // macOS folder names ignore case and accent encoding: Project and project, or CAFÉ
      // and Café, would share one folder.
      const key = (f) => f.normalize("NFD").toLowerCase();
      const taken = new Set(Object.values(this.map).map(key)), base = cleanName(space.name) || "space";
      let folder = base;
      for (let n = 2; taken.has(key(folder)); n++) folder = `${base} ${n}`;
      const next = { ...this.map, [space.id]: folder }, text = JSON.stringify(next, null, 2) + "\n";
      try {
        await writeTextFile(mapPath(), text, this.mapText);
        this.map = next; this.mapText = text;
        return folder;
      } catch {} // written meanwhile: read it again and retry
    }
    return null;
  }

  /** The notes that belong to the shown space (with no spaces, the notes at the top). */
  spaceNotes() {
    if (!this.spaceId) return this.notes.filter((n) => !n.includes("/"));
    const folder = this.map[this.spaceId];
    return folder ? this.notes.filter((n) => n.startsWith(`${folder}/`)) : [];
  }

  /** Shows the active space's last note, or its first, or none. */
  async showSpace(cx) {
    const id = (this.spaceId = activeSpace()?.id ?? null);
    await this.list();
    if (id !== this.spaceId) return; // switched again; that switch shows its own notes
    const mine = this.spaceNotes(), last = localStorage.getItem(`current:${id}`);
    const moved = await this.open(mine.includes(last) ? last : mine[0] ?? null, cx, { focus: false, space: id });
    this.held = !moved && this.conflict;
  }

  /** Once a conflict is resolved, makes the space switch it held up. */
  async resolved(cx) {
    if (!this.held || this.conflict) return;
    this.held = false;
    await this.showSpace(cx);
  }

  /** Opens a note. While the open note has a conflict it stays open until Reload or Keep
   *  mine, so its unsaved edits can't be dropped by switching away. */
  /** `space`: opened for that space, so dropped if another space shows by the time it loads. */
  async open(name, cx, { discard = false, focus = true, space } = {}) {
    this.picking = false;
    if (this.conflict && !discard) { cx?.notify(); return false; }
    const token = ++this.opening;
    if (!discard) {
      await this.save();
      if (this.conflict) { cx?.notify(); return false; } // the save found an external edit: stay
    }
    const text = name ? await readTextFile(notePath(name)).catch(() => null) : null;
    // Save what was typed while the next note loaded before letting go of this one.
    while (!discard && !this.conflict && this.editor && this.editor.value() !== (this.saved ?? "")) await this.save();
    if (token !== this.opening || (this.conflict && !discard) || (space !== undefined && space !== this.spaceId)) { cx?.notify(); return false; }
    this.editor?.release();
    this.current = name;
    this.saved = text; // null: the file is absent, and the first save creates it
    this.conflict = false;
    this.editor = name ? this.makeEditor(text ?? "") : null;
    if (name) localStorage.setItem(`current:${this.spaceId}`, name);
    if (focus && !this.preview) this.editor?.focus();
    cx?.notify();
    return true;
  }

  makeEditor(value) {
    const t = theme();
    const editor = EditorState.new({
      language: "markdown", value, soft_wrap: true, line_numbers: false, folding: false,
      font_family: settings().font_family,
      syntax: { heading: t.ansi4, strong: t.foreground, list: t.ansi3, code: t.ansi2, quote: t.muted,
        link: t.dim, keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.dim },
    });
    editor.on("change", (_e, cx) => {
      if (this.mode === "split") cx.notify();
      const seq = ++this.seq;
      cx.timer.after(SAVE_MS, (cx) => { if (seq === this.seq) cx.spawn(async (cx) => { await this.save(); cx.notify(); }); });
    });
    return editor;
  }

  /** Writes the open note if it changed. A file changed elsewhere is never overwritten. */
  save() {
    this.saving = this.saving.then(() => this.write());
    return this.saving;
  }

  async write() {
    if (!this.editor || !this.current || this.conflict) return;
    const name = this.current, base = this.saved, text = this.editor.value();
    if (text === (base ?? "")) return;
    try {
      await writeTextFile(notePath(name), text, base);
      if (this.current === name) this.saved = text;
    } catch {
      // Deleted elsewhere: write it again. Changed elsewhere: ask.
      const disk = await readTextFile(notePath(name)).catch(() => null);
      const done = disk === text || (disk === null && (await writeTextFile(notePath(name), text, null).then(() => true, () => false)));
      if (this.current !== name) return;
      if (done) this.saved = text;
      else { this.conflict = true; this.conflicts++; }
    }
  }

  async keepMine(cx) {
    const name = this.current, shown = this.conflicts;
    const disk = await readTextFile(notePath(name)).catch(() => null);
    if (this.current !== name || !this.conflict || this.conflicts !== shown) return;
    this.saved = disk;
    this.conflict = false;
    await this.save();
    await this.resolved(cx);
    cx.notify();
  }

  async create(raw, cx) {
    const name = cleanName(raw);
    this.naming?.release();
    this.naming = null;
    if (!name) return cx.notify();
    const space = activeSpace(), folder = await this.folderFor(space, true);
    const note = folder ? `${folder}/${name}` : name;
    if (!this.notes.includes(note)) {
      await exec("mkdir", ["-p", folder ? `${notesDir()}/${folder}` : notesDir()]).catch(() => {});
      await writeTextFile(notePath(note), `# ${name}\n\n`, null).catch(() => {});
      this.notes.unshift(note);
    }
    if ((activeSpace()?.id ?? null) !== (space?.id ?? null)) return cx.notify(); // switched away meanwhile
    await this.open(note, cx);
    if (this.preview) this.setMode("edit");
    cx.notify();
  }

  startNaming(cx) {
    if (this.naming) return;
    this.naming = InputState.new({ placeholder: "Note name, then Enter" });
    this.naming.on("submit", (_e, cx) => cx.spawn((cx) => this.create(this.naming?.value(), cx)));
    this.naming.focus();
    cx.notify();
  }

  async openInObsidian() {
    if (!this.current) return;
    await this.save();
    await exec("open", [`obsidian://open?path=${encodeURIComponent(notePath(this.current))}`]).catch(() => {});
  }

  /** The agent to send to: the focused one, else the space's only agent. */
  sendTarget() {
    const list = agents(), here = list.find((a) => a.address === focused()?.terminal);
    if (here) return here;
    const mine = list.filter((a) => a.space === this.spaceId);
    return mine.length === 1 ? mine[0] : null;
  }

  /** Types the note's path into the agent's prompt without pressing Enter: Herdr pastes it
   *  from the clipboard (hc send would submit it). The clipboard is saved first and put back
   *  after, unless something new was copied meanwhile. The note and agent are the ones shown
   *  at the click, and sends run one at a time. */
  sendToAgent(cx) {
    const note = this.current, agent = this.sendTarget();
    if (!note) return;
    if (!agent) return notify({ title: "Which agent?", body: "Click the agent's pane, then Send to agent." });
    this.sending = this.sending.then(() => this.send(note, agent, cx)).catch(() => {});
    return this.sending;
  }

  async send(note, agent, cx) {
    await this.save();
    const dir = `${home()}/.cache/herdr-notes/clipboard-${Date.now()}`;
    await clipboard("save", dir);
    const count = (await clipboard("set", agentRef(notePath(note)))).stdout.trim();
    if (agents().some((a) => a.address === agent.address)) { // closed meanwhile: paste nowhere
      run("pane.focus", { terminal: agent.address });
      run("terminal.paste");
      await cx.sleep(500);
    }
    await clipboard("restore", dir, count).catch(() => {});
    await exec("rm", ["-rf", dir]).catch(() => {});
  }

  get preview() { return this.mode === "preview"; }

  setMode(mode) {
    this.mode = mode;
    localStorage.setItem("mode", mode);
    if (!this.preview) this.editor?.focus();
  }

  format(tool, _cx) {
    if (!this.editor || this.preview) return;
    const e = tool.edit(this.editor.value(), this.editor.selected_range());
    this.editor.set_selected_range({ start: e.start, end: e.end });
    this.editor.replace(e.insert);
    this.editor.set_selected_range(e.select);
    this.editor.focus();
  }

  iconButton(id, icon, onClick, t, active = false) {
    return div().id(id).size(26).flex_none().flex().items_center().justify_center().rounded(6).cursor_pointer()
      .when(active, (el) => el.bg(t.selected))
      .hover((s) => s.bg(t.hover))
      .on_click(onClick)
      .child(svg(ICON(icon)).size(14).text_color(active ? t.foreground : t.muted));
  }

  noteButton(id, icon, label, act, t) {
    if (this.current) return this.iconButton(id, icon, (_e, cx) => cx.spawn((cx) => act(cx)), t).tooltip(label);
    return div().id(id).size(26).flex_none().flex().items_center().justify_center().tooltip(`${label} (open a note first)`)
      .on_click(() => {}).child(svg(ICON(icon)).size(14).text_color(t.dim).opacity(0.5));
  }

  header(t) {
    const segment = (id, label, on) => div().id(id).px(8).h(22).flex().items_center().rounded(5).cursor_pointer()
      .text_size(12).text_color(on ? t.foreground : t.muted).when(on, (el) => el.bg(t.selected))
      .on_click((_e, cx) => { this.setMode(id.slice(5)); cx.notify(); })
      .child(label);
    return h_flex().h(32).flex_none().gap(4).items_center()
      .child(h_flex().id("note-picker").flex_1().min_w(0).h(28).px(8).gap(6).items_center().rounded(6).cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => cx.spawn(async (cx) => { this.picking = !this.picking; if (this.picking) await this.list(); cx.notify(); }))
        .child(div().flex_1().min_w(0).truncate().text_size(13).font_semibold().text_color(t.foreground)
          .child(this.current ? baseName(this.current) : "No notes yet"))
        .child(svg(ICON("chevron-down")).size(12).flex_none().text_color(t.dim)))
      .child(this.iconButton("new-note", "plus", (_e, cx) => this.startNaming(cx), t))
      // Always shown so they're easy to find; dimmed, and doing nothing, until a note is open.
      .child(this.noteButton("send-agent", "send", "Send to agent", (cx) => this.sendToAgent(cx), t))
      .child(this.noteButton("open-obsidian", "external", "Open in Obsidian", () => this.openInObsidian(), t))
      .child(h_flex().p(2).gap(2).rounded(7).bg(t.surface)
        .child(segment("mode-edit", "Edit", this.mode === "edit"))
        .child(segment("mode-split", "Split", this.mode === "split"))
        .child(segment("mode-preview", "Preview", this.preview)));
  }

  render(cx) {
    const t = theme(), space = activeSpace();
    if (this.ready && (space?.id ?? null) !== this.spaceId) {
      this.spaceId = space?.id ?? null; // so later renders don't start it again
      cx.spawn((cx) => this.showSpace(cx));
    }
    const root = v_flex().id("notes").size_full().min_h(0).gap(6).text_color(t.foreground).child(this.header(t));

    if (this.naming) {
      root.child(h_flex().gap(6).items_center()
        .child(div().flex_1().child(Input.new(this.naming)))
        .child(div().id("cancel-name").px(6).text_size(12).text_color(t.muted).cursor_pointer()
          .on_click((_e, cx) => { this.naming?.release(); this.naming = null; cx.notify(); }).child("Cancel")));
    }

    if (this.picking) {
      const mine = this.spaceNotes(), others = this.notes.filter((n) => !mine.includes(n));
      const heading = (label) => div().px(8).pt(8).pb(2).text_size(11).text_color(t.dim).child(label);
      const row = (note) => h_flex().id(`note-${note}`).h(28).flex_none().px(8).gap(6).items_center().rounded(6)
        .cursor_pointer().text_size(13).hover((s) => s.bg(t.hover))
        .when(note === this.current, (el) => el.bg(t.selected))
        .on_click((_e, cx) => cx.spawn((cx) => this.open(note, cx)))
        .when(note.includes("/") && !mine.includes(note), (el) => el.child(div().flex_none().text_color(t.dim).child(note.split("/")[0])))
        .child(div().flex_1().min_w(0).truncate().child(baseName(note)));
      return root.child(v_flex().id("note-list").flex_1().min_h(0).gap(1).overflow_y_scrollbar()
        .child(heading(space?.name ?? "Notes"))
        .children(mine.length ? mine.map(row) : [div().px(8).py(4).text_size(12).text_color(t.dim).child("No notes for this space yet.")])
        .when(others.length > 0, (el) => el.child(heading("Other notes")).children(others.map(row))));
    }

    if (!this.editor) {
      return root.child(v_flex().flex_1().items_center().justify_center().gap(8)
        .child(div().text_size(13).text_color(t.muted).child(space ? `No notes for ${space.name} yet.` : "Notes are Markdown files in ~/notes."))
        .child(div().id("first-note").px(10).h(28).flex().items_center().rounded(6).bg(t.solid)
          .text_color(t.solid_foreground).text_size(13).cursor_pointer()
          .on_click((_e, cx) => this.startNaming(cx)).child("New note")));
    }

    if (this.conflict) {
      root.child(h_flex().gap(8).px(10).py(6).items_center().rounded(6).bg(t.raised).text_size(12)
        .child(div().flex_1().text_color(t.blocked).child("This note changed on disk."))
        .child(div().id("conflict-reload").cursor_pointer().text_color(t.foreground)
          .on_click((_e, cx) => cx.spawn(async (cx) => { await this.open(this.current, cx, { discard: true }); await this.resolved(cx); }))
          .child("Reload"))
        .child(div().id("conflict-keep").cursor_pointer().text_color(t.foreground)
          .on_click((_e, cx) => cx.spawn((cx) => this.keepMine(cx)))
          .child("Keep mine")));
    }

    const preview = (id) => TextView.markdown(id, this.editor.value()).selectable(true).scrollable(true).size_full();
    if (this.preview) {
      return root.child(div().flex_1().min_h(0).px(10).py(6).rounded(8).bg(t.background).child(preview(`preview-${this.current}`)));
    }

    root.child(h_flex().h(28).flex_none().gap(2).items_center().children(
      TOOLS.map((tool) => this.iconButton(`tool-${tool.id}`, tool.icon, (_e, cx) => { this.format(tool, cx); cx.notify(); }, t))))
      .child(div().flex_1().min_h(0).rounded(8).bg(t.background).py(6)
        .child(Editor.new(this.editor).text_size(14).size_full()));
    if (this.mode === "split") {
      root.child(div().id("notes-split-preview").flex_1().min_h(0).px(10).py(6).rounded(8).bg(t.background)
        .border(1).border_color(t.border).child(preview(`split-${this.current}`)));
    }
    return root;
  }
}
