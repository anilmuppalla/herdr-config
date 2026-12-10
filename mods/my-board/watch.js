// The board's watcher: an always-on copy of my-board (an empty floating block in my-layout)
// that keeps the global orchestrator running and types board events into it.
//
// Events: a card was added; a card's agent finished a turn, is blocked, or has sat idle
// unfinished for a few minutes; an agent no card follows, in a local space, is blocked or
// finished a turn (agent-event), or newly started working (agent-started); a card's agent marked
// it ready to merge (ready-to-merge, once per mark). Each fires once per state. They queue in events.json and
// go out together, one message, only while the orchestrator is idle or done; the queue is
// kept across restarts and an event leaves it only once it was typed in.
//
// Health (events.json "orchestrator", read by the panel): off, starting, ready, or
// needs-you (blocked on a prompt of its own, or no status a minute after it started). Only
// "ready" routes new cards; otherwise the panel uses route.py.
// Fresh sessions: every few minutes, while it is idle with nothing queued, session.py says
// whether the session is too old; if so it is ended and launch.sh starts fresh.
import { hc, exec, terminals, spaces, layout, readTextFile, writeTextFile, run, machines, shared, home, appHome, notify } from "herdr";
import { DIR, LABEL, GLOBAL, START_GRACE_MS, loadTasks, take, watchBoard, store, sessionsOf, indexTerms, liveTerms, orchestrator } from "./common.js";

const EVENTS = `${DIR}/events.json`;
const LAUNCH = `${appHome()}/orchestrator/launch.sh`;
const SESSION = `${appHome()}/orchestrator/session.py`;
const STALE_MS = 4 * 60 * 1000;
const STUCK_MS = 60 * 1000;
const FRESH_CHECK_MS = 5 * 60 * 1000;
const SHELLS = new Set(["zsh", "bash", "sh", "fish"]);

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

export class Watcher {
  init(cx) {
    this.tasks = [];
    this.state = { queue: [], last: {}, agents: {}, announced: [], ready: {}, orchestrator: null };
    this.firstSeen = {};
    this.freshChecked = Date.now();
    this.lastSent = 0;
    this.disk = null;
    this.idleSince = {};
    this.pending = new Set(); // store writes in flight, so a render doesn't repeat them
    this.followUps = {}; // task id -> the turn a follow-up started on, until store.py has the new one
    cx.spawn(async (cx) => {
      try {
        this.disk = await readTextFile(EVENTS);
        if (this.disk) this.state = { ...this.state, ...JSON.parse(this.disk) };
      } catch {}
      await this.reload();
      this.ensureGlobal();
      cx.notify();
      await watchBoard(cx, async (kinds) => {
        if (!kinds.has("tasks") && !kinds.has("all")) return; // its own events.json writes, threads
        await this.reload();
        cx.notify();
      });
    });
    cx.timer.every(15000, (cx) => {
      this.ensureGlobal().then(() => this.maybeFresh());
      if (!this.loaded) cx.spawn(async (cx) => { await this.reload(); cx.notify(); });
      cx.notify();
    });
  }

  // A board that can't be read keeps the last good one: an empty board would re-announce
  // every card. Nothing is observed until the first good read.
  async reload() {
    try { take(this, await loadTasks()); this.loaded = true; } catch {}
  }

  // Keeps one orchestrator running (a lost one comes back as a plain shell: ended and
  // relaunched) and points the layout's "global" block at it.
  async ensureGlobal() {
    if (this.ensuring) return;
    this.ensuring = true;
    try {
      const listed = await hc(["ls", "--label", `${GLOBAL}=1`, "--json"]);
      if (listed.code !== 0) return; // a failed listing is not an empty one
      const live = (JSON.parse(listed.stdout || "{}").terminals ?? []).filter((x) => x.state === "live");
      const keep = live.find((x) => !SHELLS.has(x.agent));
      for (const x of live) if (x !== keep) await hc(["kill", x.address]);
      let address = keep?.address;
      if (!address) {
        const r = await hc(["run", "--json", "--bg", "--no-parent", "--label", `${GLOBAL}=1`, "--cwd", home(), "--", LAUNCH]);
        if (r.code !== 0) { notify({ title: "Global orchestrator didn't start", body: r.stderr.trim(), level: "error" }); return; }
        address = JSON.parse(r.stdout).address;
      }
      await this.showIn(address);
    } catch {} finally { this.ensuring = false; }
  }

