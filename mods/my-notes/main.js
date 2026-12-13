// Notes in the right side panel: a browser for ~/notes, an Obsidian vault. You write in
// Obsidian; this lists the notes. Each space has its own folder, ~/notes/<space name>, linked
// by the space's id in ~/notes/.spaces.json so a rename keeps it. The list shows the active
// space's notes, then every other note. Click a note to open it in Obsidian; + makes a note in
// the space's folder and opens it there; ➤ types the note's path into the focused agent's
// prompt without pressing Enter, the same for Claude Code, Codex and Cursor.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { exec, home, appHome, theme, readTextFile, writeTextFile, watchFolder, checking, spaces, agents, focused, run, notify } from "herdr";

const ICON = (name) => `mods/my-notes/${name}.svg`;

export const notesDir = () => `${home()}/notes`;
export const notePath = (note) => `${notesDir()}/${note}.md`;
const mapPath = () => `${notesDir()}/.spaces.json`;
const activeSpace = () => spaces().find((s) => s.active) ?? null;
/** A note is named by its path under ~/notes without ".md": "Hello" or "<space folder>/Plan". */
const baseName = (note) => note.split("/").pop();

/** A file name from what the person typed: no slashes or leading dots, no ".md". */
export const cleanName = (raw) =>
  String(raw ?? "").replace(/\.md$/i, "").replace(/[/\\:]/g, "-").replace(/^\.+/, "").trim();

/** What Send to agent types: the note's path, which Claude Code, Codex and Cursor all read. */
export const agentRef = (path) => (/\s/.test(path) ? `"${path}" ` : `${path} `);

// Saves, sets and restores the clipboard, images and files included (see clipboard.js).
const clipboard = (...args) => exec("osascript", ["-l", "JavaScript", `${appHome()}/mods/my-notes/clipboard.js`, ...args]);

const openInObsidian = (note) => exec("open", [`obsidian://open?path=${encodeURIComponent(notePath(note))}`]).catch(() => {});

export default class Notes extends View {
  init(_props, cx) {
    this.notes = [];       // every note, most recently changed first
    this.map = {};         // space id -> its folder in ~/notes
    this.mapText = null;   // .spaces.json as last read or written
    this.naming = null;    // InputState while naming a new note
    this.sending = Promise.resolve(); // sends run one at a time, so each puts back the real clipboard
    if (checking()) return;
    cx.spawn(async (cx) => {
      await exec("mkdir", ["-p", notesDir()]).catch(() => {});
      await this.refresh();
      cx.notify();
      // Notes made, renamed or removed in Obsidian show up here. A failed watch (Herdr's
      // limit, say) is tried again later.
      for (;;) {
        this.watch = watchFolder(notesDir());
        const changed = await this.watch.catch(() => null);
        if (!changed) { await cx.sleep(10000); await this.refresh(); cx.notify(); continue; }
        if (!changed.length || changed.every((p) => p.includes("/.obsidian/"))) continue;
        await this.refresh();
        cx.notify();
      }
    });
  }

  close() {
    this.watch?.cancel();
    this.naming?.release();
  }

  async refresh() {
    await this.loadMap();
    await this.list();
  }

