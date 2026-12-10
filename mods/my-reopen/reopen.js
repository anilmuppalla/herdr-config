// What a closed tab needs to come back, and the command that brings it back.
// No Herdr calls here, so tests can run it on plain data.

/** How many closed tabs are kept. */
export const KEEP = 20;

/** "claude", "codex", "cursor", or null for other agents. Same test as my-agents (mods can't import each other). */
export function agentKind(a) {
  const k = `${a.program?.key ?? ""} ${a.app ?? ""} ${a.agent ?? ""}`.toLowerCase();
  return k.includes("claude") ? "claude" : k.includes("codex") ? "codex" : k.includes("cursor") ? "cursor" : null;
}

/** How each agent resumes a session. Codex runs with --no-daemon so it stays in its terminal. */
const RESUME = {
  claude: (id) => ["claude", "--resume", id],
  codex: (id) => ["codex", "--no-daemon", "resume", id],
  cursor: (id) => ["cursor-agent", "--resume", id],
};

/** Which agent wrote a transcript, from where it is; null when there is no path. */
const transcriptKind = (path) =>
  !path ? null : path.includes("/rollout-") ? "codex" : path.includes("/agent-transcripts/") ? "cursor" : "claude";

/** Terminal address -> { kind, id }, for terminals running Claude, Codex or Cursor now. The id
 *  comes from the `claude.session` label that ~/.claude/hooks/herdr-session-label.py sets for
 *  all three agents, with `claude.transcript`. A label another agent left (the new one's hook
 *  hasn't run yet) is skipped, so one agent never gets another's session id. */
export function agentSessions(agents, terminals) {
  const kinds = new Map(agents.map((a) => [a.address, agentKind(a)]).filter(([, kind]) => kind));
  const out = {};
  for (const t of terminals) {
    const id = t.labels?.["claude.session"], kind = kinds.get(t.address);
    const wrote = transcriptKind(t.labels?.["claude.transcript"]);
    if (kind && id && (!wrote || wrote === kind)) out[t.address] = { kind, id };
  }
  return out;
}

/** This machine's tabs with a terminal, by id: { space, spaceLabel, spaceName, name, folder,
 *  session, agent }. spaceLabel is the space's shown name; the other names are null unless
 *  someone gave one. `session` and `agent` (its kind) are the first agent pane's, and `folder`
 *  that pane's (else the first pane's). */
export function snapshot(spaces, panes, sessions) {
  const tabs = {};
  for (const s of spaces) {
    if (s.machine) continue;
    for (const t of s.tabs) {
      const ps = panes.filter((p) => p.tab === t.id && p.terminal);
      if (!ps.length) continue;
      const c = ps.find((p) => sessions[p.terminal]);
      tabs[t.id] = {
        space: s.id,
        spaceLabel: s.name,
        spaceName: s.named ? s.name : null,
        name: t.named ? t.name : null,
        folder: (c ?? ps[0]).cwd ?? (s.folder || null),
        session: c ? sessions[c.terminal].id : null,
        agent: c ? sessions[c.terminal].kind : null,
      };
    }
  }
  return tabs;
}

/** The tabs in `prev` that are no longer in any space. A tab that only lost its
 *  terminals (a mod pane is left) is still open. */
export const closedTabs = (prev, spaces) => {
  const open = new Set(spaces.flatMap((s) => s.tabs.map((t) => t.id)));
  return Object.keys(prev).filter((id) => !open.has(id)).map((id) => prev[id]);
};

/** [command, args] that reopens `e`: a tab in its space, else in a space on this machine with
 *  the same name (one an earlier reopen made), else in a new space. */
export function reopenCommand(e, spaces) {
  const args = {};
  if (e.folder) args.folder = e.folder;
  // Entries saved before `agent` was recorded were all Claude.
  if (e.session) args.argv = (RESUME[e.agent ?? "claude"] ?? RESUME.claude)(e.session);
  const into = spaces.find((s) => s.id === e.space) ?? spaces.find((s) => !s.machine && s.name === e.spaceLabel);
  if (into) {
    if (e.name) args.name = e.name;
    return ["tab.new", { ...args, space: into.id }];
  }
  if (e.spaceName) args.name = e.spaceName;
  if (e.name) args.tab = e.name;
  return ["space.new", args];
}