  // This copy is the only writer of the "board" and "global" blocks. layout.set with the
  // layout's own file (layout() is the drawn tree), keeping what is shown, hidden and sized
  // now. Herdr drops a block from
  // the layout when its terminal ends, so each orchestrator restart removes "global"; both
  // blocks are added back to panel-body whenever they are missing.
  async showIn(address) {
    if (!machines().some((m) => m.name === null && m.layout === "ready")) return;
    const drawn = layout();
    if (find(drawn, "board") && find(drawn, "global")?.content?.terminal === address) return;
    const name = shared("layout");
    const text = name && await readTextFile(`${appHome()}/layouts/${name}.json`);
    const tree = text && JSON.parse(text), body = tree && find(tree, "panel-body");
    if (!body?.children) return;
    const place = (block, after) => {
      const at = body.children.findIndex((c) => c.id === after);
      body.children.splice(at < 0 ? body.children.length : at + 1, 0, block);
      return block;
    };
    if (!find(tree, "board")) place({ id: "board", type: "block", content: { mod: "my-board" } }, "schedules");
    const block = find(tree, "global")
      ?? place({ id: "global", type: "block", background: "background", border: { width: 1, color: "border" }, radius: 10 }, "board");
    block.content = { terminal: address };
    const byId = {};
    const collect = (n) => { if (n?.id) byId[n.id] = n; (n?.children ?? []).forEach(collect); };
    collect(drawn);
    const carry = (n) => {
      const d = byId[n.id];
      if (d) { n.hidden = Boolean(d.hidden); if (d.active) n.active = d.active; if (d.size) n.size = d.size; }
      (n.children ?? []).forEach(carry);
    };
    carry(tree);
    run("layout.set", { layout: tree });
  }

  // Ends a session that session.py says is too old, while it is idle with
  // nothing queued or just sent; ensureGlobal then starts it fresh (launch.sh).
  async maybeFresh() {
    if (Date.now() - this.freshChecked < FRESH_CHECK_MS) return;
    const orch = orchestrator(), sid = orch?.labels?.["cursor.session"];
    if (!sid || !["idle", "done"].includes(orch.status) || this.state.queue.length || this.sending || Date.now() - this.lastSent < 60000) return;
    this.freshChecked = Date.now();
    try {
      const r = await exec("python3", ["-I", SESSION, "check", sid], { timeout: 20000 });
      const why = r.stdout.trim();
      if (r.code !== 0 || !why.startsWith("fresh")) return;
      const now = orchestrator();
      if (now?.address !== orch.address || !["idle", "done"].includes(now.status) || this.state.queue.length || this.sending) return;
      this.state.fresh = { at: Date.now(), from: orch.address, session: sid, why };
      this.save();
      await hc(["kill", orch.address]);
      await this.ensureGlobal();
    } catch {}
  }

  // off: none running (or a shell left after it ended); needs-you: blocked on its own prompt,
  // or no status a minute after it appeared (a trust or startup prompt).
  health(all) {
    const term = all.find((x) => x.state === "live" && x.labels?.[GLOBAL]);
    if (!term || term.program?.shell) return { state: "off", terminal: term?.address ?? null };
    this.firstSeen[term.address] ??= Date.now();
    const state = term.status === "blocked" ? "needs-you"
      : ["working", "idle", "done"].includes(term.status) ? "ready"
      : Date.now() - this.firstSeen[term.address] > STUCK_MS ? "needs-you" : "starting";
    return { state, terminal: term.address };
  }

  queue(text) {
    this.state.queue.push(text);
    this.dirty = true;
  }

