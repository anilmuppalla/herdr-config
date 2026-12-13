// A fake `herdr` module. An eval sets `world` (spaces, panes, agents, terminals, ...) and
// reads back `world.runs` (app commands), `world.execs` (programs) and `world.overlays`.
// `world.exec(cmd, args, opts)` may answer an exec; the default answers empty success.
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "");

export const world = {};

/** Starts a fresh world: everything empty, then `over` on top. */
export function reset(over = {}) {
  for (const k of Object.keys(world)) delete world[k];
  Object.assign(world, {
    spaces: [], panes: [], agents: [], terminals: [], machines: [], focused: null, props: {},
    shared: {}, commands: [], runs: [], execs: [], overlays: [], notes: [], checking: false,
    exec: null, home: "/home/test", appHome: ROOT,
  }, over);
  store.clear();
  return world;
}

const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};

const color = new Proxy({}, { get: () => "#808080" });

export const spaces = () => world.spaces;
export const panes = () => world.panes;
export const agents = () => world.agents;
export const terminals = () => world.terminals;
export const machines = () => world.machines;
export const focused = () => world.focused;
export const props = () => world.props;
export const checking = () => world.checking;
export const home = () => world.home;
export const appHome = () => world.appHome;
/** world.theme, when an eval sets one (to tell colors apart), else every color is grey. */
export const theme = () => world.theme ?? color;
export const settings = () => ({ zoom: 1, dark: true, font_family: "mono", ...(world.settings ?? {}) });
export const layout = () => world.layout ?? { id: "root", type: "row", children: [] };
export const layoutOptions = () => ({});
export const layouts = () => [];
export const keys = () => world.keys ?? [];
export const commands = () => [];
export const window = () => null;
export const placement = () => null;
export const themes = () => [];
export const fonts = () => [];
export const updates = () => ({});
export const telemetry = () => ({});
export const shared = (k) => world.shared[k];
export const setShared = (k, v) => { world.shared[k] = v; };
export const run = (name, args = {}) => { world.runs.push([name, args]); return null; };
export const openOverlay = (o) => { world.overlays.push(o); return `overlay-${world.overlays.length}`; };
export const closeOverlay = () => {};
export const notify = (n) => { world.notes.push(n); };
export const setAgentOrder = () => {};
export const setWindowTitle = () => {};
export const setBadge = () => {};
export const terminalRows = () => null;
export const playSound = () => {};
export const presentUpdateNotes = () => {};
export async function exec(cmd, args = [], opts = {}) {
  world.execs.push([cmd, args, opts]);
  return (world.exec && (await world.exec(cmd, args, opts))) ?? { code: 0, stdout: "", stderr: "" };
}
export const hc = (args) => exec("hc", args);
/** world.slowRead(path) may return a promise to wait on first, to test reads that come back late. */
export async function readTextFile(path) {
  await world.slowRead?.(path);
  return (world.files ?? {})[path] ?? null;
}
/** Writes into world.files only if the file still holds `expected` (null: absent), as Herdr does. */
export async function writeTextFile(path, text, expected) {
  world.files ??= {};
  if ((world.files[path] ?? null) !== expected) throw new Error(`stale snapshot: ${path}`);
  world.files[path] = text;
  return null;
}
export const knownAgents = async () => [];
export const pickFolder = async () => null;
export const pickFiles = async () => null;
/** world.watchFolder(dir) may answer a watch (a promise of changed paths); else it never fires. */
export const watchFolder = (dir) => Object.assign(world.watchFolder?.(dir) ?? new Promise(() => {}), { cancel() {} });
/** Hands out world.commands one at a time, then waits forever. */
export const nextCommand = () => (world.commands.length ? Promise.resolve(world.commands.shift()) : new Promise(() => {}));
export const feedbackPreview = () => null;
export const feedbackPasteImage = () => null;
export const feedbackPickImages = () => null;
export const feedbackAttachImages = () => null;
export const feedbackClearImages = () => null;
export const sendFeedback = () => null;

/** A context like the one Herdr hands a callback. Timers never fire; spawn runs at once. */
export function cx() {
  const c = {
    notify() {},
    stop_propagation() {},
    focus_handle: () => ({ focus() {}, blur() {}, is_focused: () => false }),
    spawn: (fn) => Promise.resolve().then(() => fn(c)).catch((e) => { c.errors.push(e); }),
    sleep: () => Promise.resolve(),
    timer: { every() {}, after() {} },
    errors: [],
  };
  return c;
}

/** Lets spawned tasks run until they finish or wait on something that never comes (a
 *  nextCommand loop, a timer): a fixed number of event loop turns, since some never end. */
export async function settle(_cx, turns = 50) {
  for (let i = 0; i < turns; i++) await new Promise((r) => setImmediate(r));
}