  /** Every note under ~/notes, in any folder but hidden ones (.obsidian), newest first. */
  async list() {
    const r = await exec("sh", ["-c", `cd "$1" 2>/dev/null && find . -type f -name '*.md' -not -path '*/.*' -exec ls -1t {} +`, "ls", notesDir()]).catch(() => null);
    this.notes = (r?.stdout ?? "").split("\n").filter((f) => f.endsWith(".md")).map((f) => f.replace(/^\.\//, "").slice(0, -3));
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

  /** The notes that belong to a space (with no space, the notes at the top). */
  spaceNotes(space) {
    if (!space) return this.notes.filter((n) => !n.includes("/"));
    const folder = this.map[space.id];
    return folder ? this.notes.filter((n) => n.startsWith(`${folder}/`)) : [];
  }

  async create(raw, cx) {
    const name = cleanName(raw);
    this.naming?.release();
    this.naming = null;
    if (!name) return cx.notify();
    const folder = await this.folderFor(activeSpace(), true);
    // macOS file names ignore case, so "plan" is the existing "Plan".
    const wanted = folder ? `${folder}/${name}` : name, same = (n) => n.normalize("NFD").toLowerCase() === wanted.normalize("NFD").toLowerCase();
    let note = this.notes.find(same);
    if (!note) {
      await exec("mkdir", ["-p", folder ? `${notesDir()}/${folder}` : notesDir()]).catch(() => {});
      await writeTextFile(notePath(wanted), `# ${name}\n\n`, null).catch(() => {});
      await this.list();
      note = this.notes.find(same) ?? wanted;
    }
    cx.notify();
    await openInObsidian(note);
  }

  startNaming(cx) {
    if (this.naming) return;
    this.naming = InputState.new({ placeholder: "Note name, then Enter" });
    this.naming.on("submit", (_e, cx) => cx.spawn((cx) => this.create(this.naming?.value(), cx)));
    this.naming.focus();
    cx.notify();
  }

  /** The agent to send to: the focused one, else the space's only agent. */
  sendTarget() {
    const list = agents(), here = list.find((a) => a.address === focused()?.terminal);
    if (here) return here;
    const mine = list.filter((a) => a.space === activeSpace()?.id);
    return mine.length === 1 ? mine[0] : null;
  }

  /** Types the note's path into the agent's prompt without pressing Enter: Herdr pastes it
   *  from the clipboard (hc send would submit it). The clipboard is saved first and put back
   *  after, unless something new was copied meanwhile. Sends run one at a time. */
  sendToAgent(note, cx) {
    const agent = this.sendTarget();
    if (!agent) return notify({ title: "Which agent?", body: "Click the agent's pane, then ➤ on the note." });
    this.sending = this.sending.then(() => this.send(note, agent, cx)).catch(() => {});
    return this.sending;
  }

  async send(note, agent, cx) {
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

  row(note, showFolder, t) {
    const stop = (_e, cx) => cx.stop_propagation();
    return h_flex().id(`note-${note}`).h(30).flex_none().pl(8).pr(4).gap(8).items_center().rounded(6)
      .cursor_pointer().text_size(13).hover((s) => s.bg(t.hover)).tooltip("Open in Obsidian")
      .on_click((_e, cx) => cx.spawn(() => openInObsidian(note)))
      .child(svg("mods/my-files/file.svg").size(14).flex_none().text_color(t.muted))
      .when(showFolder && note.includes("/"), (el) => el.child(div().flex_none().text_color(t.dim).child(note.split("/")[0])))
      .child(div().flex_1().min_w(0).truncate().child(baseName(note)))
      .child(div().id(`send-${note}`).size(24).flex_none().flex().items_center().justify_center().rounded(6)
        .hover((s) => s.bg(t.selected)).tooltip("Send to agent")
        .on_mouse_down("left", stop)
        .on_click((_e, cx) => { cx.stop_propagation(); cx.spawn((cx) => this.sendToAgent(note, cx)); })
        .child(svg(ICON("send")).size(14).text_color(t.muted)));
  }

  render() {
    const t = theme(), space = activeSpace();
    const mine = this.spaceNotes(space), others = this.notes.filter((n) => !mine.includes(n));
    const heading = (label) => div().px(8).pt(10).pb(2).text_size(11).text_color(t.dim).child(label);
    return v_flex().id("notes").size_full().min_h(0).gap(4).text_color(t.foreground)
      .child(h_flex().h(32).flex_none().gap(4).items_center()
        .child(div().flex_1().min_w(0).px(8).truncate().text_size(13).font_semibold().child(space?.name ?? "Notes"))
        .child(div().id("new-note").size(26).flex_none().flex().items_center().justify_center().rounded(6).cursor_pointer()
          .hover((s) => s.bg(t.hover)).tooltip("New note").on_click((_e, cx) => this.startNaming(cx))
          .child(svg(ICON("plus")).size(14).text_color(t.muted))))
      .when(Boolean(this.naming), (el) => el.child(h_flex().gap(6).items_center()
        .child(div().flex_1().child(Input.new(this.naming)))
        .child(div().id("cancel-name").px(6).text_size(12).text_color(t.muted).cursor_pointer()
          .on_click((_e, cx) => { this.naming?.release(); this.naming = null; cx.notify(); }).child("Cancel"))))
      .child(v_flex().id("note-list").flex_1().min_h(0).gap(1).overflow_y_scrollbar()
        .children(mine.map((note) => this.row(note, false, t)))
        .when(!mine.length, (el) => el.child(v_flex().items_center().gap(8).py(24)
          .child(div().text_size(13).text_color(t.muted).child(space ? `No notes for ${space.name} yet.` : "No notes yet."))
          .child(div().id("first-note").px(10).h(28).flex().items_center().rounded(6).bg(t.solid)
            .text_color(t.solid_foreground).text_size(13).cursor_pointer()
            .on_click((_e, cx) => this.startNaming(cx)).child("New note"))))
        .when(others.length > 0, (el) => el.child(heading("Other notes")).children(others.map((note) => this.row(note, true, t)))));
  }
}