  // Called on every render: Herdr re-renders when terminals change, and the timer
  // re-renders for the idle check.
  observe() {
    if (!this.loaded) return;
    const all = terminals(), idx = indexTerms(all), now = Date.now();
    const health = this.health(all);
    if (JSON.stringify(health) !== JSON.stringify(this.state.orchestrator)) { this.state.orchestrator = health; this.dirty = true; }
    const announced = new Set(this.state.announced);
    for (const task of this.tasks) {
      // A follow-up's new turn is retried until store.py has it (or the card moved on).
      const seen = this.followUps[task.id];
      if (seen !== undefined && (task.turn ?? 0) !== seen) delete this.followUps[task.id];
      else if (seen !== undefined) this.write(`follow-up-${task.id}`, "follow-up", task.id, String(seen));
      if (task.done) {
        // Anil typed in its agent's tab: the card leaves Done, and its idle time starts then.
        const latest = sessionsOf(task).at(-1)?.terminal;
        for (const term of liveTerms(task, idx)) {
          delete this.idleSince[term.address];
          if (term.address === latest && term.status === "working") this.followUp(task, term.address);
        }
        continue;
      }
      const sessions = sessionsOf(task);
      // Agent events name the session (its terminal) and the card's turn, so a done from a
      // stale event is refused once the card was moved or followed up (store.py finish).
      // A follow-up store.py doesn't have yet already counts.
      const turn = () => `turn=${this.followUps[task.id] !== undefined ? this.followUps[task.id] + 1 : task.turn ?? 0}`;
      // The card's title, so the orchestrator's terminal says which card each event is about.
      const title = JSON.stringify(task.text.length > 60 ? `${task.text.slice(0, 59)}…` : task.text);
      if (!sessions.length && !task.needs && !task.fallback && !announced.has(task.id)) {
        this.queue(`card-added ${task.id}: ${JSON.stringify(task.text)}`);
        this.state.announced.push(task.id);
      }
      // Its agent marked the change committed and checked (store.py ready-to-merge). Keyed by the
      // mark's time, so a card marked again after a follow-up fires again.
      if (task.ready && sessions.length && this.state.ready[task.id] !== task.ready) {
        this.queue(`ready-to-merge ${task.id} ${sessions.at(-1).terminal} ${turn()} ${title}`);
        this.state.ready[task.id] = task.ready;
      }
      for (const term of liveTerms(task, idx)) {
        const t = term.address, prev = this.state.last[t], status = term.status;
        const session = sessions.find((s) => s.terminal === t);
        const sid = term.labels?.["claude.session"];
        if (session && sid && session.session !== sid) this.write(`sid-${t}-${sid}`, "set-session", task.id, t, { session: sid });
        // An older session (the card moved on) gets no events: the turn names the newest one's work.
        if (session && session !== sessions.at(-1)) continue;
        if (status === "working") {
          delete this.idleSince[t];
          if (prev === "finished" || prev === "stale") this.followUp(task, t);
          else if (prev !== "working") { this.state.last[t] = "working"; this.dirty = true; }
          // Someone answered it: the card is no longer waiting on Anil.
          if (task.needs) this.write(`needs-${task.id}`, "set", task.id, { needs: null });
        } else if (status === "blocked") {
          if (prev !== "blocked") { this.queue(`blocked ${task.id} ${t} ${turn()} ${title}`); this.state.last[t] = "blocked"; }
        } else if (status === "idle" || status === "done") {
          this.idleSince[t] ??= now;
          if (prev === "working" || prev === "blocked") {
            this.queue(`finished ${task.id} ${t} ${turn()} ${title}`);
            this.state.last[t] = "finished";
            // Its answer, read from its session in code (store.py, any agent); none if it can't be read.
            // With the session id the hook labelled, an answer from another session is never taken.
            if (session) this.write(`answer-${t}-${now}`, "answer", task.id, t, ...(sid ? [sid] : []));
          } else if (prev !== "stale" && !task.needs && now - this.idleSince[t] > STALE_MS && now - (session?.started ?? 0) > START_GRACE_MS) {
            this.queue(`idle ${task.id} ${t} ${turn()} ${title} (${Math.round((now - this.idleSince[t]) / 60000)} min)`);
            this.state.last[t] = "stale";
          }
        }
      }
    }
    this.observeOthers(all);
    // Saved before sent (flush waits for it): an event and the state marking it fired reach
    // disk before it is typed in, so a restart neither loses it nor fires it again.
    if (this.dirty) this.save();
    this.flush(all);
  }

