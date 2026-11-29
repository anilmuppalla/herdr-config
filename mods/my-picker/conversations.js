// Finds and searches the transcripts of open Claude Code and Codex terminals on
// this machine. Herdr's calls come in as `io` ({ exec, hc, readTextFile, home }),
// so tests can run this on sample files in a temporary folder.

import { listRows } from "./search.js";

/** Only Codex transcripts modified in this many days are looked through. */
export const CODEX_DAYS = 7;
/** About how many characters a snippet shows after the match. */
export const SNIPPET_CHARS = 70;

/** "claude", "codex", or null for other agents. */
export function agentKind(a) {
  const k = `${a.program?.key ?? ""} ${a.app ?? ""}`.toLowerCase();
  return k.includes("claude") ? "claude" : k.includes("codex") ? "codex" : null;
}

/** The Claude and Codex terminals on this machine in tabs that match `query` on no field. */
export function searchTargets(data, query) {
  const matched = new Set(listRows(data, query).filter((r) => r.kind === "ctx").map((r) => r.ctx.id));
  const remote = new Set(data.spaces.filter((w) => w.machine).map((w) => w.id));
  const kept = data.agents.filter((a) => agentKind(a) && !matched.has(a.tab) && !remote.has(a.space));
  return kept.map((a) => ({ tab: a.tab, address: a.address, kind: agentKind(a), cwd: data.panes.find((p) => p.pane === a.pane)?.cwd ?? null }));
}

/** Claude Code's folder under ~/.claude/projects for a working folder. */
export const projectDir = (cwd) => cwd.replace(/[^a-zA-Z0-9]/g, "-");

// A command's output, or "" when it can't run.
async function out(io, cmd, args) {
  try {
    return (await io.exec(cmd, args, { timeout: 15000 })).stdout ?? "";
  } catch {
    return "";
  }
}
const lines = (s) => s.split("\n").filter(Boolean);

/** A terminal's transcript ({ address, kind, cwd }), or null. Claude: through
 *  its process's ~/.claude/sessions/<pid>.json; without one (and for Codex),
 *  the most recently modified transcript started in the terminal's folder. */
export async function findTranscript(io, t, cache = {}) {
  const home = io.home();
  if (t.kind === "claude") {
    try {
      const pid = JSON.parse((await io.hc(["get", t.address, "--json"])).stdout)?.foreground?.pid;
      const s = pid ? JSON.parse((await io.readTextFile(`${home}/.claude/sessions/${pid}.json`)) ?? "null") : null;
      if (s?.sessionId) return `${home}/.claude/projects/${projectDir(s.cwd ?? t.cwd ?? "")}/${s.sessionId}.jsonl`;
    } catch {}
    if (!t.cwd) return null;
    const dir = `${home}/.claude/projects/${projectDir(t.cwd)}`;
    const name = lines(await out(io, "ls", ["-t", dir])).find((n) => n.endsWith(".jsonl"));
    return name ? `${dir}/${name}` : null;
  }
  if (!t.cwd) return null;
  cache.codex ??= codexIndex(io, home);
  return (await cache.codex).find((x) => x.cwd === t.cwd)?.file ?? null;
}

// Recent Codex transcripts, newest first, each with the folder in its first "cwd".
async function codexIndex(io, home) {
  const find = [`${home}/.codex/sessions`, "-name", "rollout-*.jsonl", "-mtime", `-${CODEX_DAYS}`, "-exec", "ls", "-t", "{}", "+"];
  const files = lines(await out(io, "find", find));
  if (!files.length) return [];
  const cwds = new Map();
  for (const l of lines(await out(io, "grep", ["-m1", "-o", "-H", '"cwd":"[^"]*"', ...files]))) {
    const at = l.indexOf(':"cwd":"');
    if (at > 0 && !cwds.has(l.slice(0, at))) cwds.set(l.slice(0, at), l.slice(at + 8, -1));
  }
  return files.map((file) => ({ file, cwd: cwds.get(file) }));
}

/** A short piece of `text` around the first word, without JSON escapes. */
export function snippet(text, ws) {
  const i = text.toLowerCase().indexOf(ws[0]);
  const s = text.slice(Math.max(0, i - 20), i + SNIPPET_CHARS).replace(/\\[nrt]/g, " ").replace(/\\"/g, '"');
  return `${i > 20 ? "…" : ""}${s.replace(/\s+/g, " ").trim()}…`;
}

// Prints a snippet around the first word when the user and assistant messages
// in transcript $1 contain every word in $2 (lowercase, space-separated). Claude
// lines carry "userType"; Codex messages are "response_item"s. Tool output,
// injected instructions, reminders and base64 data (images, thinking
// signatures, encrypted reasoning) are skipped.
const MATCH = `LC_ALL=C grep -E '"userType":|"type":"response_item"' -- "$1" |
LC_ALL=C grep -E '"type":"(user|assistant)"|"role":"(user|assistant)"' |
LC_ALL=C grep -v -E '"toolUseResult"|"isMeta":true|# AGENTS\\.md instructions|<environment_context>|<system-reminder>' |
LC_ALL=C awk -v ws="$2" 'BEGIN { n = split(ws, W, " ") }
{ gsub(/"(data|signature|encrypted_content)":"[^"]*"/, ""); l = tolower($0); for (i = 1; i <= n; i++) if (!(i in F) && (p = index(l, W[i]))) { F[i] = 1; if (i == 1) S = substr($0, p > 20 ? p - 20 : 1, ${SNIPPET_CHARS} + 20) }
  c = 0; for (i in F) c++; if (c == n) { print S; exit } }'`;

/** Tabs whose terminal's conversation has every word: Map tab id → snippet.
 *  grep and awk read the transcripts, so only one short line per match
 *  reaches Herdr. `cache` keeps transcript paths for one picker. */
export async function searchConversations(io, targets, ws, cache = {}) {
  cache.paths ??= new Map();
  const tabsOf = new Map();
  await Promise.all(
    targets.map(async (t) => {
      if (!cache.paths.has(t.address)) cache.paths.set(t.address, findTranscript(io, t, cache));
      const path = await cache.paths.get(t.address);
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
