// What the board panel and its watcher share: where the files are, reading the board, and
// writing it through store.py (the one writer, under a lock, shared with board-hc).
import { exec, readTextFile, watchFolder, terminals, appHome } from "herdr";

export const DIR = `${appHome()}/data/my-board`;
export const FILE = `${DIR}/tasks.json`;
export const STORE = `${appHome()}/mods/my-board/store.py`;
export const LABEL = "herdr.board";
export const GLOBAL = "herdr.global";
// A just-started Claude can show idle before it picks up its task.
export const START_GRACE_MS = 20000;

// readTextFile stops at 1 MiB: a file this long, or one that doesn't parse, is read by store.py.
const READ_MAX = 1_000_000;

/** The board's tasks, tagged with the file's revision (`tasks.rev`). Only a missing file is an
 *  empty board; a board that can't be read throws, so callers keep the one they show. */
export async function loadTasks() {
  let text = null;
  try { text = await readTextFile(FILE); } catch {}
  if (text === null) {
    // Absent, or too big for readTextFile: store.py tells which (and reads it either way).
  } else if (text.length < READ_MAX) {
    try {
      const data = JSON.parse(text);
      if (Array.isArray(data?.tasks)) return tagged(data.tasks, data.rev);
    } catch {}
  }
  return store("read");
}

function tagged(tasks, rev) {
  tasks.rev = Number.isInteger(rev) ? rev : 0;
  return tasks;
}

/** Shows a board read or written at `tasks.rev` unless `holder` already shows a newer one
 *  (a late store.py answer, or a read that started before a write finished). */
export function take(holder, tasks) {
  if ((tasks.rev ?? 0) < (holder.rev ?? 0)) return false;
  holder.rev = tasks.rev ?? 0;
  holder.tasks = tasks;
  return true;
}

async function call(args) {
  const r = await exec("python3", ["-I", STORE, ...args.map((a) => typeof a === "string" ? a : JSON.stringify(a))], { timeout: 15000 });
  if (r.code !== 0) throw new Error(r.stderr.trim() || "store.py failed");
  return JSON.parse(r.stdout);
}

/** Runs a store.py command and returns the board it leaves, tagged with its revision. */
export async function store(...args) {
  const r = await call(args);
  return tagged(r.tasks ?? [], r.rev);
}

/** Adds files to a card under the store's lock: { tasks, attached }, where attached is false
 *  once the card's agent has started (or is starting), and nothing was written. */
export async function attachFiles(id, paths) {
  const r = await call(["attach", id, paths]);
  return { tasks: tagged(r.tasks ?? [], r.rev), attached: Boolean(r.attached) };
}

/** Removes a file from a card under the store's lock: { tasks, detached }, where detached is
 *  false once the card's agent has started (or is starting), and nothing was written. */
export async function detachFile(id, path) {
  const r = await call(["detach", id, path]);
  return { tasks: tagged(r.tasks ?? [], r.rev), detached: Boolean(r.detached) };
}

/** Claims the card for one launch under the store's lock: { claimed, task, why }. The task has
 *  every file attached so far, and its `launching` is the token store.py release takes. Refused while
 *  another launch holds the card, and with mode "new" once it has an agent ("move" allows that). */
export async function claimLaunch(id, mode = "new") {
  const r = await call(["launch", id, mode]);
  return { claimed: Boolean(r.claimed), task: r.task, why: r.why ?? null };
}

/** A message with the attached files' paths after it (board-hc's with_files does the same). */
export function withFiles(text, files) {
  return files?.length ? `${text}\n\nAttached files:\n${files.map((f) => `- ${f}`).join("\n")}` : text;
}

/** The card's sessions; a v1 card has only `terminal`. */
export function sessionsOf(task) {
  if (task.sessions) return task.sessions;
  return task.terminal ? [{ terminal: task.terminal, space: task.space, folder: task.folder, session: null, started: task.created }] : [];
}

/** Whether a session's terminal still runs its agent: live, and not the shell left after the
 *  agent exited (a just-started one shows its shell until the agent comes up). */
export function runsAgent(term, session) {
  return term?.state === "live" && (!term.program?.shell || Date.now() - (session?.started ?? 0) < START_GRACE_MS);
}

/** Terminals by address and by card label, built once per render for liveTerms. */
export function indexTerms(all = terminals()) {
  const byAddress = new Map(), byTask = new Map(), order = new Map();
  all.forEach((x, i) => {
    order.set(x, i);
    if (byAddress.get(x.address)?.state !== "live") byAddress.set(x.address, x);
    const id = x.labels?.[LABEL];
    if (id) (byTask.get(id) ?? byTask.set(id, []).get(id)).push(x);
  });
  return { all, byAddress, byTask, order };
}

/** The card's live agents: terminals labeled with its id, and the sessions' stored addresses.
 *  `all` is terminals() or an indexTerms() index. */
export function liveTerms(task, all = terminals()) {
  const sessions = sessionsOf(task), addresses = new Set(sessions.map((s) => s.terminal));
  const agent = (x) => runsAgent(x, sessions.find((s) => s.terminal === x.address));
  if (Array.isArray(all)) return all.filter((x) => (x.labels?.[LABEL] === task.id || addresses.has(x.address)) && agent(x));
  const found = new Set(all.byTask.get(task.id));
  for (const a of addresses) { const x = all.byAddress.get(a); if (x) found.add(x); }
  return [...found].filter(agent).sort((a, b) => all.order.get(a) - all.order.get(b));
}

/** What changed under DIR: "tasks", "events", "threads", or "all" (the folder itself, or a
 *  restarted watch that may have missed changes). */
function changed(paths) {
  const kinds = new Set();
  for (const p of paths) {
    const rel = p.split("/data/my-board/")[1];
    if (!rel) kinds.add("all");
    else if (rel.startsWith("tasks.json")) kinds.add("tasks"); // the file, its lock and temp files
    else if (rel === "events.json") kinds.add("events");
    else if (rel.startsWith("threads/")) kinds.add("threads");
  }
  return kinds;
}

/** Calls onChange(kinds) whenever something under DIR changes (see changed()), for good: a
 *  rejected watch (Herdr caps pending watches and may reclaim idle ones) is retried after 1 s,
 *  doubling to a minute, and each retry calls onChange with "all", since changes were missed. */
export async function watchBoard(cx, onChange) {
  let wait = 0, restarted = false;
  for (;;) {
    let paths;
    try {
      const watch = watchFolder(DIR);
      if (restarted) { restarted = false; await report(onChange, new Set(["all"])); }
      paths = await watch;
      wait = 0;
    } catch {
      wait = Math.min(wait ? wait * 2 : 1000, 60000);
      restarted = true;
      await cx.sleep(wait);
      continue;
    }
    if (!paths.length) { await cx.sleep(1000); continue; } // cancelled: don't spin
    const kinds = changed(paths);
    if (kinds.size) await report(onChange, kinds);
  }
}

async function report(onChange, kinds) {
  try { await onChange(kinds); } catch {}
}

/** The global orchestrator's terminal, while its agent runs in it. */
export function orchestrator(all = terminals()) {
  return all.find((x) => x.state === "live" && x.labels?.[GLOBAL] && !x.program?.shell) ?? null;
}
