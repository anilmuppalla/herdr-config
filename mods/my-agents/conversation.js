// Finds a Claude Code, Codex or Cursor agent terminal's conversation id on this machine
// through lib/agent_session.py, which reads it from the agent's own process, never by folder:
// two sessions in one folder must not mix up.

import { exec, appHome } from "herdr";

/** "claude", "codex", "cursor", or null for other agents. Same test as my-picker (mods can't import each other). */
export function agentKind(a) {
  const k = `${a.program?.key ?? ""} ${a.app ?? ""} ${a.agent ?? ""}`.toLowerCase();
  return k.includes("claude") ? "claude" : k.includes("codex") ? "codex" : k.includes("cursor") ? "cursor" : null;
}

/** The conversation id of the agent at {address}, or null. */
export async function conversationId({ address }) {
  try {
    const r = await exec("python3", ["-I", `${appHome()}/lib/agent_session.py`, address], { timeout: 15000 });
    return JSON.parse(r.stdout)?.[address]?.id ?? null;
  } catch {
    return null;
  }
}
