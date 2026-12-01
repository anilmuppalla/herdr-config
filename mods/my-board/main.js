// A board of tasks, the same in every space. The global orchestrator (orchestrator/ in the
// app folder) routes each new card, starts its agents and follows them; the watcher copy
// (props.part "watch", see watch.js) tells it what changed. Without a running orchestrator,
// a new card is routed by route.py (one headless Claude call) as in v1.
// Agent terminals carry the label herdr.board=<task id>. A card can have several sessions;
// each one is a row that jumps to its tab, or reopens the Claude session if the tab is gone.
// An expanded card shows each session's last answer (store.py reads it from the transcript
// when the agent finishes) and a reply box that types Anil's follow-up into the latest one.
// Files (dropped, or picked with the clip) attach to the new task, to a card before its
// agent starts (they go in its first message), or to the next reply once it has one.
// All writes go through store.py, which board-hc uses too.
import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, TextareaState, Textarea, Scrollbar, TextView } from "gpui-base";
import { exec, hc, spaces, panes, terminals, run, theme, home, appHome, notify, readTextFile, checking, props, pickFiles, knownAgents } from "herdr";
import { DIR, LABEL, START_GRACE_MS, loadTasks, take, watchBoard, store, sessionsOf, indexTerms, liveTerms, runsAgent, orchestrator, withFiles, attachFiles, detachFile, claimLaunch } from "./common.js";
import { Watcher } from "./watch.js";

const ROUTE = `${appHome()}/mods/my-board/route.py`;
const SECTIONS = [
  { id: "todo", label: "To do", color: "dim" },
  { id: "working", label: "Working", color: "working" },
  { id: "needs", label: "Needs you", color: "blocked" },
  { id: "done", label: "Done", color: "done" },
];
const STATUS_COLOR = { working: "working", blocked: "blocked", done: "done", idle: "idle" };
// The agents a new card can start, picked by icon; Claude is the default.
const AGENTS = ["claude", "codex", "cursor"];
// Card agents run without permission prompts: Codex in approve-for-me mode, Cursor in Run Everything.
const NO_PROMPTS = { codex: "--approve-for-me", cursor: "--yolo" };
const FALLBACK = { claude: { key: "claude", name: "Claude Code", icon: "icons/claude.svg", tint: false, run: ["claude"], installed: true } };

const base = (path) => path.replace(/\/+$/, "").split("/").pop() || path;
const short = (text) => text.length > 32 ? `${text.slice(0, 31)}…` : text;
const merged = (a, b) => [...new Set([...(a ?? []), ...(b ?? [])])];
const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

// This computer's open spaces with the folder they work in: the first terminal's live
// folder, as the default mods take it, else the space's own folder.
function openSpaces() {
  const all = panes();
  return spaces().filter((s) => !s.machine).map((s) => {
    const tabs = new Set(s.tabs.map((tab) => tab.id));
    const cwd = all.find((p) => tabs.has(p.tab) && p.terminal && p.cwd)?.cwd;
    return { id: s.id, name: s.name, folder: s.folder || cwd || home() };
  });
}

export default class Board extends View {
  init(_props, cx) {
    this.part = props()?.part ?? null;
    if (this.part === "global-waiting") return;
    if (this.part === "watch") {
      this.watcher = new Watcher();
      if (!checking()) this.watcher.init(cx);
      return;
    }
    this.tasks = [];
    this.routing = new Set();
    this.starting = new Set();
    this.folders = [];
    this.picking = null;
    this.open = new Set(); // expanded cards
    this.threads = {};
    this.replies = {}; // reply box per card
    this.replyNote = {}; // why a reply didn't go out
    this.sending = new Set();
    this.attach = []; // files for the next new task
    this.claimTimers = new Set(); // expiry times of launch claims a redraw is set for
    this.replyFiles = {}; // files for the next reply, per card
    this.filter = null; // a SECTIONS id shows only that section; null shows all
    this.agent = "claude"; // the agent the next new task starts
    this.agents = { ...FALLBACK }; // knownAgents() by key: name, icon, run, installed
    // Grows as you type; Shift+Enter adds a line, Enter adds the task.
    this.input = TextareaState.new({ placeholder: "Add a task…" });
    this.input.set_auto_grow(1, 8);
    this.input.on("submit", (e, cx) => {
      if (e.shift) return;
      if (!e.secondary) {
        // A plain Enter has already typed a newline at the cursor: take it back.
        const v = this.input.value(), at = this.input.selected_range().end;
        this.input.set_value(v.slice(0, at).replace(/\n[ \t]*$/, "") + v.slice(at));
      }
      this.add(cx);
    });
    if (checking()) return;
    cx.spawn(async (cx) => {
      await this.reload();
      await this.loadEvents();
      this.armClaimExpiry(cx);
      cx.notify();
      this.loadFolders(cx);
      knownAgents().then((list) => {
        for (const a of list) if (AGENTS.includes(a.key)) this.agents[a.key] = a;
        cx.notify();
      }).catch(() => {});
      // Cards the fallback router took that never got routed (the app closed meanwhile).
      for (const task of this.tasks) if (task.fallback && !sessionsOf(task).length && !task.needs) this.route(task, cx);
      await watchBoard(cx, async (kinds) => {
        const all = kinds.has("all");
        if (all || kinds.has("tasks")) { await this.reload(); this.armClaimExpiry(cx); }
        if (all || kinds.has("events")) await this.loadEvents();
        if (all || kinds.has("threads")) for (const id of this.open) this.loadThread(id, cx);
        cx.notify();
      });
    });
  }

