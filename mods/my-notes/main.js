// Notes in the right side panel. Each note is a Markdown file in ~/notes, so any other
// editor can open it too. The editor highlights Markdown as you type (headings and bold in
// bold, code, lists, quotes and links in color), the toolbar and cmd-b / cmd-i / cmd-k
// format the selection, Split shows a live preview under the editor, Preview shows only the
// rendered note (cmd-e cycles Edit, Split, Preview), and every change is saved about a
// second after typing stops. If the file changed on disk since it was opened, nothing is
// overwritten: a banner offers Reload or Keep mine.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, EditorState, Editor, InputState, Input, TextView } from "gpui-base";
import { exec, home, theme, settings, readTextFile, writeTextFile, nextCommand, checking } from "herdr";
import * as format from "./format.js";

export const SAVE_MS = 800;
const MODES = ["edit", "split", "preview"]; // Split: the editor above a live preview
const ICON = (name) => `mods/my-notes/${name}.svg`;

export const notesDir = () => `${home()}/notes`;
export const notePath = (name) => `${notesDir()}/${name}.md`;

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
    this.notes = [];       // note names, most recently changed first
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
    if (checking()) return;
    cx.spawn(async (cx) => {
      await exec("mkdir", ["-p", notesDir()]).catch(() => {});
      await this.list();
      const last = localStorage.getItem("current");
      const open = this.notes.includes(last) ? last : this.notes[0];
      if (open) await this.open(open, cx);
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
    try {
      const r = await exec("/bin/ls", ["-1t", notesDir()]);
      this.notes = r.stdout.split("\n").filter((f) => f.endsWith(".md")).map((f) => f.slice(0, -3));
    } catch { this.notes = []; }
  }

  /** Opens a note. While the open note has a conflict it stays open until Reload or Keep
   *  mine, so its unsaved edits can't be dropped by switching away. */
  async open(name, cx, { discard = false } = {}) {
    this.picking = false;
    if (this.conflict && !discard) return cx?.notify();
    const token = ++this.opening;
    if (!discard) {
      await this.save();
      if (this.conflict) return cx?.notify(); // the save found an external edit: stay
    }
    const text = await readTextFile(notePath(name)).catch(() => null);
    // Save what was typed while the next note loaded before letting go of this one.
    while (!discard && !this.conflict && this.editor && this.editor.value() !== (this.saved ?? "")) await this.save();
    if (token !== this.opening || (this.conflict && !discard)) return cx?.notify();
    this.editor?.release();
    this.current = name;
    this.saved = text; // null: the file is absent, and the first save creates it
    this.conflict = false;
    this.editor = this.makeEditor(text ?? "");
    localStorage.setItem("current", name);
    if (!this.preview) this.editor.focus();
    cx?.notify();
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
    cx.notify();
  }

  async create(raw, cx) {
    const name = cleanName(raw);
    this.naming?.release();
    this.naming = null;
    if (!name) return cx.notify();
    if (!this.notes.includes(name)) {
      await exec("mkdir", ["-p", notesDir()]).catch(() => {});
      await writeTextFile(notePath(name), `# ${name}\n\n`, null).catch(() => {});
      this.notes.unshift(name);
    }
    await this.open(name, cx);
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
          .child(this.current ?? "No notes yet"))
        .child(svg(ICON("chevron-down")).size(12).flex_none().text_color(t.dim)))
      .child(this.iconButton("new-note", "plus", (_e, cx) => this.startNaming(cx), t))
      .child(h_flex().p(2).gap(2).rounded(7).bg(t.surface)
        .child(segment("mode-edit", "Edit", this.mode === "edit"))
        .child(segment("mode-split", "Split", this.mode === "split"))
        .child(segment("mode-preview", "Preview", this.preview)));
  }

  render() {
    const t = theme();
    const root = v_flex().id("notes").size_full().min_h(0).gap(6).text_color(t.foreground).child(this.header(t));

    if (this.naming) {
      root.child(h_flex().gap(6).items_center()
        .child(div().flex_1().child(Input.new(this.naming)))
        .child(div().id("cancel-name").px(6).text_size(12).text_color(t.muted).cursor_pointer()
          .on_click((_e, cx) => { this.naming?.release(); this.naming = null; cx.notify(); }).child("Cancel")));
    }

    if (this.picking) {
      return root.child(v_flex().id("note-list").flex_1().min_h(0).gap(1).overflow_y_scrollbar().children(
        this.notes.length
          ? this.notes.map((name) => div().id(`note-${name}`).h(28).flex_none().px(8).flex().items_center().rounded(6)
              .cursor_pointer().truncate().text_size(13).hover((s) => s.bg(t.hover))
              .when(name === this.current, (el) => el.bg(t.selected))
              .on_click((_e, cx) => cx.spawn((cx) => this.open(name, cx)))
              .child(name))
          : [div().p(8).text_size(12).text_color(t.dim).child("No notes in ~/notes yet.")]));
    }

    if (!this.editor) {
      return root.child(v_flex().flex_1().items_center().justify_center().gap(8)
        .child(div().text_size(13).text_color(t.muted).child("Notes are Markdown files in ~/notes."))
        .child(div().id("first-note").px(10).h(28).flex().items_center().rounded(6).bg(t.solid)
          .text_color(t.solid_foreground).text_size(13).cursor_pointer()
          .on_click((_e, cx) => this.startNaming(cx)).child("New note")));
    }

    if (this.conflict) {
      root.child(h_flex().gap(8).px(10).py(6).items_center().rounded(6).bg(t.raised).text_size(12)
        .child(div().flex_1().text_color(t.blocked).child("This note changed on disk."))
        .child(div().id("conflict-reload").cursor_pointer().text_color(t.foreground)
          .on_click((_e, cx) => cx.spawn((cx) => this.open(this.current, cx, { discard: true })))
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
