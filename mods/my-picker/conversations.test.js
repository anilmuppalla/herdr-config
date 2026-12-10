import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentKind, findTranscript, searchConversations, snippet } from "./conversations.js";

// A fake home with sample transcripts; `exec` runs the real commands on them, and
// `session` answers from `sessions` (address → transcript) as lib/agent_session.py would.
function sampleHome() {
  const home = mkdtempSync(join(tmpdir(), "picker-"));
  const put = (rel, text) => {
    const f = join(home, rel);
    mkdirSync(join(f, ".."), { recursive: true });
    writeFileSync(f, text);
    return f;
  };
  const sessions = {};
  const io = {
    exec: (cmd, args) => new Promise((ok) => execFile(cmd, args, { maxBuffer: 8 << 20 }, (e, stdout, stderr) => ok({ code: e ? e.code ?? 1 : 0, stdout, stderr }))),
    session: async (address) => (sessions[address] ? { transcript: sessions[address] } : null),
  };
  return { put, io, sessions };
}

test("agent kinds", () => {
  assert.equal(agentKind({ program: { key: "claude" } }), "claude");
  assert.equal(agentKind({ program: { key: "program" }, app: "codex" }), "codex");
  assert.equal(agentKind({ program: { key: "program" }, app: "cursor" }), "cursor");
  assert.equal(agentKind({ program: { key: "nvim" }, app: null }), null);
});

test("R3: a terminal's transcript is its session's, never a folder guess", async () => {
  const { io, sessions } = sampleHome();
  sessions.a1 = "/x/s1.jsonl";
  assert.equal(await findTranscript(io, { address: "a1" }), "/x/s1.jsonl");
  assert.equal(await findTranscript(io, { address: "a2" }), null);
  assert.equal(await findTranscript({ ...io, session: async () => { throw new Error("no python"); } }, { address: "a1" }), null);
});

test("R3: every word must be in the conversation; snippets show the match", async () => {
  const { put, io, sessions } = sampleHome();
  sessions.a1 = put("claude.jsonl", '{"type":"user","userType":"external","message":{"content":"We looked at the MCP\\nBrowser tool and its ground truth."}}\n' +
    '{"type":"user","userType":"external","isMeta":true,"message":{"content":"zebra"}}\n');
  sessions.a2 = put("codex.jsonl", JSON.stringify({ payload: { cwd: "/w/two" } }) + '\n{"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"text":"browser only"}]}}\n');
  sessions.a4 = put("cursor.jsonl", '{"role":"user","message":{"content":[{"type":"text","text":"<user_info>OS: darwin</user_info>"}]}}\n' +
    '{"role":"assistant","message":{"content":[{"type":"text","text":"Opened the MIDI browser."}]}}\n');
  const targets = [
    { tab: "t1", address: "a1", kind: "claude" },
    { tab: "t2", address: "a2", kind: "codex" },
    { tab: "t3", address: "a3", kind: "codex" },
    { tab: "t4", address: "a4", kind: "cursor" },
  ];
  const cache = {};
  const hits = await searchConversations(io, targets, ["browser", "mcp"], cache);
  assert.deepEqual([...hits.keys()], ["t1"]);
  assert.match(hits.get("t1"), /MCP Browser tool/);
  assert.ok(!hits.get("t1").includes("\\n"));
  assert.deepEqual([...(await searchConversations(io, targets, ["browser"], cache)).keys()].sort(), ["t1", "t2", "t4"]);
  assert.equal((await searchConversations(io, targets, ["zebra"], cache)).size, 0);
  assert.equal((await searchConversations(io, targets, ["darwin"], cache)).size, 0);
  // Cursor's prompt time isn't something said; a transcript that appears later is found.
  sessions.a3 = put("late.jsonl", '{"role":"user","message":{"content":[{"type":"text","text":"<timestamp>Wednesday, Dec 9</timestamp> zebra"}]}}\n');
  assert.deepEqual([...(await searchConversations(io, targets, ["zebra"], cache)).keys()], ["t3"]);
  assert.equal((await searchConversations(io, targets, ["wednesday"], cache)).size, 0);
});

test("snippets are short and marked when cut", () => {
  const text = "a".repeat(200) + " the needle is here " + "b".repeat(200);
  const s = snippet(text, ["needle"]);
  assert.ok(s.startsWith("…") && s.endsWith("…") && s.includes("needle") && s.length < 100);
});
