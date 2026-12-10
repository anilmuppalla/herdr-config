// Feedback 2026-12-10: "I switch between the 3 coding agents very frequently, which means any
// mod in herdr must work with the 3 agents." Mods had their own agent tests: my-prs and
// my-sources took only Claude, my-sidebar and my-picker left Cursor out, my-reopen brought
// back only Claude tabs. Passing: with a Claude, a Codex and a Cursor agent in the space,
// every mod treats all three alike.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { reset, world, cx, settle } from "herdr";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

// The three agents as Herdr's agents() reports them.
const AGENTS = [
  { address: "t1", space: "s1", tab: "tb1", pane: "p1", app: "claude-code", program: { key: "claude", name: "Claude Code" }, title: "claude" },
  { address: "t2", space: "s1", tab: "tb2", pane: "p2", app: "codex", program: { key: "codex", name: "Codex" }, title: "codex" },
  { address: "t3", space: "s1", tab: "tb3", pane: "p3", app: "cursor", program: { key: "cursor", name: "Cursor" }, title: "cursor" },
];
const KIND = { t1: "claude", t2: "codex", t3: "cursor" };
const ADDRESSES = AGENTS.map((a) => a.address);

beforeEach(() => reset({
  spaces: [{ id: "s1", name: "general-code", active: true, folder: "/repo", machine: null, named: true,
    tabs: AGENTS.map((a) => ({ id: a.tab, name: a.title, named: true, active: a.address === "t1" })) }],
  panes: AGENTS.map((a) => ({ pane: a.pane, tab: a.tab, terminal: a.address, cwd: "/repo", focused: a.address === "t1" })),
  agents: AGENTS,
  terminals: AGENTS.map((a) => ({ address: a.address, labels: { "claude.session": `${KIND[a.address]}-session` } })),
  machines: [{ name: null, layout: "ready" }],
}));

/** Every mod file that defines an agentKind, which must say which agent a terminal runs. */
function agentKindFiles() {
  const out = [];
  for (const mod of readdirSync(`${ROOT}/mods`).filter((m) => m.startsWith("my-") || ["claude-worktree", "spaces-pr"].includes(m))) {
    for (const file of readdirSync(`${ROOT}/mods/${mod}`).filter((f) => f.endsWith(".js") && !f.endsWith(".test.js"))) {
      if (/\bagentKind\s*=|function agentKind\b/.test(readFileSync(`${ROOT}/mods/${mod}/${file}`, "utf8"))) out.push(`mods/${mod}/${file}`);
    }
  }
  return out;
}

test("every mod's agentKind names Claude, Codex and Cursor", async () => {
  const files = agentKindFiles();
  assert.ok(files.length >= 4, `found only ${files}`);
  for (const file of files) {
    const mod = await import(`${ROOT}/${file}`);
    assert.equal(typeof mod.agentKind, "function", `${file}: export agentKind so this eval can test it`);
    assert.deepEqual(AGENTS.map((a) => mod.agentKind(a)), ["claude", "codex", "cursor"], file);
  }
});

test("the PRs panel scans every agent in the space", async () => {
  const { default: Prs } = await import("../mods/my-prs/main.js");
  const c = cx();
  new Prs().init({}, c);
  await settle(c);
  const scan = world.execs.find(([cmd, args]) => cmd === "python3" && args.some((a) => a.endsWith("my-prs/scan.py")));
  assert.ok(scan, "my-prs never ran its scan");
  assert.deepEqual(scan[1].filter((a) => ADDRESSES.includes(a)), ADDRESSES);
});

test("the Sources panel scans every agent in the space", async () => {
  const { default: Sources } = await import("../mods/my-sources/main.js");
  const c = cx();
  new Sources().init({}, c);
  await settle(c);
  const scan = world.execs.find(([cmd, args]) => cmd === "python3" && args.some((a) => a.endsWith("my-sources/scan.py")));
  assert.ok(scan, "my-sources never ran its scan");
  assert.deepEqual(scan[1].filter((a) => ADDRESSES.includes(a)), ADDRESSES);
});