  // A board that can't be read keeps the one shown, with the error above it.
  async reload() {
    try {
      take(this, await loadTasks());
      this.loaded = true;
      this.readError = null;
    } catch (e) { this.readError = String(e.message ?? e); }
  }

  // The watcher's events.json: what is queued for the orchestrator, and its health.
  async loadEvents() {
    try {
      const e = JSON.parse(await readTextFile(`${DIR}/events.json`) || "{}");
      this.waiting = e.queue?.length ?? 0;
      this.health = e.orchestrator ?? null;
    } catch {}
  }

  // The orchestrator takes new cards only while it is running and not stuck on a prompt.
  orchestratorReady(all = terminals()) {
    const orch = orchestrator(all);
    return Boolean(orch) && (!this.health || this.health.terminal !== orch.address || this.health.state === "ready" || this.health.state === "starting");
  }

  loadFolders(cx) {
    cx.spawn(async (cx) => {
      try {
        const r = await exec("python3", ["-I", ROUTE, "folders"], { timeout: 10000 });
        if (r.code === 0) { this.folders = JSON.parse(r.stdout); cx.notify(); }
      } catch {}
    });
  }

  async write(...args) {
    try { take(this, await store(...args)); }
    catch (e) { notify({ title: "Board didn't save", body: String(e.message ?? e), level: "error" }); }
  }

  // Records a just-launched terminal as a card session, or ends it and throws: an agent the
  // card doesn't record would run with nothing on the board following it.
  async saveSession(terminal, ...args) {
    try { take(this, await store(...args)); }
    catch (e) { await hc(["kill", terminal]).catch(() => {}); throw e; }
  }

  add(cx) {
    const text = this.input.value().trim();
    if (!text) return;
    this.input.set_value("");
    const files = this.attach;
    this.attach = [];
    const picked = this.agents[this.agent] ?? FALLBACK.claude;
    this.agent = "claude";
    // With the orchestrator running, it routes the card (the watcher tells it).
    const task = { id: `task-${Date.now().toString(36)}`, text, sessions: [], ...(files.length ? { files } : {}), agent: { key: picked.key, argv: picked.run }, note: null, created: Date.now(), fallback: !this.orchestratorReady() };
    this.tasks.push(task);
    cx.notify();
    cx.spawn(async (cx) => {
      await this.write("add", task);
      if (task.fallback) this.route(task, cx);
      cx.notify();
    });
  }

  route(task, cx) {
    this.routing.add(task.id);
    cx.spawn(async (cx) => {
      let answer;
      try {
        const r = await exec("python3", ["-I", ROUTE, "route", JSON.stringify({ task: withFiles(task.text, task.files), spaces: openSpaces() })], { timeout: 120000 });
        answer = r.code === 0 ? JSON.parse(r.stdout) : { kind: "unsure", note: `Router failed: ${r.stderr.trim().split("\n").pop()}` };
      } catch (e) { answer = { kind: "unsure", note: `Router failed: ${e}` }; }
      this.routing.delete(task.id);
      if (!this.tasks.some((x) => x.id === task.id)) return; // deleted while routing
      if (answer.kind === "unsure") {
        await this.write("set", task.id, { needs: { reason: answer.note || "No clear match", at: Date.now() } });
        return cx.notify();
      }
      await this.start(task, answer.kind === "space" ? { space: answer.space } : { folder: answer.folder }, cx, answer.note);
    });
  }

