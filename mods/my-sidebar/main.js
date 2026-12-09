// The sidebar's one list, in two modes (the switch at its top).
// Spaces: stable colored avatars, worktrees under their checkout, grouped by machine
// when more than one is known, and under each space the agents in it. After a space's
// name, the repo its first terminal is in now, only where unusual: branch, ahead/behind.
// Click to switch, right-click for its menu, drag to reorder. The sort (my-agents' menu,
// `agents.sort`) orders the spaces: as arranged, most urgent agent first, or last updated.
// Pinned spaces and pinned agents leave their place for a Pinned card at the top.
// Activity: agent sessions as tasks (`tasks/herdr-task board-data`), by what they need from Anil.
// Spaces and git come from spaces-pr, agent rows from my-agents.

import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { spaces, machines, panes, agents, terminals, focused, setAgentOrder, run, openOverlay, exec, hc, theme, shared, setShared, watchFolder, window, layout, home, appHome, checking, notify } from "herdr";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// The sidebar's rail goes by its width, not a flag: dragging its edge narrows it too.
const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

// From the rail back to the width it had (my-agents' toggle; the brand block hides its own on a macOS rail).
function widenSidebar() {
  setShared("sidebar.collapsed", false);
  run("layout.resize", { id: "sidebar", px: shared("sidebar.width") ?? 268 });
}

// Where a space is now: its first terminal's live folder, else where it was made.
// `ps`: panes(), read once by the caller (each read copies every pane).
function place(s, ps) {
  const tabs = new Set((s.tabs ?? []).map((c) => c.id));
  return ps.find((p) => tabs.has(p.tab) && p.cwd)?.cwd || s.folder;
}
const rowHeight = ({ tree }) => (tree ? 28 : 30);
// A merged PR means this worktree is finished: start a new one instead.
const merged = (g) => g?.pr?.state === "MERGED";
const RAIL_CELL = 32;
// A space's name and its git tail never shrink below this, so a short one ("api")
// stays readable instead of turning into an ellipsis next to a long branch.
const SIDE_MIN = 48;
// When the row is full the git tail gives way first: the name's shrink rate is next to
// nothing against the tail's 1, so it keeps its width until the tail is at SIDE_MIN
// (flexbox then hands the rest to the name). A long branch can't squeeze the name.
const NAME_SHRINK = 0.001;
const railCell = (el) => h_flex().flex_none().justify_center().child(el);
const where = (s, ps) => JSON.stringify([s.machine ?? null, place(s, ps)]);
const base = (path) => path.replace(/\/+$/, "").split("/").pop();
// A repo's name from its git folder: the folder holding .git, a bare repo's own
// name, or the folder holding a hidden bare repo (<project>/.bare).
const repoName = (common) => {
  if (common.endsWith("/.git")) return base(common.slice(0, -5));
  const own = base(common);
  return own === ".bare" ? base(common.slice(0, -own.length - 1)) : own.replace(/\.git$/, "");
};
// Changes made outside Herdr (an editor's save, a commit in another app): looked
// for this often, in repos the list shows, while the window is in front.
const FALLBACK = 60000;
const PR_TTL = 300000; // how long a branch's PR lookup (gh) is reused
const CURSOR = "/Applications/Cursor.app/Contents/Resources/app/bin/cursor";
const HOME = "my-space-home"; // a pinned space's Home tab

// Places looked at together (two git runs each). All at once, a few hundred spaces
// run out of the app's open files (256 when started from the Dock on macOS) or
// past a machine core's 16 running execs, and those spaces wait for FALLBACK.
const AT_ONCE = 6;

// Both runs, finished: a place isn't done while one of its runs still holds a slot.
async function both(a, b) {
  const done = await Promise.allSettled([a, b]);
  const failed = done.find((d) => d.status === "rejected");
  if (failed) throw failed.reason;
  return done.map((d) => d.value);
}

// What a stored color name looks like on an avatar (the same in every mod
// that draws space avatars): one strong color per hue, light and dark alike.
const MARK = { ansi6: "#22a99a", ansi3: "#e3814f", ansi4: "#5b8def", ansi5: "#8b7cf6", ansi2: "#3fae6a", ansi1: "#d9649a" };
const spaceFill = (t, id) => {
  const c = (shared("space.colors") ?? {})[id] ?? "ansi6";
  return c.startsWith("#") ? c : (MARK[c] ?? t[c]);
};