test("cmd-shift-t brings a closed tab back resuming its own agent's session", async () => {
  const { agentSessions, snapshot, reopenCommand } = await import("../mods/my-reopen/reopen.js");
  const tabs = snapshot(world.spaces, world.panes, agentSessions(world.agents, world.terminals));
  assert.deepEqual(Object.values(tabs).map((e) => reopenCommand(e, world.spaces)[1].argv), [
    ["claude", "--resume", "claude-session"],
    ["codex", "--no-daemon", "resume", "codex-session"],
    ["cursor-agent", "--resume", "cursor-session"],
  ]);
});

test("the reply viewer opens on a Codex or Cursor agent's tab", async () => {
  const { sessionTerminal } = await import("../mods/my-md-view/main.js");
  for (const a of AGENTS) {
    world.focused = { space: "s1", tab: a.tab, pane: a.pane, terminal: a.address };
    assert.equal(sessionTerminal(), a.address, a.app);
  }
});

test("Copy conversation ID asks the shared helper for every agent", async () => {
  const { conversationId } = await import("../mods/my-agents/conversation.js");
  world.exec = (cmd, args) => (args[1]?.endsWith("lib/agent_session.py")
    ? { code: 0, stdout: JSON.stringify({ [args[2]]: { kind: KIND[args[2]], id: `${KIND[args[2]]}-id` } }), stderr: "" } : null);
  for (const a of AGENTS) assert.equal(await conversationId({ address: a.address }), `${KIND[a.address]}-id`, a.app);
});

// Review findings 2026-12-10 on the fixes above.

test("cmd-shift-t never resumes one agent with a session id another agent left", async () => {
  const { agentSessions } = await import("../mods/my-reopen/reopen.js");
  // t2 runs Codex now, but its hook hasn't run yet: the labels are still the Claude session's.
  world.terminals[1].labels = { "claude.session": "old-claude", "claude.transcript": "/h/.claude/projects/-repo/old-claude.jsonl" };
  world.terminals[2].labels = { "claude.session": "cursor-session", "claude.transcript": "" }; // Cursor's hook writes no path
  assert.deepEqual(agentSessions(world.agents, world.terminals), {
    t1: { kind: "claude", id: "claude-session" },
    t3: { kind: "cursor", id: "cursor-session" },
  });
});

test("the reply viewer skips an agent it can't read for one beside it", async () => {
  const { sessionTerminal } = await import("../mods/my-md-view/main.js");
  world.agents = [{ address: "t9", space: "s1", tab: "tb1", pane: "p9", app: "gemini", program: { key: "gemini" } }, ...world.agents];
  world.panes = [{ pane: "p9", tab: "tb1", terminal: "t9", cwd: "/repo", focused: true }, ...world.panes];
  world.focused = { space: "s1", tab: "tb1", pane: "p9", terminal: "t9" };
  assert.equal(sessionTerminal(), "t1");
});

test("the reply viewer reads one poll at a time, so an older read can't land last", async () => {
  const { default: MdView } = await import("../mods/my-md-view/main.js");
  world.focused = { space: "s1", tab: "tb2", pane: "p2", terminal: "t2" };
  let answer;
  world.exec = () => new Promise((r) => { answer = r; });
  const c = cx();
  const view = new MdView();
  view.init({}, c);
  view.load(c);
  view.load(c);
  await settle(c);
  assert.equal(world.execs.filter(([, args]) => args[1]?.endsWith("replies.py")).length, 1);
  answer({ code: 0, stdout: JSON.stringify({ path: "/p", stamp: "/p:1", replies: [{ question: "q", text: "a" }] }), stderr: "" });
  await settle(c);
  view.load(c);
  await settle(c);
  assert.equal(world.execs.filter(([, args]) => args[1]?.endsWith("replies.py")).length, 2);
});