  // Starts the card's agent (Claude for cards made before the picker) in the background. `herdr-app do` answers with the new terminal's address
  // (run() returns nothing), which is then labeled with the task id. Mode "new" starts only a card
  // with no agent, "move" one more; either way, never while another launch (the orchestrator's)
  // holds the card. Returns why it didn't start, or null.
  async start(task, where, cx, note = null, mode = "new") {
    this.starting.add(task.id);
    cx.notify();
    let token = null;
    try {
      // The claim returns the card's files as they are now; any attached after it go with a reply.
      const claim = await claimLaunch(task.id, mode);
      if (!claim.claimed) return claim.why;
      token = claim.task.launching;
      const message = withFiles(task.text, claim.task.files);
      const argv = [...(task.agent?.argv ?? ["claude"])];
      const flag = NO_PROMPTS[task.agent?.key];
      if (flag && !argv.includes(flag)) argv.push(flag);
      // The tab starts in the folder the card records, not wherever the space's focused pane is.
      const folder = where.folder ?? openSpaces().find((s) => s.id === where.space)?.folder ?? null;
      const command = where.space
        ? ["tab.new", { space: where.space, ...(folder ? { folder } : {}), argv, task: message, name: short(task.text), focus: false }]
        : ["space.new", { folder, argv, task: message, focus: false }];
      const made = await this.launch(command, task.id);
      await this.saveSession(made.terminal, "session", task.id, { terminal: made.terminal, space: made.space, folder, session: null, started: Date.now() });
      await this.write("set", task.id, { needs: null, done: null, note });
    } catch (e) {
      await this.write("set", task.id, { needs: { reason: `Couldn't start the agent: ${e.message ?? e}`, at: Date.now() } });
    } finally {
      if (token) await this.write("release", task.id, token);
      this.starting.delete(task.id);
      cx.notify();
    }
  }

  async launch([name, args], taskId) {
    const r = await exec("herdr-app", ["do", name, JSON.stringify(args)]);
    const made = JSON.parse(r.stdout || "{}");
    if (r.code !== 0 || !made.terminal) throw new Error(made.error || r.stderr.trim() || "no terminal");
    const label = await hc(["label", made.terminal, `${LABEL}=${taskId}`]).catch((e) => ({ code: 1, stderr: String(e) }));
    if (label.code !== 0) { // unlabeled, board-hc and the watcher can't tie it to the card: end it
      await hc(["kill", made.terminal]).catch(() => {});
      throw new Error(`couldn't label its terminal: ${label.stderr?.trim() || "hc label failed"}`);
    }
    return made;
  }

  remove(task, cx) {
    this.tasks = this.tasks.filter((x) => x !== task);
    if (this.picking === task.id) this.picking = null;
    cx.notify();
    cx.spawn(async (cx) => { await this.write("rm", task.id); cx.notify(); });
  }

  // A session row: its live terminal, else (tab gone) its Claude session reopened in its
  // space, or in a new space on its folder, as my-reopen does.
  openSession(task, s, cx) {
    const term = terminals().find((x) => x.address === s.terminal);
    if (runsAgent(term, s)) return run("pane.focus", { terminal: term.address });
    if (!s.session) return notify({ title: "That session can't be reopened", body: (task.agent?.key ?? "claude") === "claude" ? "Its Claude session id was never recorded." : "Only Claude sessions can be reopened.", level: "info", timeout: 3000 });
    cx.spawn(async (cx) => {
      try {
        const made = await this.launch(this.resumeCommand(task, s), task.id);
        await this.saveSession(made.terminal, "set-session", task.id, s.terminal, { terminal: made.terminal, space: made.space, started: Date.now() });
        run("pane.focus", { terminal: made.terminal });
      } catch (e) { notify({ title: "Couldn't reopen the session", body: String(e.message ?? e), level: "error" }); }
      cx.notify();
    });
  }

  resumeCommand(task, s, extra = {}) {
    const args = { argv: ["claude", "--resume", s.session], ...extra };
    if (s.folder) args.folder = s.folder;
    return spaces().some((x) => x.id === s.space)
      ? ["tab.new", { ...args, space: s.space, name: short(task.text) }]
      : ["space.new", args];
  }

  // Made when the card opens: Herdr doesn't allow creating an input during render.
  replyBox(id) {
    if (!this.replies[id]) {
      this.replies[id] = InputState.new({ placeholder: "Reply to the agent…" });
      this.replies[id].on("submit", (_e, cx) => this.reply(id, cx));
    }
    return this.replies[id];
  }

