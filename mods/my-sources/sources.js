// Pure data normalization, deduplication, enrichment, categorization and grouping
// for the Sources panel. Kept free of GPUI/Herdr imports so it can be unit-tested.

export const CATEGORIES = [
  { id: "published", label: "Published", icon: "icons/claude.svg", color: "ansi5", defaultLimit: 6 },
  { id: "docs", label: "Docs", icon: "file-text", color: "ansi4", defaultLimit: 8 },
  { id: "work", label: "Work", icon: "activity", color: "ansi3", defaultLimit: 8 },
  { id: "threads", label: "Slack", icon: "message", color: "ansi6", defaultLimit: 5 },
  { id: "code", label: "Code", icon: "icons/gh.svg", color: "ansi2", defaultLimit: 8, collapseOver: 5 },
  { id: "web", label: "Web", icon: "globe", color: "muted", defaultLimit: 6 },
];

export const CATEGORY_BY_ID = Object.fromEntries(CATEGORIES.map((c) => [c.id, c]));

const ACRONYMS = new Set([
  "AI", "API", "AWS", "C4", "CD", "CI", "DB", "DDD", "E2E", "EM", "HM", "HTML",
  "ID", "LLM", "M1", "M2", "M3", "MCP", "NYC", "OKR", "PR", "PRD", "Q1", "Q2",
  "Q3", "Q4", "README", "RFC", "SDK", "SQL", "UI", "URL", "UX",
]);

const JUNK_EXACT = new Set([
  "artifact", "untitled", "untitled doc", "untitled page", "here", "link",
  "this", "that", "url", "open", "open it", "open the tab", "open the preview",
  "preview", "click here", "source", "docs", "doc", "page", "view", "notebook",
  "your copy", "my copy", "copy", "announcement", "this doc", "that doc",
  "the doc", "this page", "the page", "debrief page", "roadmap doc",
]);

const STATUS_KV = /^[A-Za-z][A-Za-z _-]{0,20}:\s*(yes|no|true|false|none|null|n\/a|pending|draft|open|closed)$/i;
const HEX_OR_UUID = /^[0-9a-f]{6,}(-[0-9a-f]{4,})*$/i;
const RAW_HOST_PATH = /^(?:https?:\/\/|[\w.-]+\.(?:com|run|io|dev|org|net|ai|tech|app)\/\S+)/i;
const PROMPT_SENTENCE = /^(?:I want to|I need to|Can you|Could you|Please |Help me|Find me|What |How |Make )/i;
const TERMINAL_ID = /^t[0-9a-f]{2,6}$/i;
const TICKET_PREFIX = /^[a-z]{2,6}-\d+$/i;

const NOISY_HOSTS = /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0)(?::\d+)?$|^(?:api|auth|mcp|wisdom-api|studio-api-[\w-]+|suno-pass)\./i;

export function hostOf(url) {
  try {
    return new URL(url).host.replace(/^www\./, "");
  } catch {
    return url;
  }
}

export function cleanUrl(url) {
  if (!url) return "";
  try {
    const u = new URL(url.trim());
    u.hash = "";
    for (const k of ["source", "utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"]) {
      u.searchParams.delete(k);
    }
    return u.toString().replace(/\/$/, "");
  } catch {
    return String(url).split("#")[0].replace(/[.,;:!?*_~]+$/, "");
  }
}

