// Finds and searches the transcripts of open Claude Code, Codex and Cursor terminals on
// this machine. Herdr's calls come in as `io` ({ exec, session }), so tests can run this
// on sample files in a temporary folder.

import { listRows } from "./search.js";

/** About how many characters a snippet shows after the match. */
export const SNIPPET_CHARS = 70;

/** "claude", "codex", "cursor", or null for other agents. */
export function agentKind(a) {
  const k = `${a.program?.key ?? ""} ${a.app ?? ""}`.toLowerCase();
  return k.includes("claude") ? "claude" : k.includes("codex") ? "codex" : k.includes("cursor") ? "cursor" : null;
}

/** The agent terminals on this machine in tabs that match `query` on no field. */
export function searchTargets(data, query) {
  const matched = new Set(listRows(data, query).filter((r) => r.kind === "ctx").map((r) => r.ctx.id));
  const remote = new Set(data.spaces.filter((w) => w.machine).map((w) => w.id));
  const kept = data.agents.filter((a) => agentKind(a) && !matched.has(a.tab) && !remote.has(a.space));
  return kept.map((a) => ({ tab: a.tab, address: a.address, kind: agentKind(a), cwd: data.panes.find((p) => p.pane === a.pane)?.cwd ?? null }));
}

// A command's output, or "" when it can't run.
async function out(io, cmd, args) {
  try {
    return (await io.exec(cmd, args, { timeout: 15000 })).stdout ?? "";
  } catch {
    return "";
  }
}

/** A terminal's transcript ({ address }), or null. lib/agent_session.py finds it from the
 *  agent's own process (io.session), so two sessions in one folder don't mix up. */
export async function findTranscript(io, t) {
  try {
    return (await io.session(t.address))?.transcript ?? null;
  } catch {
    return null;
  }
}

/** A short piece of `text` around the first word, without JSON escapes. */
export function snippet(text, ws) {
  const i = text.toLowerCase().indexOf(ws[0]);
  const s = text.slice(Math.max(0, i - 20), i + SNIPPET_CHARS).replace(/\\[nrt]/g, " ").replace(/\\"/g, '"');
  return `${i > 20 ? "…" : ""}${s.replace(/\s+/g, " ").trim()}…`;
}

// Prints a snippet around the first word when the user and assistant messages
// in transcript $1 contain every word in $2 (lowercase, space-separated). Claude
// lines carry "userType"; Codex messages are "response_item"s; Cursor lines start
// with their "role". Tool output, injected instructions, reminders and base64 data
// (images, thinking signatures, encrypted reasoning) and Cursor's prompt time are skipped.
const MATCH = `LC_ALL=C grep -E '"userType":|"type":"response_item"|^[{]"role":"(user|assistant)"' -- "$1" |
LC_ALL=C grep -E '"type":"(user|assistant)"|"role":"(user|assistant)"' |
LC_ALL=C grep -v -E '"toolUseResult"|"isMeta":true|# AGENTS\\.md instructions|<environment_context>|<system-reminder>|<user_info>' |
LC_ALL=C awk -v ws="$2" 'BEGIN { n = split(ws, W, " ") }
{ gsub(/"(data|signature|encrypted_content)":"[^"]*"/, ""); gsub(/<timestamp>[^<]*<\\\/timestamp>/, ""); l = tolower($0); for (i = 1; i <= n; i++) if (!(i in F) && (p = index(l, W[i]))) { F[i] = 1; if (i == 1) S = substr($0, p > 20 ? p - 20 : 1, ${SNIPPET_CHARS} + 20) }
  c = 0; for (i in F) c++; if (c == n) { print S; exit } }'`;

/** Tabs whose terminal's conversation has every word: Map tab id → snippet.
 *  grep and awk read the transcripts, so only one short line per match
 *  reaches Herdr. `cache` keeps transcript paths for one picker. */
export async function searchConversations(io, targets, ws, cache = {}) {
  cache.paths ??= new Map();
  const tabsOf = new Map();
  await Promise.all(
    targets.map(async (t) => {
      if (!cache.paths.has(t.address)) cache.paths.set(t.address, findTranscript(io, t));
      const path = await cache.paths.get(t.address);
      if (!path) cache.paths.delete(t.address); // a starting agent may have one by the next search
      if (path) tabsOf.set(path, [...(tabsOf.get(path) ?? []), t.tab]);
    }),
  );
  const hits = new Map();
  await Promise.all(
    [...tabsOf].map(async ([f, tabs]) => {
      const line = (await out(io, "sh", ["-c", MATCH, "sh", f, ws.join(" ")])).split("\n")[0];
      if (line) for (const tab of tabs) if (!hits.has(tab)) hits.set(tab, snippet(line, ws));
    }),
  );
  return hits;
}