  // Anil's follow-up goes straight to the card's latest session, only while it is idle or
  // done; a closed tab is reopened (claude --resume, no focus) with the reply as its first
  // message. The card leaves Done, and the agent's next finish reaches the orchestrator.
  reply(id, cx) {
    const task = this.tasks.find((x) => x.id === id), box = this.replies[id];
    const files = this.replyFiles[id] ?? [], raw = box?.value() ?? "";
    const typed = raw.trim() || (files.length ? "See the attached files." : "");
    if (!task || !typed || this.sending.has(id)) return;
    const text = withFiles(typed, files);
    const s = sessionsOf(task).at(-1);
    const live = s && terminals().find((x) => x.address === s.terminal);
    const term = runsAgent(live, s) ? live : null;
    const why = !s ? "No agent has started for this card yet."
      : term && term.status === "blocked" ? "The agent is waiting on a prompt in its tab; answer it there."
      : term && !["idle", "done"].includes(term.status) ? `The agent is ${term.status ?? "starting"}; send again when it stops.`
      : !term && !s.session ? ((task.agent?.key ?? "claude") === "claude" ? "Its tab is gone and its Claude session id was never recorded." : "Its tab is gone, and only Claude sessions can be reopened.") : null;
    this.replyNote[id] = why;
    if (why) return cx.notify();
    this.sending.add(id);
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        let address = term?.address;
        if (term) {
          const r = await hc(["send", "--", address, text]);
          if (r.code !== 0) throw new Error(r.stderr.trim() || "hc send failed");
        } else {
          const made = await this.launch(this.resumeCommand(task, s, { task: text, focus: false }), id);
          address = made.terminal;
          await this.saveSession(address, "set-session", id, s.terminal, { terminal: address, space: made.space, started: Date.now() });
        }
        // Keep what Anil typed or attached while it was sending.
        if (box.value() === raw) box.set_value("");
        this.replyFiles[id] = (this.replyFiles[id] ?? []).filter((f) => !files.includes(f));
        await this.write("thread", id, address, "anil", text);
        await this.write("set", id, { done: null, needs: null });
        this.loadThread(id, cx);
      } catch (e) { this.replyNote[id] = `Didn't send: ${e.message ?? e}`; }
      this.sending.delete(id);
      cx.notify();
    });
  }

  // Files dropped on a card: before its agent starts they join the card (and its first
  // message); once it has started or is starting (store.py decides, under its lock), they wait
  // for the next reply, and the card opens to show them.
  attachToCard(task, paths, cx) {
    if (!paths?.length) return;
    const id = task.id;
    cx.spawn(async (cx) => {
      try {
        const r = await attachFiles(id, paths);
        take(this, r.tasks);
        if (!r.attached) {
          this.replyFiles[id] = merged(this.replyFiles[id], paths);
          if (!this.open.has(id)) { this.open.add(id); this.replyBox(id); this.loadThread(id, cx); }
        }
      } catch (e) { notify({ title: "Couldn't attach the files", body: String(e.message ?? e), level: "error" }); }
      cx.notify();
    });
  }

  // store.py refuses once a launch has claimed the card: the file is already in its first message.
  detachFromCard(task, path, cx) {
    cx.spawn(async (cx) => {
      try {
        const r = await detachFile(task.id, path);
        take(this, r.tasks);
        if (!r.detached) notify({ title: "That file can't be removed", body: "The card's agent is starting, and the file is already in its first message.", level: "info", timeout: 4000 });
      } catch (e) { notify({ title: "Board didn't save", body: String(e.message ?? e), level: "error" }); }
      cx.notify();
    });
  }

  // A launch claim hides the file chips' remove buttons; redraw when an abandoned one
  // expires (store.py's LAUNCH_MS) so they come back.
  armClaimExpiry(cx) {
    for (const task of this.tasks) {
      const at = (task.launching ?? 0) + 120000;
      if (sessionsOf(task).length || at <= Date.now() || this.claimTimers.has(at)) continue;
      this.claimTimers.add(at);
      cx.timer.after(at - Date.now() + 50, (cx) => { this.claimTimers.delete(at); cx.notify(); });
    }
  }

  pickFor(onPicked, cx) {
    cx.spawn(async (cx) => {
      try { const paths = await pickFiles({ prompt: "Attach files", multiple: true }); if (paths?.length) onPicked(paths, cx); }
      catch (e) { notify({ title: "Couldn't pick files", body: String(e.message ?? e), level: "error" }); }
      cx.notify();
    });
  }

  agentIcon(key, size, t) {
    const a = this.agents[key] ?? { icon: `icons/${key}.svg`, tint: key === "cursor" };
    return a.tint ? svg(a.icon).size(size).text_color(t.foreground) : image(a.icon).size(size);
  }

  // One icon per agent; the lit one starts the next new task.
  agentPicker(t) {
    return h_flex().id("board-agents").flex_none().gap(2).items_center().children(AGENTS.map((key) => {
      const a = this.agents[key], on = this.agent === key, ok = Boolean(a?.installed);
      return div().id(`board-agent-${key}`).flex_none().size(24).rounded(5).flex().items_center().justify_center()
        .border_1().border_color(on ? t.accent : "#00000000").when(on, (el) => el.bg(t.selected))
        .opacity(on ? 1 : ok ? 0.45 : 0.2).tooltip(ok ? `Start with ${a.name}` : `${a?.name ?? key} isn't installed`)
        .when(ok, (el) => el.cursor_pointer().hover((s) => s.opacity(1))
          .on_click((_e, cx) => { cx.stop_propagation(); this.agent = key; cx.notify(); }))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .child(this.agentIcon(key, 14, t));
    }));
  }

  clip(id, tip, onPicked, t) {
    return div().id(id).flex_none().size(24).rounded(5).flex().items_center().justify_center().cursor_pointer()
      .text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(tip)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); this.pickFor(onPicked, cx); })
      .child(svg("mods/my-board/clip.svg").size(13));
  }

  // One chip per file: its name (full path on hover), with × when onRemove is given.
  chips(id, files, t, onRemove = null) {
    return h_flex().flex_wrap().gap(4).children(files.map((f, i) => h_flex().id(`${id}-${i}`).max_w_full().h(20).pl(6).pr(onRemove ? 2 : 6).gap(3)
      .items_center().rounded(4).bg(t.raised).text_size(11).text_color(t.muted).tooltip(f)
      .child(div().min_w(0).truncate().child(base(f)))
      .when(Boolean(onRemove), (el) => el.child(div().id(`${id}-${i}-x`).flex_none().size(16).rounded(3).flex().items_center().justify_center()
        .cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => { cx.stop_propagation(); onRemove(f, cx); })
        .child(svg("mods/pane/close.svg").size(9))))));
  }

  loadThread(id, cx) {
    cx.spawn(async (cx) => {
      const text = await readTextFile(`${DIR}/threads/${id}.jsonl`).catch(() => null);
      this.threads[id] = (text ?? "").split("\n").filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
      cx.notify();
    });
  }

  sectionOf(task, terms) {
    if (this.routing.has(task.id) || this.starting.has(task.id)) return "todo";
    if (task.done) return "done";
    const sessions = sessionsOf(task);
    if (!sessions.length) return task.needs ? "needs" : "todo";
    if (terms.some((x) => x.status === "blocked")) return "needs";
    const fresh = sessions.some((s) => Date.now() - (s.started ?? 0) < START_GRACE_MS);
    if (terms.some((x) => x.status === "working") || (fresh && terms.length)) return "working";
    if (task.needs) return "needs";
    // Idle but not done: the orchestrator decides; without it, v1's rule (finished).
    return terms.length && orchestrator() ? "working" : "done";
  }

  // Anil picked (or moved the card to) a space: start a fresh agent there, leaving any earlier
  // session and its agent as they are, and remember the pick for routing similar tasks.
  pick(task, c, cx) {
    this.picking = null;
    const moved = sessionsOf(task).length > 0;
    cx.spawn(async (cx) => {
      await this.write("example", c.folder, task.text);
      const why = await this.start(task, c.where, cx, `${moved ? "Moved" : "Space picked"} by Anil: ${c.label}`, moved ? "move" : "new");
      if (why) notify({ title: "Agent not started", body: `This card: ${why}.`, level: "info", timeout: 4000 });
    });
  }

  // Open spaces, then folders without one.
  picker(task, t) {
    const open = openSpaces();
    const used = new Set(open.map((s) => s.folder.replace(/\/+$/, "")));
    const choices = [
      ...open.map((s) => ({ key: s.id, label: s.name, folder: s.folder, meta: s.folder.replace(home(), "~"), where: { space: s.id } })),
      ...this.folders.filter((f) => !used.has(f)).map((f) => ({ key: f, label: base(f), folder: f, meta: f.replace(home(), "~"), where: { folder: f } })),
    ];
    return v_flex().id(`pick-${task.id}`).max_h(220).overflow_y_scroll().mt(6).rounded(6).border_1().border_color(t.border).bg(t.background)
      .children(choices.map((c, i) => h_flex().id(`pick-${task.id}-${i}`).h(28).flex_none().px(8).gap(6).items_center().cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => { cx.stop_propagation(); this.pick(task, c, cx); })
        .child(div().flex_none().text_color(c.where.space ? t.foreground : t.muted).child(c.where.space ? c.label : `+ ${c.label}`))
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(c.meta))));
  }

  sessionRow(task, s, i, idx, t) {
    const live = idx.byAddress.get(s.terminal), term = runsAgent(live, s) ? live : null;
    const status = term ? term.status ?? "starting" : "closed";
    const space = idx.spaces.get(s.space), tabId = term && idx.tabOf.get(term.address);
    const tab = tabId && space?.tabs.find((tb) => tb.id === tabId);
    const where = [space?.name ?? (s.folder ? base(s.folder) : null), tab && (tab.named ? tab.name : `tab ${tab.index}`)].filter(Boolean).join(" / ");
    const linked = Boolean(term || s.session);
    return h_flex().id(`session-${task.id}-${i}`).h(22).gap(6).px(4).items_center().rounded(4).cursor_pointer()
      .when(linked, (el) => el.border_1().border_color(t.border))
      .hover((st) => st.bg(t.hover)).tooltip(term ? "Go to this agent" : s.session ? "Reopen this session" : "Closed")
      .on_click((_e, cx) => { cx.stop_propagation(); this.openSession(task, s, cx); })
      .child(div().size(6).flex_none().rounded(3).bg(t[STATUS_COLOR[status]] ?? t.dim))
      .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(linked ? t.accent : t.muted).when(linked, (el) => el.underline()).child(where || s.terminal))
      .child(div().flex_none().text_size(11).text_color(t.dim).child(status))
      .when(linked, (el) => el.child(div().flex_none().text_size(11).font_semibold().text_color(t.accent).child(term ? "Open ›" : "Reopen ›")));
  }

  thread(task, t) {
    const entries = this.threads[task.id] ?? [];
    return v_flex().gap(6).mt(4).pt(6).border_t(1).border_color(t.border)
      .child(div().text_size(11).font_semibold().text_color(t.dim).child("Messages to the agents"))
      .when(!entries.length, (el) => el.child(div().text_size(11.5).text_color(t.dim).child("None yet.")))
      .children(entries.map((e) => v_flex().gap(1)
        .child(div().text_size(10.5).text_color(e.from === "anil" ? t.accent : t.dim)
          .child(`${clock(e.at)} ${e.from === "anil" ? "Anil" : "Orchestrator"} → ${e.terminal}`))
        .child(div().text_size(11.5).text_color(t.foreground).child(e.text))));
  }

  answer(task, s, i, t) {
    return div().id(`answer-${task.id}-${i}`).mx(4).mb(4).px(8).py(6).rounded(5).bg(t.background).text_size(12)
      .cursor_default().on_click((_e, cx) => cx.stop_propagation())
      .child(TextView.markdown(`answer-md-${task.id}-${i}`, s.answer).selectable(true));
  }

  replyRow(task, t) {
    const id = task.id, sending = this.sending.has(id);
    return v_flex().id(`reply-${id}`).gap(3).mt(4).cursor_default()
      .on_click((_e, cx) => cx.stop_propagation())
      .child(h_flex().gap(6).items_center()
        .child(div().id(`reply-input-${id}`).flex_1().h(28).px(8).flex().items_center().rounded(6).border_1().border_color(t.border)
          .bg(t.background).cursor_text().on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .child(Input.new(this.replies[id]).flex_1().h_full().text_size(12).text_color(t.foreground)))
        .child(this.clip(`reply-clip-${id}`, "Attach files to the reply", (paths, cx) => {
          this.replyFiles[id] = merged(this.replyFiles[id], paths); cx.notify();
        }, t))
        .child(div().id(`reply-send-${id}`).flex_none().h(28).px(10).flex().items_center().rounded(6).border_1().border_color(t.border)
          .text_size(11.5).text_color(sending ? t.dim : t.foreground).cursor_pointer().hover((st) => st.bg(t.hover))
          .on_click((_e, cx) => { cx.stop_propagation(); this.reply(id, cx); })
          .child(sending ? "Sending…" : "Send")))
      .when(Boolean(this.replyFiles[id]?.length), (el) => el.child(this.chips(`reply-file-${id}`, this.replyFiles[id], t, (f, cx) => {
        this.replyFiles[id] = this.replyFiles[id].filter((x) => x !== f); cx.notify();
      })))
      .when(Boolean(this.replyNote[id]), (el) => el.child(div().text_size(11).text_color(t.blocked).child(this.replyNote[id])));
  }

  card(task, section, terms, idx, t) {
    const sessions = sessionsOf(task);
    const state = this.routing.has(task.id) ? "Routing…" : this.starting.has(task.id) ? "Starting…"
      : !sessions.length && !task.needs ? (task.fallback ? null : "Waiting for the orchestrator…") : null;
    const unsure = section === "needs" && !sessions.length;
    const expanded = this.open.has(task.id);
    return v_flex().id(`card-${task.id}`).flex_none().p(8).gap(3).rounded(7).border_1().border_color(t.border).bg(t.surface)
      .cursor_pointer().hover((s) => s.bg(t.hover))
      .on_drop((e, cx) => this.attachToCard(task, e.paths, cx))
      .on_click((_e, cx) => {
        if (expanded) this.open.delete(task.id); else { this.open.add(task.id); this.replyBox(task.id); this.loadThread(task.id, cx); }
        cx.notify();
      })
      .child(h_flex().gap(6).items_start()
        .child(div().flex_none().mt(2).child(this.agentIcon(task.agent?.key ?? "claude", 13, t)))
        .child(div().flex_1().min_w(0).text_color(t.foreground).child(task.text))
        .child(div().id(`delete-${task.id}`).flex_none().size(18).rounded(4).flex().items_center().justify_center()
          .text_color(t.dim).hover((s) => s.bg(t.raised).text_color(t.foreground)).tooltip("Delete task")
          .on_click((_e, cx) => { cx.stop_propagation(); this.remove(task, cx); })
          .child(svg("mods/pane/close.svg").size(11))))
      .when(Boolean(task.files?.length), (el) => el.child(this.chips(`file-${task.id}`, task.files, t,
        sessions.length || Date.now() - (task.launching ?? 0) < 120000 ? null : (f, cx) => this.detachFromCard(task, f, cx))))
      .when(Boolean(state), (el) => el.child(div().text_size(11.5).text_color(t.dim).child(state)))
      .when(Boolean(task.needs), (el) => el.child(div().text_size(11.5).text_color(t.blocked).child(task.needs.reason)))
      .when(Boolean(task.note), (el) => el.child(div().text_size(11.5).text_color(t.muted).when(!expanded, (d) => d.truncate()).child(task.note)))
      .when(sessions.length > 0, (el) => el.child(v_flex().gap(1).children(sessions.flatMap((s, i) =>
        [this.sessionRow(task, s, i, idx, t), ...(expanded && s.answer ? [this.answer(task, s, i, t)] : [])]))))
      .when(unsure || (expanded && sessions.length > 0), (el) => el
        .child(div().id(`pick-open-${task.id}`).mt(2).px(6).py(2).rounded(5).border_1().border_color(t.border)
          .text_size(11.5).text_color(t.foreground).hover((s) => s.bg(t.hover)).cursor_pointer()
          .tooltip(unsure ? "Choose where an agent starts" : "Start a fresh agent for this card in another space")
          .on_click((_e, cx) => { cx.stop_propagation(); this.picking = this.picking === task.id ? null : task.id; cx.notify(); })
          .child(`${unsure ? "Pick a space" : "Move"} ${this.picking === task.id ? "▴" : "▾"}`))
        .when(this.picking === task.id, (el) => el.child(this.picker(task, t))))
      .when(expanded, (el) => el.child(this.thread(task, t)).when(sessions.length > 0 && Boolean(this.replies[task.id]), (el) => el.child(this.replyRow(task, t))));
  }

  render() {
    const t = theme();
    if (this.part === "watch") { this.watcher.observe(); return ""; }
    if (this.part === "global-waiting") {
      return div().size_full().flex().items_center().justify_center().p(16).bg(t.background)
        .text_size(12).text_color(t.muted).child("Starting the global orchestrator…");
    }
    // Looked up once per render: every card and session row reads from these.
    const all = terminals(), idx = indexTerms(all);
    idx.spaces = new Map(spaces().map((x) => [x.id, x]));
    idx.tabOf = new Map(panes().filter((p) => p.terminal).map((p) => [p.terminal, p.tab]));
    const groups = Object.fromEntries(SECTIONS.map((s) => [s.id, []]));
    for (const task of this.tasks) {
      const terms = liveTerms(task, idx);
      groups[this.sectionOf(task, terms)].push([task, terms]);
    }
    groups.done.reverse(); // newest done first
    const orch = orchestrator(all);
    const stuck = orch && this.health?.terminal === orch.address && this.health.state === "needs-you";
    if (!this.tasks.length) this.filter = null; // an empty board shows only its own message
    const shown = this.filter && SECTIONS.find((s) => s.id === this.filter);
    const filters = h_flex().id("board-filters").flex_none().px(10).py(6).gap(4).flex_wrap().border_b(1).border_color(t.border)
      .children([{ id: null, label: "All", count: this.tasks.length }, ...SECTIONS.map((s) => ({ ...s, count: groups[s.id].length }))].map((f) => {
        const on = this.filter === f.id;
        return h_flex().id(`filter-${f.id ?? "all"}`).h(24).px(8).gap(5).items_center().rounded(12).border_1().cursor_pointer()
          .border_color(on ? t.accent : t.border).bg(on ? t.selected : t.background).hover((st) => st.bg(on ? t.selected : t.hover))
          .on_click((_e, cx) => { this.filter = on || !f.id ? null : f.id; cx.notify(); })
          .when(Boolean(f.color), (el) => el.child(div().size(6).rounded(3).bg(t[f.color])))
          .child(div().text_size(11.5).text_color(on ? t.foreground : f.count ? t.muted : t.dim).child(f.label))
          .child(div().text_size(10.5).text_color(t.dim).child(String(f.count)));
      }));
    const sections = SECTIONS.filter((s) => groups[s.id].length && (!shown || shown === s)).map((s) => v_flex().id(`section-${s.id}`).flex_none().gap(6)
      .child(h_flex().gap(6).items_center()
        .child(div().size(7).rounded(4).bg(t[s.color]))
        .child(div().font_semibold().text_size(12).text_color(t.muted).child(s.label))
        .child(div().text_size(11).text_color(t.dim).child(String(groups[s.id].length))))
      .children(groups[s.id].map(([task, terms]) => this.card(task, s.id, terms, idx, t))));
    return v_flex().id("board").size_full().min_h(0).rounded(10).overflow_hidden().bg(t.background).border_1().border_color(t.border)
      .text_color(t.foreground).text_size(13)
      .child(h_flex().h(42).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().flex_1().font_semibold().child("Board"))
        .when(this.waiting > 0, (el) => el.child(div().text_size(11).text_color(t.dim)
          .tooltip("Events queued for the orchestrator; they go out when it is idle")
          .child(`${this.waiting} event${this.waiting === 1 ? "" : "s"} waiting`)))
        .child(stuck
          ? div().id("orchestrator-needs-you").text_size(11).text_color(t.blocked).cursor_pointer().hover((st) => st.underline())
            .tooltip("It is waiting on a prompt. New cards are routed with route.py until it is back.")
            .on_click(() => { run("layout.select", { stack: "panel-body", child: "global" }); run("pane.focus", { terminal: orch.address }); })
            .child("Orchestrator needs you")
          : div().text_size(11).text_color(orch ? t.muted : t.dim).tooltip("The global orchestrator (Orchestrator panel)")
            .child(orch ? `Orchestrator ${orch.status ?? "starting"}` : "Orchestrator off: routing with route.py"))
        .child(div().px(5).py(1).rounded(4).border_1().border_color(t.border).text_size(10).text_color(t.muted).child(String(this.tasks.length))))
      .child(v_flex().id("board-add").flex_none().p(10).gap(6).border_b(1).border_color(t.border)
        .on_drop((e, cx) => { this.attach = merged(this.attach, e.paths); cx.notify(); })
        .child(div().id("board-input").min_h(32).py(4).pl(10).pr(4).gap(4).flex().items_end().rounded(8).border_1().border_color(t.border).cursor_text()
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .child(Textarea.new(this.input).flex_1().self_center().text_size(12.5).text_color(t.foreground))
          .child(this.agentPicker(t))
          .child(this.clip("board-clip", "Attach files to the new task (or drop them here)", (paths, cx) => {
            this.attach = merged(this.attach, paths); cx.notify();
          }, t)))
        .when(this.attach.length > 0, (el) => el.child(this.chips("attach", this.attach, t, (f, cx) => {
          this.attach = this.attach.filter((x) => x !== f); cx.notify();
        }))))
      .when(Boolean(this.readError), (el) => el.child(div().flex_none().px(14).py(6).border_b(1).border_color(t.border)
        .text_size(11.5).text_color(t.blocked)
        .child(`Couldn't read the board${this.loaded ? "; showing the last one read" : ""}: ${this.readError}`)))
      .when(this.tasks.length > 0, (el) => el.child(filters))
      .child(div().flex_1().min_h(0).relative()
        .child(v_flex().id("board-list").absolute().inset_0().overflow_y_scroll().p(10).gap(14)
          .children(sections)
          .when(Boolean(shown) && !groups[shown?.id]?.length, (el) => el.child(div().p(8).text_color(t.dim).child(`Nothing in ${shown.label}.`)))
          .when(!this.tasks.length, (el) => el.child(div().p(8).text_color(t.dim)
            .child(this.loaded || checking() || this.readError ? "No tasks. Type one above and press Enter." : "Reading tasks…"))))
        .child(Scrollbar.vertical("board-list").absolute().inset_0()));
  }
}
