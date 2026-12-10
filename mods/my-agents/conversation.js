// Finds a Claude Code, Codex or Cursor agent terminal's conversation id on this machine from
// its own process, never by folder: two sessions in one folder must not mix up.

import { exec, hc, readTextFile, home } from "herdr";

/** "claude", "codex", "cursor", or null for other agents. Same test as my-picker (mods can't import each other). */
export function agentKind(a) {
  const k = `${a.program?.key ?? ""} ${a.app ?? ""} ${a.agent ?? ""}`.toLowerCase();
  return k.includes("claude") ? "claude" : k.includes("codex") ? "codex" : k.includes("cursor") ? "cursor" : null;
}

const run = async (cmd, args) => (await exec(cmd, args, { timeout: 15000 })).stdout ?? "";

// Claude: its process's ~/.claude/sessions/<pid>.json. Codex: the transcripts its
// process holds open; each, sub-threads included, records the main `session_id`.
// Cursor: the chat store its process holds open, ~/.cursor/chats/<hash>/<chat id>/store.db.
async function lookup({ address, kind }) {
  const pid = JSON.parse((await hc(["get", address, "--json"])).stdout)?.foreground?.pid;
  if (!pid) return null;
  if (kind === "claude") return JSON.parse((await readTextFile(`${home()}/.claude/sessions/${pid}.json`)) ?? "null")?.sessionId ?? null;
  const open = await run("lsof", ["-p", String(pid), "-Fn"]);
  if (kind === "cursor") return open.match(/\/\.cursor\/chats\/[^/]+\/([^/]+)\/store\.db/)?.[1] ?? null;
  const file = open.split("\n").find((l) => /\/rollout-[^/]*\.jsonl$/.test(l))?.slice(1);
  if (!file) return null;
  return (await run("grep", ["-m1", "-o", '"session_id":"[^"]*"', file])).match(/"session_id":"([^"]+)"/)?.[1] ?? null;
}

/** The conversation id of the agent at {address, kind}, or null. */
export async function conversationId(target) {
  try {
    return await lookup(target);
  } catch {
    return null;
  }
}