  // Agents no card follows (Anil's own, in this computer's spaces): an event when one becomes
  // blocked or finishes a turn. One first seen blocked or finished (already settled when the
  // watcher started) is only recorded. Never the orchestrator, side chats or shells.
  // agent-started, once, for one that wasn't there when the watcher started, START_GRACE_MS
  // after it first works (the board labels the agents it starts just after starting them), so
  // the orchestrator can put it on the board (board-hc card adopt). Until then its other events wait.
  observeOthers(all) {
    const startup = !this.othersSeen;
    this.othersSeen ??= new Set();
    this.othersWorking ??= {};
    const ids = new Set(this.tasks.map((t) => t.id));
    const cards = new Set(this.tasks.flatMap((t) => sessionsOf(t).map((s) => s.terminal)));
    const tabs = new Map(spaces().filter((s) => !s.machine).flatMap((s) => s.tabs.map((tab) => [tab.id, tab.name])));
    const agents = this.state.agents;
    for (const x of all) {
      const t = x.address, labels = x.labels ?? {};
      if (x.state !== "live" || t.includes("/") || !labels["herdr.space"] || labels["herdr.side"] || labels[GLOBAL] || x.program?.shell) continue;
      if (cards.has(t) || ids.has(labels[LABEL])) {
        if (t in agents) { delete agents[t]; this.dirty = true; }
        delete this.othersWorking[t];
        continue;
      }
      const where = `${t} ${labels["herdr.space"]} ${JSON.stringify(tabs.get(labels["herdr.tab"]) ?? "")}`;
      if (startup) this.othersSeen.add(t);
      if (!this.othersSeen.has(t)) {
        if (x.status === "working") this.othersWorking[t] ??= Date.now();
        if (this.othersWorking[t] && Date.now() - this.othersWorking[t] >= START_GRACE_MS) {
          this.othersSeen.add(t);
          delete this.othersWorking[t];
          this.queue(`agent-started ${where}`);
        }
      }
      const now = x.status === "working" ? "working" : x.status === "blocked" ? "blocked"
        : ["idle", "done"].includes(x.status) ? "finished" : null;
      const prev = agents[t];
      if (!now || prev === now) continue;
      agents[t] = now;
      this.dirty = true;
      if (prev && now !== "working" && !this.othersWorking[t]) this.queue(`agent-event ${now} ${where}`);
    }
  }

  // The latest session is working again after it finished: a new turn (store.py follow-up).
  // Recorded as working now, so its finish is reported even if it lands after that.
  followUp(task, t) {
    this.followUps[task.id] ??= task.turn ?? 0;
    this.write(`follow-up-${task.id}`, "follow-up", task.id, String(this.followUps[task.id]));
    if (this.state.last[t] !== "working") { this.state.last[t] = "working"; this.dirty = true; }
  }

  write(key, ...args) {
    if (this.pending.has(key)) return;
    this.pending.add(key);
    store(...args).then((tasks) => take(this, tasks)).catch(() => {}).finally(() => this.pending.delete(key));
  }

  flush(all) {
    const orch = orchestrator(all);
    if (this.sending || !this.state.queue.length || !orch || !["idle", "done"].includes(orch.status)) return;
    const batch = this.state.queue.slice();
    const text = batch.length === 1 ? `[board] ${batch[0]}` : `[board] ${batch.length} events:\n${batch.map((e) => `- ${e}`).join("\n")}`;
    this.sending = true;
    (this.saving ?? Promise.resolve(true)).then((saved) => saved && hc(["send", "--", orch.address, text])).then((r) => {
      if (r?.code !== 0) return;
      this.lastSent = Date.now();
      this.state.queue = this.state.queue.slice(batch.length);
      this.dirty = true;
      this.save();
    }).catch(() => {}).finally(() => { this.sending = false; });
  }

  // One writer (this copy); a stale snapshot means a reloaded copy wrote: take it over.
  save() {
    this.dirty = false;
    const ids = new Set(this.tasks.map((t) => t.id));
    const live = new Set(terminals().filter((x) => x.state === "live").map((x) => x.address));
    this.state.announced = this.state.announced.filter((id) => ids.has(id));
    this.state.ready = Object.fromEntries(Object.entries(this.state.ready ?? {}).filter(([id]) => ids.has(id)));
    this.state.last = Object.fromEntries(Object.entries(this.state.last).filter(([t]) => live.has(t)));
    this.state.agents = Object.fromEntries(Object.entries(this.state.agents ?? {}).filter(([t]) => live.has(t)));
    const text = JSON.stringify(this.state, null, 1) + "\n";
    this.saving = (this.saving ?? Promise.resolve()).then(async () => {
      try { await writeTextFile(EVENTS, text, this.disk); }
      catch { this.disk = await readTextFile(EVENTS); await writeTextFile(EVENTS, text, this.disk); }
      this.disk = text;
      return true;
    }).catch(() => { this.dirty = true; return false; }); // retried on the next render; flush waits
    return this.saving;
  }
}