// Canonical dedup key so multiple URL variants of the same resource collapse into one row.
export function canonicalKey(url) {
  const raw = String(url ?? "").split("#")[0].replace(/[.,;:!?*_~]+$/, "");
  let m;
  if ((m = /^https:\/\/claude\.ai\/(?:code\/)?artifact\/([A-Za-z0-9_-]+)/.exec(raw))) {
    return `artifact:${m[1]}`;
  }
  if ((m = /^https:\/\/docs\.google\.com\/(document|spreadsheets|presentation|forms)\/d\/([\w-]+)/.exec(raw))) {
    return `gdocs:${m[1]}:${m[2]}`;
  }
  if ((m = /^https:\/\/drive\.google\.com\/file\/d\/([\w-]+)/.exec(raw))) {
    return `gdrive:${m[1]}`;
  }
  if ((m = /^https:\/\/(?:app\.notion\.com|www\.notion\.so|notion\.so)\/.*([0-9a-f]{32})(?:[/?#]|$)/i.exec(raw))) {
    return `notion:${m[1].toLowerCase()}`;
  }
  if ((m = /^https:\/\/linear\.app\/[\w-]+\/issue\/([A-Za-z]+-\d+)/.exec(raw))) {
    return `linear:${m[1].toUpperCase()}`;
  }
  if ((m = /^https:\/\/app\.hex\.tech\/[^/]+\/(?:code-app|code|hex|app)\/(?:[^/?#]*-)?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9A-Za-z]{16,})/i.exec(raw))) {
    return `hex:${m[1].toLowerCase()}`;
  }
  if ((m = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/(?:blob|tree)\/[^/]+\/([^?#]+)/.exec(raw))) {
    return `gh:${m[1].toLowerCase()}/${m[2].toLowerCase()}/${m[3].replace(/\/$/, "")}`;
  }
  if ((m = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/issues\/(\d+)/.exec(raw))) {
    return `gh-issue:${m[1].toLowerCase()}/${m[2].toLowerCase()}#${m[3]}`;
  }
  if ((m = /^https:\/\/app\.datadoghq\.com\/dashboard\/([\w-]+)/.exec(raw))) {
    return `dd-dash:${m[1]}`;
  }
  if ((m = /^https:\/\/app\.datadoghq\.com\/monitors\/(\d+)/.exec(raw))) {
    return `dd-mon:${m[1]}`;
  }
  if (raw.startsWith("https://app.datadoghq.com/metric/")) {
    try {
      const u = new URL(raw);
      const metric = u.searchParams.get("exp_metric") || u.searchParams.get("metric") || "";
      const group = u.searchParams.get("exp_group") || "";
      const scope = u.searchParams.get("exp_scope") || "";
      if (metric) return `dd-metric:${metric}|${group}|${scope}`;
    } catch {}
  }
  if ((m = /^https:\/\/([\w-]+)\.slack\.com\/archives\/(\w+)(?:\/(p\d+))?/.exec(raw))) {
    return `slack:${m[1]}:${m[2]}:${m[3] ?? ""}`;
  }
  return cleanUrl(raw);
}

export function isSlugName(name) {
  if (!name) return false;
  return /^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(name.trim());
}

export function humanizeSlug(slug) {
  if (!slug) return "";
  let s = slug;
  try { s = decodeURIComponent(s); } catch {}
  s = s.replace(/\.\w{2,5}$/, "").trim();
  if (!s) return "";
  // Preserve ticket prefixes like "ope-43-review" -> "OPE-43 review"
  const parts = s.split(/[-_+]+/).filter(Boolean);
  if (!parts.length) return "";
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    const next = parts[i + 1];
    // Combine "ope" + "43" into "OPE-43" when at start and looks like a Linear key
    if (i === 0 && /^[a-z]{2,5}$/i.test(p) && next && /^\d{1,5}$/.test(next)) {
      out.push(`${p.toUpperCase()}-${next}`);
      i++;
      continue;
    }
    const upper = p.toUpperCase();
    if (ACRONYMS.has(upper)) {
      out.push(upper);
    } else if (i === 0) {
      out.push(p[0].toUpperCase() + p.slice(1));
    } else {
      out.push(p);
    }
  }
  return out.join(" ");
}

export function isJunkName(raw) {
  if (!raw || typeof raw !== "string") return true;
  const s = raw.trim();
  if (!s || s.length < 2) return true;
  if (JUNK_EXACT.has(s.toLowerCase())) return true;
  if (STATUS_KV.test(s)) return true;
  if (HEX_OR_UUID.test(s)) return true;
  if (RAW_HOST_PATH.test(s)) return true;
  if (/^\d+$/.test(s)) return true;
  if (s.length > 75 && PROMPT_SENTENCE.test(s)) return true;
  return false;
}

export function cleanAgent(agent, liveByAddress) {
  if (!agent) return null;
  const s = String(agent).trim();
  if (!s) return null;
  if (TERMINAL_ID.test(s)) {
    const live = liveByAddress?.get(s);
    if (live) return live;
    return null;
  }
  if (/^https?:\/\//i.test(s)) return null;
  if (s.toLowerCase() === "claude code") return null;
  return s;
}

function shortId(id) {
  if (!id || id.length <= 6) return id ?? "";
  return `…${id.slice(-5)}`;
}

function formatShortDate(ms) {
  if (!ms || !Number.isFinite(ms)) return null;
  const d = new Date(ms);
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${months[d.getMonth()]} ${d.getDate()}`;
}

export function ago(ms, now = Date.now()) {
  if (!ms || !Number.isFinite(ms)) return null;
  const diff = Math.max(0, now - ms);
  const m = Math.round(diff / 60000);
  if (m < 1) return "now";
  if (m < 60) return `${m}m`;
  if (m < 1440) return `${Math.round(m / 60)}h`;
  const days = Math.round(m / 1440);
  if (days < 30) return `${days}d`;
  return formatShortDate(ms);
}

function snippetAddsValue(snippet, title) {
  if (!snippet) return false;
  if (!title) return true;
  const s = snippet.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const t = title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  if (!s || s === t) return false;
  // If the snippet is mostly just the title repeated (with a short prefix/suffix), skip it.
  if (t.length >= 16 && s.includes(t) && s.length - t.length < 18) return false;
  return true;
}

// Classify a URL and synthesize a clear title, subtitle, badge, icon, color and category.
export function describeSource(url, raw, opts = {}) {
  const { isPublished = false, kind = null, description = null, snippet = null, agent = null, at = null, terminal = null } = opts;
  const host = hostOf(url);
  const cleanRaw = isJunkName(raw) ? null : raw.trim();
  const noisy = !isPublished && NOISY_HOSTS.test(host);

  let category = isPublished ? "published" : "web";
  let subkind = null;
  let badge = "Web";
  let icon = "globe";
  let color = "muted";
  let title = cleanRaw;
  let untitled = false;
  let subtitle = null;
  let derivedAt = at;

  let m;

  // 1. Claude Artifacts
  if ((m = /^https:\/\/claude\.ai\/(?:code\/)?artifact\/([A-Za-z0-9_-]+)/.exec(url))) {
    const id = m[1];
    category = isPublished ? "published" : "docs";
    const isDoc = kind === "doc";
    badge = isDoc ? "Doc" : isPublished ? "Page" : "Artifact";
    icon = isDoc ? "file-text" : isPublished ? "app-window" : "icons/claude.svg";
    color = "ansi5";
    if (title && isSlugName(title)) title = humanizeSlug(title);
    if (!title) {
      title = isDoc ? `Untitled doc (${shortId(id)})` : `Untitled artifact (${shortId(id)})`;
      untitled = true;
    }
    const detail = description || (snippetAddsValue(snippet, title) ? snippet : null);
    subtitle = detail;
  }
  // 2. Riff Pages & Apps (Suno internal)
  else if ((m = /^https:\/\/pages\.riff\.suno\.run\/pages\/([^/]+)\/([^/?#]+)/.exec(url))) {
    category = "docs";
    badge = "Riff Page";
    icon = "book-open";
    color = "ansi5";
    title = title || humanizeSlug(m[2]);
    subtitle = `by ${m[1]}`;
  } else if ((m = /^https:\/\/riff\.suno\.run\/apps\/([^/?#]+)/.exec(url))) {
    category = "docs";
    badge = "Riff App";
    icon = "app-window";
    color = "ansi5";
    title = title || humanizeSlug(m[1]);
    subtitle = `riff.suno.run/apps/${m[1]}`;
  }
  // 3. Google Workspace & Drive
  else if ((m = /^https:\/\/docs\.google\.com\/(document|spreadsheets|presentation|forms)\/d\/([\w-]+)/.exec(url))) {
    category = "docs";
    const map = {
      document: { badge: "Google Doc", icon: "file-text", color: "ansi4" },
      spreadsheets: { badge: "Sheet", icon: "sheet", color: "ansi2" },
      presentation: { badge: "Slides", icon: "presentation", color: "ansi3" },
      forms: { badge: "Form", icon: "file-text", color: "ansi5" },
    };
    const info = map[m[1]];
    badge = info.badge;
    icon = info.icon;
    color = info.color;
    if (!title) {
      title = `Untitled ${info.badge} (${shortId(m[2])})`;
      untitled = true;
    }
    subtitle = snippetAddsValue(snippet, title) ? snippet : null;
  } else if ((m = /^https:\/\/drive\.google\.com\/file\/d\/([\w-]+)/.exec(url))) {
    category = "docs";
    badge = "Drive";
    icon = "file-text";
    color = "ansi4";
    if (!title) {
      title = `Drive file (${shortId(m[1])})`;
      untitled = true;
    }
    subtitle = snippetAddsValue(snippet, title) ? snippet : null;
  }
  // 4. Notion
  else if ((m = /^https:\/\/(?:app\.notion\.com|www\.notion\.so|notion\.so)\/(?:p\/)?(?:[\w-]+\/)?([^/?#]+)/.exec(url))) {
    category = "docs";
    badge = "Notion";
    icon = "book-open";
    color = "foreground";
    const seg = m[1];
    const slug = seg.replace(/-?[0-9a-f]{32}$/i, "");
    if (!title) {
      title = slug ? humanizeSlug(slug) : `Notion page (${shortId(seg)})`;
      if (!slug) untitled = true;
    }
    subtitle = snippetAddsValue(snippet, title) ? snippet : null;
  }
  // 5. Linear
  else if ((m = /^https:\/\/linear\.app\/[\w-]+\/issue\/([A-Za-z]+-\d+)(?:\/([^/?#]+))?/.exec(url))) {
    category = "work";
    badge = "Linear";
    icon = "issue";
    color = "ansi4";
    const key = m[1].toUpperCase();
    const slugTitle = m[2] ? humanizeSlug(m[2]) : "";
    if (!title || title.toUpperCase() === key || TICKET_PREFIX.test(title)) {
      title = slugTitle ? `${key}: ${slugTitle}` : key;
    } else if (!title.toUpperCase().startsWith(key)) {
      title = `${key}: ${title}`;
    }
    subtitle = snippetAddsValue(snippet, title) ? snippet : null;
  }
  // 6. Datadog
  else if ((m = /^https:\/\/app\.datadoghq\.com\/dashboard\/[\w-]+(?:\/([^/?#]+))?/.exec(url))) {
    category = "work";
    badge = "Dashboard";
    icon = "activity";
    color = "ansi5";
    title = title || (m[1] ? `${humanizeSlug(m[1])} dashboard` : "Datadog dashboard");
    subtitle = "Datadog";
  } else if ((m = /^https:\/\/app\.datadoghq\.com\/monitors\/(\d+)/.exec(url))) {
    category = "work";
    badge = "Monitor";
    icon = "activity";
    color = "ansi3";
    title = title || `Datadog monitor #${m[1]}`;
    subtitle = `Monitor #${m[1]}`;
  } else if (url.startsWith("https://app.datadoghq.com/metric/")) {
    category = "work";
    subkind = "metric";
    badge = "Metric";
    icon = "activity";
    color = "ansi3";
    try {
      const u = new URL(url);
      const metric = u.searchParams.get("exp_metric") || u.searchParams.get("metric") || "";
      const group = u.searchParams.get("exp_group") || "";
      const agg = u.searchParams.get("exp_agg") || "";
      title = title || metric || "Datadog metric";
      const parts = [];
      if (metric && metric !== title) parts.push(metric);
      if (group) parts.push(`by ${group}`);
      if (agg && !parts.length) parts.push(agg);
      subtitle = parts.join(" · ") || "Datadog metric";
    } catch {
      title = title || "Datadog metric";
      subtitle = "Datadog";
    }
  }
  // 7. Hex
  else if (host === "app.hex.tech") {
    category = "work";
    badge = "Hex";
    icon = "code";
    color = "ansi3";
    const slugMatch = /\/(?:app|hex)\/([^/?#]+)-[0-9A-Za-z]{16,}\//.exec(url);
    if (!title) {
      title = slugMatch ? humanizeSlug(slugMatch[1]) : "Hex notebook";
      if (!slugMatch) untitled = true;
    }
    subtitle = /\/code(?:-app)?\//.test(url) ? "Hex app" : "Hex notebook";
  }
  // 8. Enterpret & Ashby
  else if (host === "dashboard.enterpret.com") {
    category = "work";
    badge = "Enterpret";
    icon = "activity";
    color = "ansi6";
    const rec = /\/record\/([0-9a-f-]+)/i.exec(url);
    if (!title) {
      title = `Customer feedback (${shortId(rec?.[1])})`;
      untitled = true;
    }
    subtitle = "Enterpret record";
  } else if (host === "app.ashbyhq.com") {
    category = "work";
    badge = "Ashby";
    icon = "file-text";
    color = "ansi4";
    title = title || (/interview-briefing/.test(url) ? "Interview briefing" : "Ashby");
    subtitle = "Ashby";
  }
  // 9. Slack
  else if ((m = /^https:\/\/([\w-]+)\.slack\.com\/archives\/(\w+)(?:\/p(\d+))?/.exec(url))) {
    category = "threads";
    badge = m[3] ? "Thread" : "Channel";
    icon = "message";
    color = "ansi6";
    let msgMs = null;
    if (m[3] && m[3].length >= 10) {
      const sec = Number(m[3].slice(0, 10));
      if (sec > 1500000000 && sec < 2500000000) msgMs = sec * 1000;
    }
    if (!derivedAt && msgMs) derivedAt = msgMs;
    const when = formatShortDate(msgMs);
    if (!title) {
      title = m[3] ? (when ? `Slack thread · ${when}` : "Slack thread") : `Slack channel ${m[2]}`;
      untitled = true;
    }
    subtitle = snippet || (m[3] && when && !title.includes(when) ? `Slack · ${when}` : m[1]);
  }
  // 10. GitHub
  else if ((m = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/(?:blob|tree)\/[^/]+\/([^?#]+)/.exec(url))) {
    category = "code";
    const repo = m[2];
    const fullPath = m[3].replace(/\/$/, "");
    const parts = fullPath.split("/");
    const file = parts.pop() || fullPath;
    const dir = parts.slice(-2).join("/");
    badge = "Code";
    icon = "icons/gh.svg";
    color = "ansi2";
    title = title || file;
    subtitle = dir ? `${repo} · ${dir}/${file}` : `${repo} · ${file}`;
    if (title === file) subtitle = dir ? `${repo} · ${dir}` : repo;
  } else if ((m = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/issues\/(\d+)/.exec(url))) {
    category = "work";
    badge = "GH Issue";
    icon = "icons/gh.svg";
    color = "ansi2";
    title = title ? `${title}` : `${m[2]} #${m[3]}`;
    subtitle = `${m[1]}/${m[2]} #${m[3]}`;
  } else if ((m = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/?$/.exec(url))) {
    category = "code";
    badge = "Repo";
    icon = "icons/gh.svg";
    color = "ansi2";
    title = title || m[1];
    subtitle = "GitHub";
  } else if (host === "github.com") {
    category = "code";
    badge = "GitHub";
    icon = "icons/gh.svg";
    color = "ansi2";
    title = title || fallbackPathTitle(url);
    subtitle = host;
  }
  // 11. Suno songs & prototypes
  else if (/^https:\/\/suno\.com\/s\//.test(url)) {
    category = "web";
    badge = "Suno";
    icon = "music";
    color = "ansi3";
    title = title || "Suno song";
    subtitle = "suno.com";
  } else if (/\.suno\.run$/.test(host)) {
    category = "web";
    badge = "Prototype";
    icon = "app-window";
    color = "ansi5";
    title = title || fallbackPathTitle(url);
    subtitle = host;
  }
  // 12. General Web
  else {
    category = "web";
    badge = "Web";
    icon = "globe";
    color = "muted";
    title = title || fallbackPathTitle(url);
    subtitle = host;
  }

  return {
    key: canonicalKey(url),
    url,
    title,
    untitled,
    subtitle,
    badge,
    category,
    subkind,
    icon,
    color,
    agent,
    terminal,
    at: derivedAt,
    host,
    isPublished,
    description: description || snippet || null,
    noisy,
  };
}

function fallbackPathTitle(url) {
  try {
    const u = new URL(url);
    const segs = u.pathname.split("/").filter(Boolean);
    const last = segs.pop() ?? "";
    const looksLikeId = /^[A-Za-z0-9_-]+$/.test(last) && /\d/.test(last) && last.length > 8;
    const readable = !looksLikeId && humanizeSlug(last);
    return readable || hostOf(url);
  } catch {
    return url;
  }
}

// Pick the better title between two candidates for the same resource.
function pickBetterName(a, b) {
  const ca = isJunkName(a) ? null : a.trim();
  const cb = isJunkName(b) ? null : b.trim();
  if (!ca) return cb;
  if (!cb) return ca;
  // Prefer a real title over a kebab-case filename slug (e.g. "OPE-43 Review" over "ope-43-review")
  if (isSlugName(ca) && !isSlugName(cb)) return cb;
  if (!isSlugName(ca) && isSlugName(cb)) return ca;
  // Prefer a longer descriptive name over a bare ticket key ("OPE-40")
  if (TICKET_PREFIX.test(ca) && !TICKET_PREFIX.test(cb)) return cb;
  if (!TICKET_PREFIX.test(ca) && TICKET_PREFIX.test(cb)) return ca;
  return ca;
}

// Prefer cleaner URLs when collapsing duplicates (e.g. Notion with slug over bare ID,
// Hex /app/.../latest over /code/..., GitHub main over commit SHA).
function urlScore(url) {
  let s = 0;
  if (/^https:\/\/app\.notion\.com\/p\/[^/]+\/[^/]+-[0-9a-f]{32}/i.test(url)) s += 10;
  if (/^https:\/\/linear\.app\/[^/]+\/issue\/[A-Za-z]+-\d+\/[^/]+/.test(url)) s += 10;
  if (/^https:\/\/app\.hex\.tech\/.*\/(?:app|code-app)\/.*\/latest/.test(url)) s += 10;
  if (/^https:\/\/github\.com\/[^/]+\/[^/]+\/(?:blob|tree)\/(?:main|master)\//.test(url)) s += 5;
  if (!url.includes("?")) s += 2;
  if (!url.includes("#")) s += 1;
  return s;
}

/**
 * Build the deduplicated, enriched list of sources for the active space.
 *
 * @param {object} input
 * @param {string} input.spaceId
 * @param {Record<string, Array>} input.allPublished  spaceId -> [{url, name, kind, agent, at, description}]
 * @param {Record<string, object>} input.referenced   url -> {name, agent, terminal?, at?, snippet?}
 * @param {Record<string, object>} input.artifactMeta canonicalKey -> {title, description}
 * @param {Map<string, string>} input.liveByAddress   terminalAddress -> clean tab/agent name
 * @param {Set<string>} input.hidden                  canonical keys hidden by user
 */
export function buildSources({
  spaceId,
  allPublished = {},
  referenced = {},
  artifactMeta = {},
  liveByAddress = new Map(),
  hidden = new Set(),
}) {
  // 1. Build a cross-space + referenced title, description, kind & agent lookup by canonical key
  const bestNameByKey = new Map();
  const bestDescByKey = new Map();
  const bestAgentByKey = new Map();
  const bestKindByKey = new Map();

  for (const list of Object.values(allPublished)) {
    for (const a of list ?? []) {
      const k = canonicalKey(a.url);
      bestNameByKey.set(k, pickBetterName(bestNameByKey.get(k), a.name));
      if (a.description && !bestDescByKey.has(k)) bestDescByKey.set(k, a.description);
      if (a.kind === "doc") bestKindByKey.set(k, "doc");
      const ag = cleanAgent(a.agent, liveByAddress);
      if (ag && !bestAgentByKey.has(k)) bestAgentByKey.set(k, ag);
    }
  }
  for (const [url, a] of Object.entries(referenced ?? {})) {
    const k = canonicalKey(url);
    bestNameByKey.set(k, pickBetterName(bestNameByKey.get(k), a?.name));
    if (a?.snippet && !bestDescByKey.has(k)) bestDescByKey.set(k, a.snippet);
    const ag = cleanAgent(a?.agent, liveByAddress);
    if (ag && !bestAgentByKey.has(k)) bestAgentByKey.set(k, ag);
  }
  for (const [k, meta] of Object.entries(artifactMeta ?? {})) {
    if (meta?.title) bestNameByKey.set(k, pickBetterName(meta.title, bestNameByKey.get(k)));
    if (meta?.description) bestDescByKey.set(k, meta.description);
  }

  // 2. Published entries for this space (newest first, deduplicated by canonical key)
  const publishedMap = new Map();
  const rawPublished = [...(allPublished[spaceId] ?? [])].reverse();
  for (const a of rawPublished) {
    const k = canonicalKey(a.url);
    const prev = publishedMap.get(k);
    const resolvedName = pickBetterName(a.name, bestNameByKey.get(k));
    const resolvedAgent = cleanAgent(a.agent, liveByAddress) || prev?.agent || bestAgentByKey.get(k) || null;
    const resolvedKind = (a.kind === "doc" || prev?.kind === "doc" || bestKindByKey.get(k) === "doc") ? "doc" : (a.kind || prev?.kind || null);
    const resolvedAt = a.at || prev?.at || null;
    const rawDesc = a.description || bestDescByKey.get(k) || prev?.description || null;
    const resolvedDesc = snippetAddsValue(rawDesc, resolvedName) ? rawDesc : null;
    const bestUrl = !prev || urlScore(a.url) >= urlScore(prev.url) ? a.url : prev.url;
    publishedMap.set(k, {
      url: bestUrl.split("#")[0],
      name: resolvedName,
      kind: resolvedKind,
      agent: resolvedAgent,
      at: resolvedAt,
      description: resolvedDesc,
    });
  }

  // 3. Linked entries for this space (newest first, deduplicated by canonical key, excluding published)
  const linkedMap = new Map();
  const rawLinked = Object.entries(referenced ?? {}).reverse();
  for (const [url, a] of rawLinked) {
    const k = canonicalKey(url);
    if (publishedMap.has(k)) continue;
    const prev = linkedMap.get(k);
    const candidateName = pickBetterName(a?.name, bestNameByKey.get(k));
    const mergedName = prev ? pickBetterName(prev.name, candidateName) : candidateName;
    const resolvedAgent = cleanAgent(a?.agent, liveByAddress) || prev?.agent || null;
    const bestUrl = !prev || urlScore(url) > urlScore(prev.url) ? url : prev.url;
    const resolvedAt = Math.max(a?.at || 0, prev?.at || 0) || null;
    const resolvedSnippet = a?.snippet || prev?.snippet || null;
    const resolvedTerminal = a?.terminal || prev?.terminal || null;
    linkedMap.set(k, {
      url: bestUrl,
      name: mergedName,
      agent: resolvedAgent,
      terminal: resolvedTerminal,
      at: resolvedAt,
      snippet: resolvedSnippet,
    });
  }

  const all = [];
  let hiddenCount = 0;
  let noisyCount = 0;

  for (const [k, a] of publishedMap.entries()) {
    if (hidden.has(k)) { hiddenCount++; continue; }
    all.push(describeSource(a.url, a.name, {
      isPublished: true,
      kind: a.kind,
      description: a.description,
      agent: a.agent,
      at: a.at,
    }));
  }
  for (const [k, a] of linkedMap.entries()) {
    if (hidden.has(k)) { hiddenCount++; continue; }
    const item = describeSource(a.url, a.name, {
      isPublished: false,
      snippet: a.snippet,
      agent: a.agent,
      terminal: a.terminal,
      at: a.at,
    });
    if (item.noisy) noisyCount++;
    all.push(item);
  }

  return { items: all, hiddenCount, noisyCount };
}

export function matchesQuery(item, query) {
  const q = (query ?? "").trim().toLowerCase();
  if (!q) return true;
  const terms = q.split(/\s+/).filter(Boolean);
  const hay = [
    item.title,
    item.subtitle,
    item.badge,
    item.agent,
    item.host,
    item.description,
    item.url,
  ].filter(Boolean).join(" ").toLowerCase();
  return terms.every((t) => hay.includes(t));
}

export function groupByChat(items) {
  const map = new Map();
  for (const item of items) {
    const key = item.agent || "Other";
    let g = map.get(key);
    if (!g) {
      g = { key, title: key, items: [], latestAt: 0 };
      map.set(key, g);
    }
    g.items.push(item);
    if (item.at && item.at > g.latestAt) g.latestAt = item.at;
  }
  const groups = [...map.values()];
  // Put named chats first (ordered by recency / appearance), "Other" last.
  groups.sort((a, b) => {
    if (a.key === "Other" && b.key !== "Other") return 1;
    if (b.key === "Other" && a.key !== "Other") return -1;
    return (b.latestAt || 0) - (a.latestAt || 0);
  });
  return groups;
}
