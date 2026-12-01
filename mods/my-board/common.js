// What the board panel and its watcher share: where the files are, reading the board, and
// writing it through store.py (the one writer, under a lock, shared with board-hc).
import { exec, readTextFile, terminals, appHome } from "herdr";

export const DIR = `${appHome()}/data/my-board`;
export const FILE = `${DIR}/tasks.json`;
export const STORE = `${appHome()}/mods/my-board/store.py`;
export const LABEL = "herdr.board";
export const GLOBAL = "herdr.global";
// A just-started Claude can show idle before it picks up its task.
export const START_GRACE_MS = 20000;

export async function loadTasks() {
  try {
    const text = await readTextFile(FILE);
    return text ? JSON.parse(text).tasks ?? [] : [];
  } catch { return []; }
}

async function call(args) {
  const r = await exec("python3", ["-I", STORE, ...args.map((a) => typeof a === "string" ? a : JSON.stringify(a))], { timeout: 15000 });
  if (r.code !== 0) throw new Error(r.stderr.trim() || "store.py failed");
  return JSON.parse(r.stdout);
}

/** Runs a store.py command and returns the board it leaves. */
export async function store(...args) {
  return (await call(args)).tasks ?? [];
}

/** Adds files to a card under the store's lock: { tasks, attached }, where attached is false
 *  once the card's agent has started (or is starting), and nothing was written. */
export async function attachFiles(id, paths) {
  const r = await call(["attach", id, paths]);
  return { tasks: r.tasks ?? [], attached: Boolean(r.attached) };
}

/** Claims the card for a launch and returns it with every file attached so far. */
export async function claimLaunch(id) {
  return (await call(["launch", id])).task;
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

/** The card's live terminals: those labeled with its id, and the sessions' stored addresses. */
export function liveTerms(task, all = terminals()) {
  const addresses = new Set(sessionsOf(task).map((s) => s.terminal));
  return all.filter((x) => x.state === "live" && (x.labels?.[LABEL] === task.id || addresses.has(x.address)));
}

/** The global orchestrator's terminal, while Claude runs in it. */
export function orchestrator(all = terminals()) {
  return all.find((x) => x.state === "live" && x.labels?.[GLOBAL] && !x.program?.shell) ?? null;
}