// Keep the whole leading emoji in the avatar (same rule in spaces and picker).
// Newer pictographs such as 🖥 may be drawn as emoji without VS16. A trailing
// selector, modifier or joiner can signal that we matched only part of a glyph.
const EMOJI = /^(?:[#*0-9]\uFE0F?\u20E3|\p{Regional_Indicator}{2}|(?:\p{Emoji_Presentation}|(?=[\u{1F000}-\u{1FFFF}])\p{Extended_Pictographic}|\p{Extended_Pictographic}(?=\uFE0F)|\p{Emoji_Modifier_Base}(?=\p{Emoji_Modifier}))\uFE0F?[\p{Emoji_Modifier}\u{E0020}-\u{E007F}]*(?:\u200D\p{Extended_Pictographic}\uFE0F?\p{Emoji_Modifier}?)*)(?![\p{Grapheme_Extend}\p{Emoji_Modifier}\u200D])/u;
function spaceAvatar(name) {
  return EMOJI.exec(name)?.[0] ?? ([...name][0]?.toUpperCase() ?? "?");
}

export function tone(t, status) {
  return t[status] ?? t.unknown;
}

// Drops what an agent puts before its title: a status glyph or spinner and the separator
// after it, and Codex's blinking "[ ! ] " mark (my-agents' rule).
const clean = (s) => (s ?? "").replace(/^(?:\[ [!.] \] |[✋⏳]\uFE0F?(?=\s)|(?!(?:\p{Emoji}\uFE0F|[#*]\u20E3))[^\p{L}\p{N}\p{Ps}\p{Pi}\p{Emoji_Presentation}])+/u, "").trim();

// Each tab's first agent, else its first focused terminal, else its first terminal.
function leadPanes(all) {
  const leads = new Map();
  for (const p of all) {
    if (!p.terminal) continue;
    const current = leads.get(p.tab);
    if (!current || (!current.program?.agent && (p.program?.agent || (!current.focused && p.focused)))) leads.set(p.tab, p);
  }
  return leads;
}

// A tab someone named, else the title its program set when that says something.
function tabTitle(tab, l) {
  const prog = l?.program?.name;
  const live = clean(l?.title);
  const path = /^[~/]|^[A-Za-z]:\\/.test((l?.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = live && live !== (l?.terminal ?? l?.address) && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== l?.program?.key;
  return (tab.name === prog || !tab.named) && telling ? live : tab.name;
}

const RANK = { blocked: 4, done: 3, working: 2, idle: 1 };
// A sub-agent without a pane isn't in agents(): its raw word, error counting as blocked,
// and never done (it reports to its parent).
const kidStatus = (k, listed) => {
  if (listed.has(k.address)) return listed.get(k.address);
  const s = k.status;
  return s === "error" ? "blocked" : s === "done" ? "idle" : s;
};
const agentKind = (a) => {
  const k = `${a.program?.key ?? ""} ${a.app ?? ""} ${a.agent ?? ""}`.toLowerCase();
  return k.includes("claude") ? "claude" : k.includes("codex") ? "codex" : null;
};
const SORT_ICON = { priority: "clock", grouped: "layers", recent: "monitor" };
// Activity's own sort (my-agents' menu, `activity.sort`): by status (the default), or the spaces' three.
const ACTIVITY_ICON = { status: "circle-check", ...SORT_ICON };
const activitySort = () => (shared("activity.sort") in ACTIVITY_ICON ? shared("activity.sort") : "status");
const sortId = () => (shared("agents.sort") in SORT_ICON ? shared("agents.sort") : "priority");
// A space is older when nothing in it needs a look and its agents last changed this long ago.
const OLDER_MS = 7 * 86400000;

function age(ms) {
  const m = Math.floor(Math.max(0, Date.now() - ms) / 60000);
  if (m < 1) return "now";
  if (m < 60) return `${m}m`;
  return m < 1440 ? `${Math.floor(m / 60)}h` : `${Math.floor(m / 1440)}d`;
}

function agentIcon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint ? svg(p.icon).size(size).flex_none().text_color(color) : image(p.icon).w(size).h(size).flex_none();
}

const TASKS_MS = 5000;
const SERVERS_MS = 5000;
const STAGE = { working: "work", blocked: "work", done: "done" };

export default class Spaces extends View {
  init(_props, cx) {
    this.git = {}; // where() -> { name, branch, ahead, behind, repo, linked }, null: not a repo
    this.checked = {}; // where() -> when it was last looked at
    this.prs = {}; // repo + branch -> { pr: { number, state } | null, at }
    this.unsure = new Set(); // where()s git couldn't answer for (a machine away)
    this.pending = new Set(); // where()s to look at next
    this.busy = {}; // pane -> an agent working or a program in front of its shell
    this.ready = {}; // machine -> its layout was readable at the last look
    this.at = {}; // space -> its where() at the last look
    this.watching = new Map(); // local repos' pending folder watches
    // Spaces made while this runs wait (at most a moment) for their git, so a
    // worktree appears under its repo instead of jumping there.
    this.shown = new Set(spaces().map((s) => s.id));
    this.born = {};
    this.pressed = null;
    this.over = null;
    this.scroll = ScrollHandle.new(); // the list's position: the active space is brought into view through it
    this.activeAt = -1; // the active space's place among the list's children (headers and rows), -1 when not drawn
    this.machines = [];
    try {
      this.reconnecting = JSON.parse(localStorage.getItem("machines.reconnecting") ?? "{}");
      if (!this.reconnecting || typeof this.reconnecting !== "object" || Array.isArray(this.reconnecting)) this.reconnecting = {};
      for (const state of Object.values(this.reconnecting)) state.busy = false;
    } catch { this.reconnecting = {}; }
    try { this.folded = new Set(JSON.parse(localStorage.getItem("machines.folded") ?? "[]")); } catch { this.folded = new Set(); }
    this.anchoring = {}; // pinned space -> when its Home tab was asked for
    this.leaving = {}; // selected Home tab -> when it was first seen selected, when we last moved off it
    this.mode = localStorage.getItem("mode") === "activity" ? "activity" : "spaces";
    this.showOlder = false;
    this.foldedAgents = new Set(); // agents whose sub-agents are folded away
    this.hovered = null; // the agent row under the pointer: it shows the pin and end buttons
    this.loose = new Set(); // pinned agents of unpinned spaces: drawn in the Pinned card, not under their space
    this.tasks = [];
    this.health = null;
    this.tasksError = null;
    this.open = new Set(); // Activity sections opened: "done"
    this.waking = new Set();
    this.tasksShown = "";
    this.servers = {}; // terminal address -> [{ port, name, pid, ports }]
    this.serversShown = "";
    if (checking()) return;
    this.herdrTask = `${home()}/.config/herdr-app/tasks/herdr-task`;
    this.serversScan = `${appHome()}/mods/my-sidebar/servers.py`;
    this.refreshTasks(cx);
    cx.timer.every(TASKS_MS, (cx) => { if (window()?.visible !== false) this.refreshTasks(cx); });
    this.refreshServers(cx);
    cx.timer.every(SERVERS_MS, (cx) => { if (window()?.visible !== false) this.refreshServers(cx); });
    this.refreshMachines(cx);
    cx.timer.every(15000, cx => this.refreshMachines(cx));
    // Refresh only when the refs could have changed (see `due`).
    cx.timer.every(250, (cx) => this.checkNew(cx));
  }

  checkNew(cx) {
    const now = Date.now();
    const sp = spaces();
    for (const s of sp) if (!this.shown.has(s.id)) this.born[s.id] ??= now;
    const ps = panes();
    this.anchor(now, sp, ps);
    const due = this.due(now, sp, ps);
    if (due.size) this.refreshGit(due, cx);
    if (sp.some((s) => !this.shown.has(s.id)) || this.orderingDue(now)) cx.notify();
  }

  // A pinned space (my-menu's Pin) always has a Home tab, so closing its last
  // terminal tab leaves the space open. Home stays settled (out of the tab bar)
  // while other tabs are open. Pins of spaces gone from a machine whose layout is
  // readable are dropped.
  anchor(now, sp, ps) {
    const pinned = shared("space.pinned") ?? [];
    if (!pinned.length) return;
    const ready = (machine) => machines().find((m) => (m.name ?? null) === (machine ?? null))?.layout === "ready";
    const ids = new Set(sp.map((s) => s.id));
    const kept = pinned.filter((id) => ids.has(id) || !ready(id.includes("/") ? id.split("/")[0] : null));
    if (kept.length !== pinned.length) setShared("space.pinned", kept);
    const byTab = {};
    for (const p of ps) (byTab[p.tab] ??= []).push(p);
    const home = (t) => byTab[t.id]?.every((p) => p.mod === HOME);
    for (const s of sp) {
      if (!kept.includes(s.id)) continue;
      if (s.tabs.some((t) => byTab[t.id]?.some((p) => p.mod === HOME))) {
        delete this.anchoring[s.id];
        const others = s.tabs.some((t) => !home(t));
        for (const t of s.tabs.filter(home)) {
          // Herdr can select Home when the selected tab closes. my-tabs moves to the closed
          // tab's left neighbour first; if Home is still selected after that, go to the
          // nearest other tab, and the settle below hides Home once it isn't selected.
          if (others && t.active && s.active) {
            const l = (this.leaving[t.id] ??= { since: now, asked: 0 });
            if (now - l.since < 500 || now - l.asked < 2000) continue;
            l.asked = now;
            const i = s.tabs.indexOf(t);
            const near = [...s.tabs.slice(0, i).reverse(), ...s.tabs.slice(i + 1)].find((x) => !home(x));
            run("tab.select", { id: near.id });
            continue;
          }
          delete this.leaving[t.id];
          const want = others && !t.active;
          if (want === Boolean(t.settled) || now - (this.anchoring[t.id] ?? 0) < 2000) continue;
          this.anchoring[t.id] = now;
          run(want ? "tab.settle" : "tab.unsettle", { id: t.id });
        }
        continue;
      }
      // Wait for the last one to show up before asking again.
      if (!ready(s.machine) || now - (this.anchoring[s.id] ?? 0) < 5000) continue;
      this.anchoring[s.id] = now;
      run("tab.new", { space: s.id, name: "Home", mod: HOME, props: { space: s.id }, focus: false });
    }
  }

  // Places whose git could have changed: new ones (a new space, a cd), where a
  // command or an agent's turn just ended (a checkout, a commit, edits), those on
  // a machine that is back, and repos in view whose fallback is due.
  due(now, sp, ps) {
    // Moved there: what it knew of that place may be old.
    const at = {};
    for (const s of sp) at[s.id] = where(s, ps);
    const keys = new Set(Object.values(at).filter((k) => JSON.parse(k)[1]));
    for (const k of Object.keys(this.git)) if (!keys.has(k)) {
      delete this.git[k];
      delete this.checked[k];
      this.unsure.delete(k);
    }
    const repos = new Set(Object.values(this.git).filter(Boolean).map((g) => g.repo));
    for (const [repo, pending] of this.watching) if (!repos.has(JSON.stringify([null, repo]))) {
      this.watching.delete(repo);
      pending.cancel();
    }
    const due = new Set([...keys].filter((k) => !(k in this.git)));
    for (const [id, k] of Object.entries(at)) if (this.at[id] && this.at[id] !== k && keys.has(k)) due.add(k);
    this.at = at;
    const spaceOf = {};
    for (const s of sp) for (const t of s.tabs ?? []) spaceOf[t.id] = s;
    const busy = {};
    for (const p of ps) {
      if (!p.terminal || !spaceOf[p.tab]) continue;
      busy[p.pane] = p.status === "working" || !(p.program?.shell || p.program?.agent);
      if (this.busy[p.pane] && !busy[p.pane]) this.sameRepo(at[spaceOf[p.tab].id], keys).forEach((k) => due.add(k));
    }
    this.busy = busy;
    for (const m of machines()) {
      const ready = m.layout === "ready";
      if (ready && this.ready[m.name] === false) for (const k of keys) if (JSON.parse(k)[0] === m.name) due.add(k);
      this.ready[m.name] = ready;
    }
    if (window().active) {
      for (const k of keys) {
        const asks = this.git[k] || this.unsure.has(k);
        if (asks && !this.folded.has(JSON.parse(k)[0]) && now - (this.checked[k] ?? 0) > FALLBACK) due.add(k);
      }
    }
    return due;
  }

  // `key` and the other places in its repo (a commit there moves their ahead/behind).
  sameRepo(key, keys) {
    const repo = this.git[key]?.repo;
    return [key, ...(repo ? [...keys].filter((k) => this.git[k]?.repo === repo) : [])];
  }

  refreshMachines(cx) {
    cx.spawn(async cx => {
      try { const r = await hc(["machine", "ls", "--json"]); if (r.code === 0) this.machines = (JSON.parse(r.stdout).machines ?? []).filter((m) => !m.temporary); } catch {}
      cx.notify();
    });
  }

  rebuilt(machine) {
    return machine?.state === "unreachable" && /^a different core answers there \("[^"]+"\)$/.test(machine.why ?? "");
  }

  reconnect(machine, cx) {
    const name = machine.name;
    if (this.reconnecting[name]?.busy) return;
    const state = this.reconnecting[name] ??= { machine, removed: false };
    state.busy = true;
    state.error = null;
    localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
    cx.notify();
    cx.spawn(async cx => {
      try {
        const ask = async args => {
          const r = await hc([...args, "--json"]);
          if (r.code !== 0) {
            let error;
            try { error = JSON.parse(r.stdout || r.stderr).error?.message; } catch {}
            throw new Error(error || r.stderr || r.stdout || "Couldn't connect.");
          }
        };
        if (!state.removed) {
          await ask(["machine", "rm", name]);
          state.removed = true;
          localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
        }
        const args = ["machine", "add"];
        if (machine.via) args.push("--via", machine.target);
        else args.push(machine.target);
        args.push("--name", name);
        if (machine.session) args.push("--session", machine.session);
        if (machine.temporary) args.push("--temp");
        await ask(args);
        this.folded.delete(name);
        localStorage.setItem("machines.folded", JSON.stringify([...this.folded]));
        delete this.reconnecting[name];
      } catch (e) {
        state.error = String(e.message ?? e);
        state.busy = false;
      }
      localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
      this.refreshMachines(cx);
      cx.notify();
    });
  }

  // One look at a time, each place once however often it was asked for meanwhile.
  refreshGit(keys, cx) {
    for (const k of keys) this.pending.add(k);
    if (this.refreshing) return;
    this.refreshing = true;
    cx.spawn(async (cx) => {
      while (this.pending.size) {
        const keys = [...this.pending];
        this.pending.clear();
        let next = 0;
        await Promise.all(Array.from({ length: Math.min(AT_ONCE, keys.length) }, async () => {
          while (next < keys.length) await this.check(keys[next++], cx);
        }));
      }
      this.refreshing = false;
      cx.notify();
    });
  }

  // One place's git: branch, ahead/behind, its repo.
  async check(key, cx) {
    const [on, cwd] = JSON.parse(key);
    this.checked[key] = Date.now();
    this.unsure.delete(key);
    try {
      // Ref-only reads avoid scanning the worktree or waking its index watch.
      // Two reads: a folder name may itself contain a newline.
      const [r, common] = await both(
        exec("git", ["rev-parse", "--path-format=absolute", "--show-toplevel"], { cwd, on }),
        exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, on }),
      );
      if (r.code !== 0 || common.code !== 0) {
        // Only git's own "no" is remembered as no repo; anything else is asked again.
        if (!/not a git repository/i.test(r.code !== 0 ? r.stderr : common.stderr)) {
          this.unsure.add(key);
          this.git[key] ??= null;
        } else this.git[key] = null;
        return;
      }
      // The repo's own .git folder names it; a worktree's top differs from it.
      const top = r.stdout.replace(/\n$/, ""), repo = common.stdout.replace(/\n$/, "");
      const [branch, counts] = await both(
        exec("git", ["symbolic-ref", "-q", "HEAD"], { cwd, on }),
        exec("git", ["rev-list", "--left-right", "--count", "HEAD...@{upstream}"], { cwd, on }),
      );
      const name = repoName(repo);
      const [ahead, behind] = counts.code === 0 ? counts.stdout.trim().split(/\s+/).map(Number) : [0, 0];
      const info = { name, top, branch: branch.code === 0 ? branch.stdout.trim().replace(/^refs\/heads\//, "") : "(detached)", ahead, behind, repo: JSON.stringify([on, repo]), linked: repo !== `${top}/.git` };
      info.pr = await this.pr(info, cwd, on);
      this.git[key] = info;
      if (!on) this.watch(repo, cx);
    } catch {
      // Couldn't ask (the machine is away): keep what it showed, look again later.
      this.git[key] ??= null;
      this.unsure.add(key);
    }
  }

  // The branch's pull request from gh, cached for PR_TTL. None for main/master/detached.
  async pr(info, cwd, on) {
    if (["(detached)", "main", "master"].includes(info.branch)) return null;
    const k = `${info.repo}\n${info.branch}`;
    const hit = this.prs[k];
    if (hit && Date.now() - hit.at < PR_TTL) return hit.pr;
    let pr = null;
    try {
      const r = await exec("gh", ["pr", "view", info.branch, "--json", "number,state,url,headRefOid"], { cwd, on, timeout: 15000 });
      // gh matches by branch name alone, so another person's old PR on a same-named
      // branch would match: keep it only if its head commit is in this branch.
      if (r.code === 0) {
        const found = JSON.parse(r.stdout);
        const ours = await exec("git", ["merge-base", "--is-ancestor", found.headRefOid, "HEAD"], { cwd, on });
        if (ours.code === 0) pr = found;
      }
    } catch {} // gh missing or unreachable: show no PR
    this.prs[k] = { pr, at: Date.now() };
    return pr;
  }

  watch(repo, cx) {
    if (this.watching.has(repo)) return;
    const pending = watchFolder(repo);
    this.watching.set(repo, pending);
    cx.spawn(async (cx) => {
      let current = pending;
      try {
        for (;;) {
          await current;
          if (this.watching.get(repo) !== current) return;
          const mine = JSON.stringify([null, repo]);
          const keys = Object.keys(this.git).filter((k) => this.git[k]?.repo === mine);
          if (!keys.length) break;
          this.refreshGit(keys, cx);
          current = watchFolder(repo);
          this.watching.set(repo, current);
        }
      } catch {}
      if (this.watching.get(repo) === current) this.watching.delete(repo);
    });
  }

  menu(w) {
    // A popup is as tall as its items; height is only the most.
    openOverlay({ mod: "my-menu", kind: "popup", width: 200, height: 260, props: { tab: "space", target: { id: w.id } } });
  }

  orderingDue(now) {
    return this.ordering && now - this.ordering.at >= 1000
      && this.ordering.machines.every(name => machines().some(m => m.name === name && m.layout === "ready"));
  }

  // Spaces in order, each worktree space under the space of its repo's checkout.
  ordered() {
    const sp = spaces(), ps = panes();
    const ready = (w) => this.shown.has(w.id) || where(w, ps) in this.git || Date.now() - (this.born[w.id] ??= Date.now()) > 1500;
    for (const w of sp) if (!this.shown.has(w.id) && ready(w)) this.shown.add(w.id);
    // known: git has answered for this place (a repo or not), so its avatar icon is settled.
    // Pinned spaces first within their machine (space.move can't leave it).
    const pinned = new Set(shared("space.pinned") ?? []);
    const block = (w) => sp.findIndex((s) => (s.machine ?? null) === (w.machine ?? null));
    const out = sp.map((w, i) => {
      const k = where(w, ps), g = this.git[k] ?? null;
      return { w, i, g, known: Boolean(g) || (k in this.git && !this.unsure.has(k)), tree: null };
    }).sort((a, b) => block(a.w) - block(b.w) || pinned.has(b.w.id) - pinned.has(a.w.id) || a.i - b.i)
      .map((r, i) => ({ ...r, i }));
    // Simulate the batch so later indexes include earlier moves. An attempted
    // write can lose a sync conflict: allow the echo to settle before retrying.
    const order = sp.map(w => w.id);
    const target = out.map(r => r.w.id);
    const key = JSON.stringify([order, target, machines()]);
    if (order.every((id, i) => id === target[i])) {
      this.ordering = null;
    } else if (this.ordering?.key !== key || this.orderingDue(Date.now())) {
      const moved = new Set();
      this.ordering = { key, at: Date.now(), machines: [] };
      for (let i = 0; i < out.length; i++) {
        const from = order.indexOf(out[i].w.id);
        if (from === i) continue;
        run("space.move", { id: out[i].w.id, index: i + 1 });
        moved.add(out[i].w.machine ?? null);
        order.splice(i, 0, order.splice(from, 1)[0]);
      }
      this.ordering.machines = [...moved];
    }
    // Nesting is display only: the model's order stays as sorted above.
    const list = out.filter(r => this.shown.has(r.w.id));
    const mains = new Set(list.filter((r) => r.g && !r.g.linked).map((r) => r.g.repo));
    const nested = (r) => r.g?.linked && mains.has(r.g.repo);
    const rows = [];
    const placed = new Set(); // repos whose worktrees are listed (under the first of its spaces)
    for (const r of list) {
      if (nested(r)) continue;
      rows.push(r);
      if (!r.g || r.g.linked || placed.has(r.g.repo)) continue;
      placed.add(r.g.repo);
      const kids = list.filter((k) => nested(k) && k.g.repo === r.g.repo);
      kids.forEach((k, n) => rows.push({ ...k, tree: n === kids.length - 1 ? "└─" : "├─" }));
    }
    return rows;
  }

  // The agents, read once per render: each space's, most recently changed first (pinned
  // ones before the rest), with the name each row shows. A kept sub-agent shown in a
  // parent's tree gets no row of its own.
  readAgents() {
    const all = terminals();
    const every = agents();
    const listed = new Map(every.map((a) => [a.address, a.status]));
    const kids = new Map();
    for (const k of all) if (k.parent && k.state === "live") (kids.get(k.parent) ?? kids.set(k.parent, []).get(k.parent)).push(k);
    const trees = new Map(every.map((a) => [a.address, this.tree(kids, a.address)]));
    const nested = new Set([...trees.values()].flatMap((subs) => subs.map((s) => s.t.address)));
    // Terminal panes that aren't agents (a plain shell, an editor) get rows too, shaped like agents.
    const spaceOf = new Map(spaces().flatMap((s) => s.tabs.map((tab) => [tab.id, s.id])));
    const pinLabel = new Map(all.map((x) => [x.address, x.labels?.["herdr.pinned"]]));
    const plain = panes().filter((p) => p.terminal && !listed.has(p.terminal) && !nested.has(p.terminal)).map((p) => {
      const pin = pinLabel.get(p.terminal);
      return { address: p.terminal, pane: p.pane, space: spaceOf.get(p.tab), tab: p.tab, status: null, since: null, app: p.app,
        program: p.program, title: p.title, pane_name: p.name, seq: 0, pinned: Boolean(pin) && pin !== "false" && pin !== "0", focused: p.focused, plain: true };
    });
    for (const a of plain) trees.set(a.address, this.tree(kids, a.address));
    const list = [...every.filter((a) => a.pinned || !nested.has(a.address)), ...plain];
    const kidRank = (k) => { const s = kidStatus(k, listed); return RANK[s === "done" ? "idle" : s] ?? 0; };
    const urgency = new Map(list.map((a) => [a.address, Math.max(RANK[a.status] ?? 0, ...trees.get(a.address).map((s) => kidRank(s.t)))]));
    // An agent counts only agents (as before); a plain terminal counts every row in its tab.
    const tabCounts = new Map(), rowCounts = new Map();
    for (const a of list) {
      rowCounts.set(a.tab, (rowCounts.get(a.tab) ?? 0) + 1);
      if (!a.plain) tabCounts.set(a.tab, (tabCounts.get(a.tab) ?? 0) + 1);
    }
    const leads = leadPanes(panes());
    const tabs = new Map(spaces().flatMap((s) => s.tabs).map((tab) => [tab.id, tab]));
    // A title the agent's hook keeps fresh beats the one it set at start, but not a tab someone named.
    const fresh = new Map(all.map((x) => [x.address, x.labels?.["claude.title"]]));
    const names = new Map(list.map((a) => {
      const tab = tabs.get(a.tab);
      const many = (a.plain ? rowCounts : tabCounts).get(a.tab) > 1;
      const label = fresh.get(a.address) && !(tab?.named && !many) ? fresh.get(a.address)
        : tab ? tabTitle(many ? { ...tab, named: false } : tab, many ? a : leads.get(a.tab)) : (a.title || a.program?.name || "");
      // An automatic tab number says nothing: the program's name instead.
      return [a.address, /^\d+$/.test(label) ? a.program?.name || label : label];
    }));
    const bySpace = new Map();
    for (const a of [...list].sort((x, y) => y.pinned - x.pinned || (y.since ?? 0) - (x.since ?? 0) || y.seq - x.seq)) {
      if (!bySpace.has(a.space)) bySpace.set(a.space, []);
      bySpace.get(a.space).push(a);
    }
    // Every agent of a space, kept helpers included: what "older" asks about.
    const everyBySpace = new Map();
    for (const a of every) (everyBySpace.get(a.space) ?? everyBySpace.set(a.space, []).get(a.space)).push(a);
    this.ag = { listed, trees, urgency, names, bySpace, everyBySpace, shown: focused()?.agent };
  }

  // A space's agents as drawn under it: its pinned ones are in the Pinned card when it isn't.
  spaceAgents(id) {
    return (this.ag.bySpace.get(id) ?? []).filter((a) => !this.loose.has(a.address));
  }

  // Agent navigation (agent.next) follows the rows: the Pinned card's first, then those in
  // view, then the ones under a folded machine or behind "Show older spaces".
  publishOrder(rows, hidden = [], pinned = [], loose = []) {
    const of = (list) => list.flatMap((r) => this.spaceAgents(r.w.id).filter((a) => !a.plain).map((a) => a.address));
    const open = (r) => !this.folded.has(r.w.machine ?? null);
    setAgentOrder([...of(pinned), ...loose.filter((a) => !a.plain).map((a) => a.address),
      ...of(rows.filter(open)), ...of(rows.filter((r) => !open(r))), ...of(hidden)]);
  }

  // Live sub-agents of `addr`, depth first, each with the tree lines in front of it.
  // `kids`: live terminals by parent.
  tree(kids, addr, lead = []) {
    const mine = kids.get(addr) ?? [];
    return mine.flatMap((k, i) => {
      const last = i === mine.length - 1;
      return [{ t: k, lines: [...lead, last ? "└" : "├"] }, ...this.tree(kids, k.address, [...lead, last ? "" : "│"])];
    });
  }

  // The spaces as the sort wants them. A checkout and its worktrees move together.
  // "grouped" keeps the arranged order; "priority" puts the most urgent agent's space
  // first; "recent" the latest agent change. Pinned spaces (with their checkout or
  // worktrees) go apart, for the Pinned card. Older spaces (nothing to look at, no
  // change in OLDER_MS) wait behind "Show older spaces": `hidden`.
  arranged(rows) {
    const sort = sortId();
    const pinned = new Set(shared("space.pinned") ?? []);
    const now = Date.now();
    const blocks = [];
    for (const r of rows) (r.tree ? blocks.at(-1).rows : blocks[blocks.push({ rows: [] }) - 1].rows).push(r);
    for (const [n, b] of blocks.entries()) {
      const mine = b.rows.flatMap((r) => this.ag.bySpace.get(r.w.id) ?? []);
      b.n = n;
      b.machine = b.rows[0].w.machine ?? null;
      b.pinned = b.rows.some((r) => pinned.has(r.w.id));
      b.rank = Math.max(0, ...mine.map((a) => this.ag.urgency.get(a.address)));
      b.since = Math.max(0, ...mine.map((a) => a.since ?? 0));
      const every = b.rows.flatMap((r) => this.ag.everyBySpace.get(r.w.id) ?? []);
      b.older = every.length > 0 && b.rank <= RANK.idle && !b.pinned && !b.rows.some((r) => r.w.active)
        && every.every((a) => a.status === "idle" && !a.pinned && a.since && now - a.since > OLDER_MS);
    }
    this.older = blocks.filter((b) => b.older).reduce((n, b) => n + b.rows.length, 0);
    const kept = this.showOlder ? blocks : blocks.filter((b) => !b.older);
    const order = sort === "priority" ? (a, b) => b.rank - a.rank || b.since - a.since
      : sort === "recent" ? (a, b) => b.since - a.since : () => 0;
    // Within a machine only: its rows stay together under its header.
    const machineAt = new Map();
    for (const b of blocks) if (!machineAt.has(b.machine)) machineAt.set(b.machine, machineAt.size);
    kept.sort((a, b) => machineAt.get(a.machine) - machineAt.get(b.machine) || order(a, b) || a.n - b.n);
    return {
      pinned: kept.filter((b) => b.pinned).flatMap((b) => b.rows),
      rows: kept.filter((b) => !b.pinned).flatMap((b) => b.rows),
      hidden: this.showOlder ? [] : blocks.filter((b) => b.older).flatMap((b) => b.rows),
    };
  }

  // Working: a spinner; blocked: "Needs you"; done: a dot; idle: a ring (my-agents' marks).
  status(t, status, compact = false) {
    if (status === "working") return svg("mods/workspace-chrome/spinner.svg").size(12).mx(1).flex_none().text_color(t.working).spin(900);
    if (status === "blocked" && compact) return div().size(14).flex_none().rounded(4).bg(t.blocked + "26").text_size(10.5).font_bold().text_color(t.blocked).flex().items_center().justify_center().child("!");
    if (status === "blocked") return div().flex_none().px(6).h(18).rounded(5).bg(t.blocked + "26").text_size(10.5).font_semibold().text_color(t.blocked).flex().items_center().child("Needs you");
    if (status === "idle") return div().size(7).mx(3).flex_none().rounded(4).border(1.5).border_color(t.idle ?? t.dim);
    return div().size(7).mx(3).flex_none().rounded(4).bg(status === "done" ? (t.done ?? t.dim) : t.dim + "00");
  }

  // An agent row's icon: it hops while the agent works (a spinner if it has no icon).
  agentPic(t, program, size, status) {
    const pic = agentIcon(program, size, t.foreground);
    if (status !== "working") return pic;
    if (!pic) return this.status(t, status);
    return div().relative().flex_none().loop("top", { from: 1, to: -2, period: 520 }).child(pic);
  }

  agentMenu(a) {
    return (_e, cx) => {
      cx.stop_propagation();
      const kind = a.address.includes("/") ? null : agentKind(a);
      openOverlay({ mod: "my-agents", kind: "popup", at: "pointer", width: 280, height: 140, props: { agentMenu: { address: a.address, kind } } });
    };
  }

  // Background TCP servers running under an agent (plus its folded sub-agents, if folded).
  serversFor(address, kids = [], folded = false) {
    const mine = this.servers[address] ?? [];
    if (!folded || !kids.length) return mine;
    const byPort = new Map();
    for (const s of [...mine, ...kids.flatMap((k) => this.servers[k.t.address] ?? [])]) {
      if (!byPort.has(s.port)) byPort.set(s.port, s);
    }
    return [...byPort.values()].sort((a, b) => a.port - b.port);
  }

  serverBadge(t, key, list) {
    if (!list?.length) return null;
    const primary = list[0];
    const extra = list.length - 1;
    const label = extra > 0 ? `:${primary.port} +${extra}` : `:${primary.port}`;
    const tip = list.length === 1
      ? `Running server: localhost:${primary.port} (${primary.name}) — click to open`
      : `Running servers: ${list.map((s) => `localhost:${s.port} (${s.name})`).join(", ")} — click to open :${primary.port}`;
    return h_flex()
      .id(`srv-${key}`)
      .flex_none()
      .h(18)
      .px(5)
      .gap(4)
      .rounded(5)
      .bg(t.ansi2 + "1f")
      .items_center()
      .text_size(10.5)
      .font_medium()
      .text_color(t.ansi2)
      .cursor_pointer()
      .hover((s) => s.bg(t.ansi2 + "33"))
      .tooltip(tip)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        exec("open", [`http://localhost:${primary.port}`]).catch(() => {});
      })
      .child(div().size(5).rounded(3).flex_none().bg(t.ansi2))
      .child(label);
  }

  // A pinned agent's space, in the Pinned card: its color and name.
  spaceTag(t, id) {
    const s = spaces().find((x) => x.id === id);
    return h_flex().flex_none().max_w(96).gap(4).items_center().text_size(11).text_color(t.dim)
      .child(div().size(6).rounded(3).flex_none().bg(spaceFill(t, id)))
      .child(div().min_w(0).truncate().child(s?.name ?? ""));
  }

  // Agents' rows (a space's, under its row), each with its live sub-agents; `tag`: say
  // which space each is in.
  agentRows(list, t, tag = false) {
    const { listed, trees, names, shown } = this.ag;
    return list.flatMap((a) => {
      const pic = this.agentPic(t, a.program, 14, a.status);
      const kids = trees.get(a.address);
      const open = !this.foldedAgents.has(a.address);
      const sv = this.serversFor(a.address, kids, !open);
      const toggle = (_e, cx) => {
        cx.stop_propagation();
        open ? this.foldedAgents.add(a.address) : this.foldedAgents.delete(a.address);
        cx.notify();
      };
      // The fold chevron; folded, the count too, colored by the most urgent sub-agent.
      const top = kids.map((s) => kidStatus(s.t, listed)).reduce((m, x) => ((RANK[x] ?? 0) > (RANK[m] ?? 0) ? x : m), null);
      const fold = h_flex().id(`fold-${a.address}`).flex_none().h(18).px(3).gap(3).items_center().rounded(4).text_size(11)
        .text_color(open ? t.dim : (t[top] ?? t.dim)).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click(toggle)
        .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(11).flex_none())
        .when(!open, (el) => el.child(String(kids.length)));
      const pin = div().id(`pin-${a.address}`).flex_none().p(2).rounded(4).text_color(t.dim).cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip(a.pinned ? "Unpin" : "Pin to the top of its space")
        .on_click((_e, cx) => {
          cx.stop_propagation();
          run("terminal.pin", { terminal: a.address, pinned: !a.pinned });
          // The row moves away from under the pointer, and no hover-out comes.
          this.hovered = null;
          cx.notify();
        })
        .child(svg(`mods/workspace-chrome/${a.pinned ? "pin-off" : "pin"}.svg`).size(13));
      // Ends the session: its terminal and the sub-agents it started; Herdr closes the pane.
      const kill = div().id(`kill-${a.address}`).flex_none().p(2).rounded(4).text_color(t.dim).cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.blocked))
        .tooltip("End this session")
        .on_click((_e, cx) => {
          cx.stop_propagation();
          run("terminal.kill", { terminal: a.address });
          this.hovered = null;
          cx.notify();
        })
        .child(svg("mods/workspace-chrome/x.svg").size(13));
      // An agent on another machine (`vps/t7`) says which.
      const machine = a.address.includes("/") ? a.address.split("/")[0] : null;
      // A blue dot in the left gutter while the agent needs you: blocked, or done while you weren't looking.
      const needsYou = a.status === "blocked" || a.status === "done";
      const mark = div().w(8).flex_none().flex().items_center().justify_center()
        .when(needsYou, (el) => el.child(div().size(7).rounded(4).bg(t.ansi4)));
      const row = h_flex().id(`ag-${a.address}`).pl(14).pr(8).h(26).flex_none().rounded(8).gap(8).items_center().text_size(12.5)
        .when(a.focused, (el) => el.bg(t.selected))
        .cursor_pointer().hover((s) => s.bg(t.hover))
        .on_hover((on, cx) => {
          if (on) this.hovered = a.address;
          else if (this.hovered === a.address) this.hovered = null;
          cx.notify();
        })
        .on_click(() => run("pane.focus", { pane: a.pane }))
        .on_mouse_down("right", this.agentMenu(a))
        .child(mark)
        .when(Boolean(pic), (el) => el.child(pic))
        .child(div().flex_1().min_w(0).truncate().text_color((a.status === "idle" || a.plain) && !a.focused ? t.muted : t.foreground).child(names.get(a.address)))
        .when(tag, (el) => el.child(this.spaceTag(t, a.space)))
        .when(Boolean(machine), (el) => el.child(div().flex_none().text_size(10).text_color(t.dim).child(machine)))
        .when(sv.length > 0, (el) => el.child(this.serverBadge(t, a.address, sv)))
        .when(kids.length > 0, (el) => el.child(fold))
        .when(this.hovered === a.address, (el) => el.child(pin).child(kill))
        .when(this.hovered !== a.address && Boolean(a.pinned), (el) => el.child(svg("mods/workspace-chrome/pin.svg").size(11).flex_none().text_color(t.dim)))
        .when(this.hovered !== a.address && Boolean(a.since), (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(age(a.since))))
        .when(a.status === "blocked", (el) => el.child(this.status(t, a.status)));
      const subs = (open ? kids : []).map((s) => {
        const k = s.t;
        const kstatus = kidStatus(k, listed);
        const kpic = this.agentPic(t, k.program, 13, kstatus);
        const ksv = this.servers[k.address] ?? [];
        return h_flex().id(`sub-${k.address}`).pl(50).pr(8).h(24).flex_none().rounded(8).items_center().text_size(12)
          .when(k.address === shown, (el) => el.bg(t.raised))
          .hover((el) => el.bg(t.hover))
          .on_click(() => (listed.has(k.address) ? run("pane.focus", { terminal: k.address }) : run("terminal.peek", { terminal: k.address })))
          .on_mouse_down("right", this.agentMenu(k))
          .children(s.lines.map((l) => div().self_start().mt(-4).w(9).h(16).mr(4).flex_none()
            .when(Boolean(l), (el) => el.border_l(1.5).border_color(t.input))
            .when(l === "└" || l === "├", (el) => el.border_b(1.5).rounded_bl(6))))
          .when(Boolean(kpic), (el) => el.child(div().mr(8).child(kpic)))
          .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(k.name || k.template || k.program?.name || k.address))
          .when(ksv.length > 0, (el) => el.child(div().ml(6).child(this.serverBadge(t, k.address, ksv))))
          .when(kstatus === "blocked", (el) => el.child(this.status(t, kstatus, true)));
      });
      return [row, ...subs];
    });
  }

  refreshServers(cx) {
    if (this.loadingServers) return;
    this.loadingServers = true;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("python3", ["-I", this.serversScan], { timeout: 10000 });
        if (r.code === 0 && r.stdout.trim()) {
          const data = JSON.parse(r.stdout);
          if (data && typeof data === "object" && !Array.isArray(data)) this.servers = data;
        }
      } catch {}
      finally {
        this.loadingServers = false;
        const shown = JSON.stringify(this.servers);
        if (shown !== this.serversShown) { this.serversShown = shown; cx.notify(); }
      }
    });
  }

  refreshTasks(cx) {
    if (this.loadingTasks) return;
    this.loadingTasks = true;
    cx.spawn(async (cx) => {
      try {
        const r = await exec(this.herdrTask, ["board-data"], { timeout: 20000 });
        if (r.code !== 0) throw new Error(r.stderr.trim() || `herdr-task exited ${r.code}`);
        const data = JSON.parse(r.stdout);
        this.tasks = data.tasks ?? [];
        this.health = data.health ?? null;
        this.tasksError = null;
      } catch (e) {
        this.tasksError = String(e?.message ?? e);
      } finally {
        this.loadingTasks = false;
        // Redraw only when what is shown changed; the minute keeps the ages current.
        const shown = JSON.stringify([this.tasks, this.daemonText(), Math.floor(Date.now() / 60000)]);
        if (shown !== this.tasksShown) { this.tasksShown = shown; cx.notify(); }
      }
    });
  }

  // Go to the task's terminal, or reopen its conversation in a new tab once the terminal is gone.
  openTask(task, cx) {
    if (task.terminal && terminals().some((x) => x.address === task.terminal && x.state === "live")) {
      run("pane.focus", { terminal: task.terminal });
      return;
    }
    if (!task.resumable || this.waking.has(task.id)) return;
    this.waking.add(task.id);
    cx.spawn(async (cx) => {
      try {
        const r = await exec(this.herdrTask, ["wake", task.id, "--focus"], { timeout: 60000 });
        if (r.code !== 0) throw new Error(r.stderr.trim() || `herdr-task exited ${r.code}`);
      } catch (e) {
        notify({ title: "Could not wake task", body: String(e?.message ?? e), level: "error" });
      } finally {
        this.waking.delete(task.id);
        this.refreshTasks(cx);
      }
    });
  }

  taskGroups() {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const newest = (a, b) => (b.updated_at ?? 0) - (a.updated_at ?? 0);
    const rest = this.tasks.filter((x) => !x.needs_you);
    return {
      needs: this.tasks.filter((x) => x.needs_you).sort(newest),
      running: rest.filter((x) => x.status === "working").sort(newest),
      done: rest.filter((x) => x.status === "done" && (x.done_at ?? 0) >= today.getTime()).sort(newest),
    };
  }

  daemonText() {
    if (this.tasksError) return `Could not read tasks: ${this.tasksError}`;
    if (!this.health) return "Loading";
    return this.health.summary;
  }

  // Two lines: the title and its age, then what it needs or is doing and its stage.
  taskRow(task, t, titles, live) {
    const opens = live.has(task.terminal) || task.resumable;
    const color = task.needs_you ? t.blocked : task.status === "done" ? t.done
      : task.status === "working" ? t.working : t.idle;
    const doing = task.needs_you || (task.status === "working" && titles.get(task.terminal)) || task.note || task.agent || "";
    const when = task.status === "done" ? task.done_at : task.updated_at;
    const sv = task.terminal ? (this.servers[task.terminal] ?? []) : [];
    return v_flex().id(`task-${task.id}`).flex_none().gap(2).px(8).py(6).rounded(8)
      .when(opens, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.openTask(task, cx)))
      .child(h_flex().gap(8).items_center()
        .child(div().size(8).rounded(4).flex_none().bg(color ?? t.dim))
        .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).when(Boolean(task.needs_you), (el) => el.font_semibold()).child(task.title))
        .when(sv.length > 0, (el) => el.child(this.serverBadge(t, `task-${task.id}`, sv)))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(when ? age(when) : "")))
      .child(h_flex().gap(8).items_center().pl(16).text_size(11.5)
        .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(doing))
        .child(div().flex_none().text_color(t.dim).child(STAGE[task.status] ?? task.status)));
  }

  activity(t) {
    const g = this.taskGroups();
    const titles = new Map(panes().filter((p) => p.terminal).map((p) => [p.terminal, p.title]));
    const live = new Set(terminals().filter((x) => x.state === "live").map((x) => x.address));
    const head = (label, n, color) => h_flex().flex_none().px(8).pt(10).pb(2).gap(6).items_center().text_size(11).font_medium()
      .child(div().text_color(color ?? t.dim).child(label)).child(div().text_color(t.dim).child(String(n)));
    const shown = (label, tasks, color) => (tasks.length ? [head(label, tasks.length, color), ...tasks.map((x) => this.taskRow(x, t, titles, live))] : []);
    // Done today: a count, opened by a click.
    const folded = (key, label, tasks) => {
      if (!tasks.length) return [];
      const on = this.open.has(key);
      return [h_flex().id(`act-${key}`).flex_none().h(30).px(8).gap(6).items_center().rounded(8).text_size(12).text_color(t.muted)
        .cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => { on ? this.open.delete(key) : this.open.add(key); cx.notify(); })
        .child(div().flex_1().child(label)).child(div().text_color(t.dim).child(String(tasks.length)))
        .child(svg(`mods/workspace-chrome/chevron-${on ? "down" : "right"}.svg`).size(11).flex_none().text_color(t.dim)),
      ...(on ? tasks.map((x) => this.taskRow(x, t, titles, live)) : [])];
    };
    // Status: a section each. Otherwise the open tasks are one list, as the spaces sort them:
    // priority (needs you first), grouped under their space in the sidebar's order, or newest first.
    const sort = activitySort();
    const open = [...g.needs, ...g.running];
    const newest = (a, b) => (b.updated_at ?? 0) - (a.updated_at ?? 0);
    const urgent = (a, b) => Boolean(b.needs_you) - Boolean(a.needs_you) || newest(a, b);
    let list;
    if (sort === "status") list = [...shown("Needs you", g.needs, t.blocked), ...shown("Running", g.running)];
    else if (sort === "grouped") {
      const at = new Map(this.ordered().map((r, i) => [r.w.id, i]));
      const names = new Map(spaces().map((w) => [w.id, w.name]));
      const bySpace = new Map();
      for (const x of open) {
        const id = at.has(x.space) ? x.space : null;
        bySpace.set(id, [...(bySpace.get(id) ?? []), x]);
      }
      list = [...bySpace.keys()].sort((a, b) => (at.get(a) ?? Infinity) - (at.get(b) ?? Infinity))
        .flatMap((id) => shown(id ? names.get(id) : "Other", bySpace.get(id).sort(urgent)));
    } else list = open.sort(sort === "recent" ? newest : urgent).map((x) => this.taskRow(x, t, titles, live));
    const rows = [...list, ...folded("done", "Done today", g.done)];
    const bad = this.tasksError || this.health?.ok === false;
    return v_flex().flex_1().min_h(0)
      .child(h_flex().flex_none().h(31).pl(16).pr(10).items_center().justify_between().text_size(11.5).text_color(t.dim)
        .child("Activity")
        .child(div().id("activity-sort").size(26).flex_none().flex().items_center().justify_center().rounded(6).hover((s) => s.bg(t.hover).text_color(t.foreground))
          .tooltip("Sort tasks").on_click(() => openOverlay({ mod: "my-agents", kind: "popup", width: 200, height: 172, props: { sortMenu: "activity" } }))
          .child(svg(`mods/workspace-chrome/${ACTIVITY_ICON[sort]}.svg`).size(14))))
      .child(v_flex().id("activity-list").flex_1().min_h(0).px(8).overflow_y_scrollbar()
        .when(!rows.length && !this.tasksError, (el) => el.child(div().px(8).pt(10).text_size(12).text_color(t.dim).child("No agent tasks yet")))
        .children(rows))
      .child(h_flex().flex_none().h(30).px(16).gap(6).items_center()
        .child(div().size(6).rounded(3).flex_none().bg(bad ? t.blocked : this.health ? (t.done ?? t.dim) : t.dim))
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(this.daemonText())));
  }

  // The switch at the top: Spaces, or Activity with how many tasks need Anil.
  modeSwitch(t) {
    const needs = this.tasks.filter((x) => x.needs_you).length;
    const tab = (id, label) => h_flex().id(`mode-${id}`).flex_1().h(24).rounded(6).gap(6).items_center().justify_center().text_size(12)
      .text_color(this.mode === id ? t.foreground : t.dim)
      .when(this.mode === id, (el) => el.bg(t.selected).font_medium())
      .when(this.mode !== id, (el) => el.cursor_pointer().hover((s) => s.text_color(t.foreground)))
      .on_click((_e, cx) => { this.mode = id; localStorage.setItem("mode", id); cx.notify(); })
      .child(label)
      .when(id === "activity" && needs > 0, (el) => el.child(div().px(5).h(15).rounded(8).bg(t.blocked).text_size(10).font_bold().text_color("#ffffff").flex().items_center().child(String(needs))));
    return h_flex().flex_none().mx(8).mt(6).p(2).gap(2).rounded(8).bg(t.raised).child(tab("spaces", "Spaces")).child(tab("activity", "Activity"));
  }

  // The rows, under a header per machine once one isn't this computer.
  grouped(t, collapsed) {
    // The rail draws no tree, so it keeps the model's order: its numbers then read
    // 1, 2, 3 and match space.select (ctrl-1...).
    const { pinned, rows, hidden } = collapsed ? { pinned: [], rows: this.ordered().sort((a, b) => a.i - b.i), hidden: [] }
      : this.arranged(this.ordered());
    const pinnedIds = new Set(shared("space.pinned") ?? []);
    // Pinned agents of the other spaces, in the spaces' order: they move to the card.
    const inCard = new Set(pinned.map((r) => r.w.id));
    const spot = new Map(spaces().map((s, i) => [s.id, i]));
    const loose = collapsed ? [] : [...this.ag.bySpace.entries()]
      .filter(([s]) => spot.has(s) && !inCard.has(s))
      .sort(([a], [b]) => spot.get(a) - spot.get(b))
      .flatMap(([, list]) => list.filter((a) => a.pinned));
    this.loose = new Set(loose.map((a) => a.address));
    if (!collapsed) this.publishOrder(rows, hidden, pinned, loose);
    const draw = (r, card = false) => (collapsed ? [this.compact(r, t)] : [this.row(r, t, card), ...this.agentRows(this.spaceAgents(r.w.id), t)]);
    // The rows' elements, and where the active space's own row is among them. On the
    // rail a line closes the pinned spaces that start each group.
    const drawn = (list, card = false) => {
      const els = [];
      let at = -1, after = false;
      for (const r of list) {
        const pin = collapsed && pinnedIds.has(r.w.id);
        if (after && !pin) els.push(railCell(div().w(18).h(1).my(3).bg(t.border)));
        after = pin;
        if (r.w.active) at = els.length;
        els.push(...draw(r, card));
      }
      return { els, at };
    };
    // The Pinned section, above the machines: a tinted header, its rows, a closing line.
    // Its rows stay direct children of the list, which scrolls to one by its index.
    const card = [];
    // Where the active space's row lands among the children this returns: the list scrolls by its direct
    // children, and the Pinned section, machine headers, login notes and loading rows count too.
    this.activeAt = -1;
    if (pinned.length || loose.length) {
      const count = pinned.filter((r) => pinnedIds.has(r.w.id)).length + loose.length;
      const d = drawn(pinned, true);
      if (d.at >= 0) this.activeAt = 1 + d.at;
      card.push(h_flex().id("pinned").h(26).flex_none().px(8).gap(7).items_center().rounded(8).bg(t.accent + "1f")
        .text_size(11.5).font_medium().text_color(t.accent)
        .child(svg("mods/workspace-chrome/pin.svg").size(12).flex_none())
        .child(div().child("Pinned"))
        .child(div().text_color(t.dim).child(String(count))),
        ...d.els, ...this.agentRows(loose, t, true),
        div().flex_none().h(1).mx(8).my(5).bg(t.border));
    }
    let before = card.length;
    const remote = [...new Set([...[...pinned, ...rows].map(r => r.w.machine).filter(Boolean), ...this.machines.map(m => m.name), ...Object.keys(this.reconnecting)])].sort();
    const loading = m => {
      const layout = machines().find(k => k.name === m)?.layout;
      return layout === "loading" || (!layout && this.machines.some(k => k.name === m && k.state === "connected"))
        || spaces().some(s => (s.machine ?? null) === m && !this.shown.has(s.id));
    };
    const loadingRow = m => h_flex().id(`machine-loading-${m ?? "local"}`).h(28).flex_none().px(collapsed ? 0 : 8).items_center().when(collapsed, el => el.justify_center()).text_size(12).text_color(t.dim).child(collapsed ? "…" : "Loading…");
    if (!remote.length) {
      if (loading(null) && !rows.length) return [...card, loadingRow(null)];
      const d = drawn(rows);
      if (d.at >= 0) this.activeAt = before + d.at;
      return [...card, ...d.els];
    }
    const machineNames = [null, ...remote];
    // In the rail, groups follow their first row so the numbers go up down it.
    // Groups with no rows go to the end.
    if (collapsed) {
      const first = (m) => rows.find((r) => (r.w.machine ?? null) === m)?.i ?? Number.MAX_SAFE_INTEGER;
      machineNames.sort((a, b) => first(a) - first(b));
    }
    return [...card, ...machineNames.flatMap((m) => {
      const mine = rows.filter((r) => (r.w.machine ?? null) === m);
      // Its spaces are all in the card: nothing to offer under its header.
      const carded = !mine.length && pinned.some((r) => (r.w.machine ?? null) === m);
      const repair = this.reconnecting[m];
      const machine = this.machines.find(k => k.name === m) ?? repair?.machine;
      const connected = !m || machine?.state === "connected";
      const rebuilt = this.rebuilt(machine) || !!repair;
      const login = machine?.state === "needs_login" ? `hc machine login ${m}` : null;
      const folded = this.folded.has(m);
      const icon = svg(`mods/workspace-chrome/${m ? "server" : "monitor"}.svg`).size(13).flex_none();
      const badge = div().absolute().right(-3).bottom(-2).size(6).rounded(3).border_1().border_color(t.chrome).bg(connected ? t.ansi2 : t.dim);
      const head = h_flex().id(`machine-${m ?? "local"}`).h(26).flex_none().px(collapsed ? 0 : 8).gap(7).items_center().text_size(11).text_color(t.dim)
        .when(collapsed, el => el.mt(4).w(RAIL_CELL).justify_center().rounded(6).tooltip(login ? `${m} needs a login: run ${login}. Click for Copy.` : m ? `${m} · ${connected ? "connected" : (machine?.state ?? "asleep").replace(/_/g, " ")}` : "This computer"))
        .cursor_pointer().hover(s => s.bg(t.hover))
        .on_click((_e, cx) => {
          if (collapsed && login) { run("app.settings", { section: "machines" }); return; }
          folded ? this.folded.delete(m) : this.folded.add(m);
          localStorage.setItem("machines.folded", JSON.stringify([...this.folded]));
          cx.notify();
        })
        .when(machine?.keeps_running_after_logout === false, el => el.child(div().id(`machine-logout-${m}`)
          .flex_none().text_color(t.blocked).tooltip("Agents stop when you disconnect. Click for the fix.")
          .on_click((_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "machine-add", kind: "dialog", width: 560 }); }).child("⚠")))
        .when(!collapsed, el => el.child(icon))
        .when(collapsed, el => el.child(div().relative().flex_none().child(icon).when(Boolean(m), el => el.child(badge))))
        .when(!collapsed, el => el.child(div().flex_1().truncate().child(m ?? "This computer"))
          .when(!connected && !rebuilt && !login, el => el.child(div().flex_none().child((machine?.state ?? "asleep").replace(/_/g, " "))))
          .when(rebuilt, el => el.child(h_flex().flex_none().gap(3).items_center()
            .child(div().max_w(140).truncate().child(repair?.error || "rebuilt ·"))
            .child(div().id(`machine-connect-${m}`).text_color(repair?.error ? t.blocked : t.muted)
              .hover(s => s.text_color(t.foreground))
              .tooltip(repair?.error || "This machine was rebuilt or replaced. Click to connect to the new one.")
              .on_click((_e, cx) => { cx.stop_propagation(); this.reconnect(machine, cx); })
              .child(repair?.busy ? "Connecting…" : "Connect"))))
          .when(connected, el => el.child(div().id(`machine-add-${m ?? "local"}`).flex_none().px(4).rounded(4).hover(s => s.bg(t.hover).text_color(t.foreground))
            .on_click((_e, cx) => { cx.stop_propagation(); run("space.new", { machine: m ?? "" }); }).child("+")))
          .child(div().size(6).rounded(3).flex_none().bg(connected ? t.ansi2 : t.dim))
          .child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(11).flex_none()));
      const empty = h_flex().id(`machine-new-${m ?? "local"}`).h(28).flex_none().px(collapsed ? 0 : 8).gap(7).items_center().rounded(7)
        .text_size(12).text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
        .on_click(() => run("space.new", { machine: m ?? "" }))
        .when(collapsed, el => el.w(RAIL_CELL).rounded(6).justify_center().tooltip(`New space on ${m ?? "this computer"}`)
          .child(h_flex().size(18).rounded(5).border_1().border_color(t.dim).items_center().justify_center()
            .child(svg("mods/workspace-chrome/plus.svg").size(10))))
        .when(!collapsed, el => el.child(svg("mods/workspace-chrome/plus.svg").size(12)).child("New space there"));
      if (!collapsed && rebuilt) { before += 1; return [head]; }
      const cell = collapsed ? railCell : (el) => el;
      const guidance = !collapsed && login ? [v_flex().px(8).pb(6).gap(3).flex_none()
        .child(div().text_size(11).text_color(t.blocked).child("needs a login: run"))
        .child(h_flex().gap(5).items_center()
          .child(div().flex_1().min_w(0).truncate().tooltip(login).text_size(11).text_color(t.muted).child(login))
          .child(div().id(`machine-login-copy-${m}`).flex_none().px(5).py(2).rounded(4)
            .text_size(11).text_color(t.foreground).bg(t.raised).cursor_pointer().hover(s => s.bg(t.hover))
            .on_click((_e, cx) => { cx.stop_propagation(); cx.write_to_clipboard(login); this.copiedLogin = login; cx.notify(); })
            .child(this.copiedLogin === login ? "Copied" : "Copy")))] : [];
      const d = drawn(mine);
      const items = [cell(head), ...guidance, ...(folded || carded ? [] : mine.length ? d.els : [loading(m) ? loadingRow(m) : cell(empty)])];
      const first = folded ? -1 : d.at;
      if (first >= 0) this.activeAt = before + 1 + guidance.length + first;
      before += items.length;
      return items;
    })];
  }

  // Only what's unusual, after the name: "herdr \u00b7 spike #12 \u21912 \u21931". The repo
  // goes on worktree rows (their checkout's row says it) and when the name says it; the
  // branch when the name says it (a worktree is named after its branch) and on master/main.
  // When the row is full, this gives way before the name (NAME_SHRINK).
  gitTail(g, tree, name, t) {
    const raw = g.branch ?? "detached";
    const fullName = name.toLowerCase();
    const emoji = EMOJI.exec(name)?.[0];
    const label = emoji ? name.slice(emoji.length).trim().toLowerCase() : fullName;
    const same = (a) => {
      const text = a.toLowerCase();
      return text === fullName || text === label;
    };
    const branch = same(raw) || raw === "master" || raw === "main" ? "" : raw;
    const repo = tree || same(g.name) ? "" : g.name;
    const where = [repo, branch].filter(Boolean).join(" \u00b7 ");
    return h_flex()
      .flex_auto()
      .min_w(where ? SIDE_MIN : 0)
      .gap(5)
      .justify_end()
      .items_center()
      .text_size(11.5)
      .text_color(t.dim)
      .when(Boolean(where), (el) => el.child(div().min_w(0).truncate().child(where)))
      .when(Boolean(g.pr), (el) => el.child(div().id(`pr-${g.repo}-${g.pr.number}`).flex_none().cursor_pointer().hover((s) => s.underline())
        .text_color(g.pr.state === "OPEN" ? t.accent : merged(g) ? t.ansi5 : t.dim)
        // Opens the PR in the browser; stopped so the row neither starts a drag nor switches space.
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => { cx.stop_propagation(); exec("open", [g.pr.url]).catch(() => {}); })
        .child(`#${g.pr.number}${g.pr.state === "OPEN" ? "" : ` ${g.pr.state.toLowerCase()}`}`)))
      .when(g.ahead > 0, (el) => el.child(div().flex_none().text_color(t.ansi2).child(`\u2191${g.ahead}`)))
      .when(g.behind > 0, (el) => el.child(div().flex_none().text_color(t.ansi1).child(`\u2193${g.behind}`)));
  }

  // `card`: drawn in the Pinned card, where another machine's space says which.
  row({ w, i, g, known, tree }, t, card = false) {
    const on = w.active;
    const fromIndex = this.pressed === null ? -1 : spaces().findIndex(s => s.id === this.pressed);
    const colors = shared("space.colors") ?? {};
    const color = colors[w.id] ?? "ansi6";
    const fill = color.startsWith("#") ? color : (MARK[color] ?? t[color]);
    const done = merged(g);
    return v_flex()
      .relative()
      .id(`space-${w.id}`)
      .px(8)
      .h(rowHeight({ tree }))
      .flex_none()
      .justify_center()
      .rounded(8)
      .when(on, (el) => el.bg(t.selected))
      .when(!on, (el) => el.hover((s) => s.bg(t.hover)))
      .when(this.pressed === w.id && this.over !== w.id, (el) => el.opacity(0.5))
      .when(this.pressed !== null && this.over === w.id && this.pressed !== w.id, (el) => el.child(
        div().absolute().left(0).right(0).h(2).bg(t.accent)
          .when(fromIndex < i, line => line.bottom(0))
          .when(fromIndex > i, line => line.top(0)),
      ))
      .on_mouse_down("left", () => {
        this.pressed = w.id;
        this.over = w.id;
      })
      .on_mouse_move((_e, cx) => {
        // Reordering only where the list shows the arranged order: a sort would put the row back.
        if (sortId() !== "grouped") return;
        const source = spaces().find(s => s.id === this.pressed);
        const over = source && (source.machine ?? null) === (w.machine ?? null) ? w.id : null;
        if (this.pressed !== null && this.over !== over) {
          this.over = over;
          cx.notify();
        }
      })
      .on_mouse_up("left", (_e, cx) => {
        const from = this.pressed;
        const over = this.over;
        this.pressed = null;
        this.over = null;
        if (from !== null && over === w.id && from !== w.id) {
          const index = spaces().findIndex(s => s.id === w.id);
          if (index !== -1) run("space.move", { id: from, index: index + 1 });
        } else if (from === w.id) run("space.select", { id: w.id });
        cx.notify();
      })
      .on_mouse_down("right", () => this.menu(w))
      .when(done, (el) => el.tooltip("PR merged: start a new worktree instead of reusing this one."))
      .child(
        h_flex()
          .gap(9)
          .items_center()
          .when(Boolean(tree), el => el.pl(22).child(svg("mods/workspace-chrome/branch.svg").size(13).flex_none().text_color(t.dim)))
          // Code icon in a git repo, labs icon elsewhere (research, notes); the letter until git answers.
          // A merged PR turns it into a gray check.
          .when(!tree, el => el.child(h_flex().id(`cursor-${w.id}`).size(18).flex_none().rounded(5).bg(done ? t.dim : fill).items_center().justify_center().text_size(10.5).font_bold().text_color("#ffffff")
            .when(Boolean(g) && !w.machine, (el) => el.cursor_pointer().tooltip("Open in Cursor")
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click((_e, cx) => { cx.stop_propagation(); exec(CURSOR, [g.top]).catch(() => {}); }))
            .child(done ? svg("mods/workspace-chrome/check.svg").size(12).text_color("#ffffff")
              : known ? svg(`mods/my-sidebar/${g ? "code" : "labs"}.svg`).size(12).text_color("#ffffff") : spaceAvatar(w.name))))
          .child(div().flex_initial().flex_shrink(NAME_SHRINK).min_w(SIDE_MIN).truncate().text_color(done ? t.dim : t.foreground).child(w.name))
          .child(g ? this.gitTail(g, tree, w.name, t) : div().flex_1())
          .when(card && Boolean(w.machine), el => el.child(div().flex_none().text_size(10).text_color(t.dim).child(w.machine)))
          .when((shared("space.pinned") ?? []).includes(w.id), el => el.child(svg("mods/workspace-chrome/pin.svg").size(11).flex_none().text_color(t.dim))),
      );
  }

  // The space's color tile from the wide view, with its number; gray once its PR merged.
  // A corner badge only when something in it needs you.
  compact({ w, i, g }, t) {
    const color = (shared("space.colors") ?? {})[w.id] ?? "ansi6";
    const fill = merged(g) ? t.dim : color.startsWith("#") ? color : (MARK[color] ?? t[color]);
    const loud = w.status === "blocked" || w.status === "done";
    return railCell(h_flex()
      .id(`space-${w.id}`)
      .w(RAIL_CELL)
      .h(28)
      .rounded(6)
      .justify_center()
      .items_center()
      .when(w.active, (el) => el.bg(t.selected))
      .when(!w.active, (el) => el.hover((s) => s.bg(t.hover)))
      .on_click(() => run("space.select", { id: w.id }))
      .tooltip(merged(g) ? `${w.name} \u00b7 PR merged: start a new worktree instead of reusing this one.` : w.name)
      .child(h_flex().relative().size(20).rounded(5).bg(fill).items_center().justify_center()
        .text_size(10.5).font_bold().text_color("#ffffff").child(String(i + 1))
        .when(loud, (el) => el.child(div().absolute().right(-3).top(-3).size(8).rounded(4)
          .border_1().border_color(t.chrome).bg(tone(t, w.status))))));
  }

  render() {
    const t = theme();
    const collapsed = narrow();
    const palette = ["ansi6", "ansi3", "ansi4", "ansi5", "ansi2", "ansi1"];
    const sp = spaces();
    const ids = new Set(sp.map(p => p.id));
    const kept = Object.fromEntries(Object.entries(shared("space.colors") ?? {}).filter(([id]) => ids.has(id)));
    let changed = Object.keys(kept).length !== Object.keys(shared("space.colors") ?? {}).length;
    for (const p of sp) {
      if (kept[p.id] || p.name === "~") continue;
      const uses = c => Object.values(kept).filter(v => v === c).length;
      kept[p.id] = palette.reduce((best, c) => uses(c) < uses(best) ? c : best);
      changed = true;
    }
    if (changed) setShared("space.colors", kept);
    const activity = !collapsed && this.mode === "activity";
    this.readAgents();
    this.loose = new Set();
    const list = activity ? [] : this.grouped(t, collapsed);
    // Off the Spaces list, the spaces' bookkeeping (new ones shown, pinned first) and the agent order still run.
    if (activity || collapsed) this.publishOrder(activity ? this.ordered() : spaces().map((w) => ({ w })));
    const sort = sortId();
    // Bring the active space into view when it, or its place in the list, changes; a row already in view stays put.
    const active = sp.find(p => p.active)?.id;
    if (!activity && (active !== this.revealed || this.activeAt !== this.revealedAt)) {
      this.revealed = active;
      this.revealedAt = this.activeAt;
      if (this.activeAt >= 0) this.scroll.scroll_to_item(this.activeAt);
    }
    return v_flex().size_full().min_h(0).bg(t.chrome).text_size(13)
      .when(!collapsed, el => el.child(this.modeSwitch(t)))
      .when(activity, el => el.child(this.activity(t)))
      .when(!activity, el => el.child(h_flex().h(31).pl(16).pr(10).items_center().justify_between().text_size(11.5).text_color(t.dim)
        .when(collapsed, el => el.pl(0).pr(0).justify_center())
        .when(!collapsed, el => el.child("Spaces"))
        .child(h_flex().gap(2).items_center()
          .when(!collapsed, el => el.child(div().id("space-sort").size(26).flex_none().flex().items_center().justify_center().rounded(6).hover(s => s.bg(t.hover).text_color(t.foreground))
            .tooltip("Sort spaces by their agents").on_click(() => openOverlay({ mod: "my-agents", kind: "popup", width: 200, height: 140, props: { sortMenu: true } })).child(svg(`mods/workspace-chrome/${SORT_ICON[sort]}.svg`).size(14))))
          // Every worktree of the focused space's repo, closed ones first, to reopen, rename or remove.
          .when(!collapsed, el => el.child(div().id("space-browse").size(26).flex_none().flex().items_center().justify_center().rounded(6).hover(s => s.bg(t.hover).text_color(t.foreground))
            .tooltip("Browse worktrees").on_click(() => openOverlay({ mod: "claude-worktree", kind: "dialog", width: 560, height: 480, props: { action: "open" } })).child(svg("mods/workspace-chrome/git-branch.svg").size(14))))
          .child(div().id("space-new").size(26).flex_none().flex().items_center().justify_center().rounded(6).hover(s => s.bg(t.hover).text_color(t.foreground))
            .tooltip("New worktree or space").on_click(() => openOverlay({ mod: "claude-worktree", kind: "dialog", width: 440, height: 320, props: { action: "new" } })).child(svg("mods/workspace-chrome/plus.svg").size(14))))))
      // A 2px gap keeps a hovered or selected row's background off its neighbour's.
      .when(!activity, el => el.child(v_flex().flex_1().min_h(0).px(collapsed ? 0 : 8).pb(14).gap(2).overflow_y_scrollbar().mode("always").track_scroll(this.scroll)
        // The window resizing shrinks this list and can push the active space out.
        .on_size_change((_size, cx) => { if (this.activeAt >= 0) { this.scroll.scroll_to_item(this.activeAt); cx.notify(); } })
        .on_mouse_up("left", (_e, cx) => { this.pressed = null; cx.notify(); })
        .children(list)
        .when(!collapsed && (this.older > 0), el => el.child(h_flex().id("space-older").flex_none().h(28).px(8).rounded(8).items_center().text_size(12).text_color(t.dim)
          .cursor_pointer().hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => { this.showOlder = !this.showOlder; cx.notify(); })
          .child(this.showOlder ? "Hide older spaces" : `Show ${this.older} older ${this.older === 1 ? "space" : "spaces"}`)))))
      .when(collapsed, el => el.child(h_flex().flex_none().h(28).items_center().justify_center()
        .child(div().id("sidebar-widen").text_size(13).text_color(t.dim).hover(s => s.text_color(t.foreground)).on_click(widenSidebar).child("»"))));
  }
}
