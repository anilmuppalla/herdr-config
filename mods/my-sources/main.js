// Sources in the active space: Claude artifacts its agents published (recorded by
// ~/.claude/hooks/herdr-metadata.py in ~/.cache/herdr-claude/spaces/<space id>.json),
// then any link in your messages or the agents' replies (GitHub PRs are in the PRs panel).
// Links are remembered per space, so one stays listed after its agent exits or its
// conversation is cleared.
import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, Scrollbar } from "gpui-base";
import { spaces, agents, exec, theme, appHome, home, readTextFile, layout, window } from "herdr";

const SCAN = `${appHome()}/mods/my-sources/scan.py`;
const PUBLISHED_DIR = `${home()}/.cache/herdr-claude/spaces`;
const LOAD_EVERY = 5000;
const SCAN_EVERY = 10000;
// What a link reads as when the conversation gave it no name: [pattern, icon, name from its match].
// An icon is an svg in this folder, or a path under icons/ (Herdr's app icons).
const KINDS = [
  [/^https:\/\/claude\.ai\/(code\/)?artifact\//, "icons/claude.svg", () => "Claude artifact"],
  [/^https:\/\/docs\.google\.com\/document\//, "file-text", () => "Google Doc"],
  [/^https:\/\/docs\.google\.com\/spreadsheets\//, "sheet", () => "Google Sheet"],
  [/^https:\/\/docs\.google\.com\/presentation\//, "presentation", () => "Google Slides"],
  [/^https:\/\/docs\.google\.com\/forms\//, "file-text", () => "Google Form"],
  [/^https:\/\/[\w-]+\.slack\.com\/archives\/\w+\/p\d+/, "message", () => "Slack message"],
  [/^https:\/\/[\w-]+\.slack\.com\/archives\//, "message", () => "Slack channel"],
  [/^https:\/\/linear\.app\/[\w-]+\/issue\/([\w-]+)(?:\/([\w-]+))?/, "issue", (m) => [m[1], words(m[2] ?? "")].filter(Boolean).join(" ")],
  [/^https:\/\/github\.com\/[\w.-]+\/([\w.-]+)\/(?:blob|tree)\/[^/]+\/(?:.*\/)?([^/?]+)/, "icons/gh.svg", (m) => `${m[2]} · ${m[1]}`],
  [/^https:\/\/github\.com\/[\w.-]+\/([\w.-]+)\/issues\/(\d+)/, "icons/gh.svg", (m) => `${m[1]} issue #${m[2]}`],
  [/^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/?$/, "icons/gh.svg", (m) => m[1]],
  [/^https:\/\/github\.com\//, "icons/gh.svg", null],
  [/^https:\/\/app\.datadoghq\.com\/monitors\/(\d+)/, "activity", (m) => `Datadog monitor ${m[1]}`],
  [/^https:\/\/app\.datadoghq\.com\/dashboard\/[\w-]+\/([\w-]+)/, "activity", (m) => `${words(m[1])} dashboard`],
  [/^https:\/\/suno\.com\/s\//, "music", () => "Suno song"],
];

const load = (key) => { try { return JSON.parse(localStorage.getItem(key) ?? "{}"); } catch { return {}; } };
const save = (key, value) => { try { localStorage.setItem(key, JSON.stringify(value)); } catch {} };
const host = (url) => { try { return new URL(url).host.replace(/^www\./, ""); } catch { return url; } };
// "codex-app-vs-codex-cli" -> "Codex app vs codex cli"
const words = (slug) => { const s = decodeURIComponent(slug).replace(/\.\w{2,5}$/, "").replace(/[-_+]+/g, " ").trim(); return s && s[0].toUpperCase() + s.slice(1); };

// A known kind of page by its kind; anything else by the last part of its path when that
// reads as words, else by its host (an id like "c64180d24f598e54" tells you nothing).
function label(url) {
  for (const [re, , name] of KINDS) { const m = name && re.exec(url); if (m) return name(m); }
  try {
    const last = new URL(url).pathname.split("/").filter(Boolean).pop() ?? "";
    const id = /^[A-Za-z0-9]+$/.test(last) && /\d/.test(last);
    return (!id && words(last)) || host(url);
  } catch { return url; }
}
const iconFor = (url) => KINDS.find(([re]) => re.test(url))?.[1] ?? "globe";
const PUBLISHED_ICON = { doc: "file-text", page: "app-window" };
// A theme-tinted icon: svgs inherit the text color, so app icons and Lucide icons match.
const icon = (name, size, color) => svg(name.startsWith("icons/") ? name : `mods/my-sources/${name}.svg`).size(size).flex_none().text_color(color);

// The copy stays alive, timers and all, while the right panel is closed or shows another
// tab, so conversations are scanned only while Sources is on screen.
function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) { const found = find(child, id); if (found) return found; }
  return null;
}
function onScreen() {
  if (window()?.visible === false) return false;
  const body = find(layout(), "panel-body");
  return !body || (!body.hidden && body.active === "sources");
}

// An agent reads as its tab's name, or its own title when the tab only has a number.
const agentName = (a) => (!/^\d+$/.test(a.tab_name ?? "") && a.tab_name) || a.title || a.address;

function ago(ms) {
  const m = Math.round((Date.now() - ms) / 60000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  if (m < 1440) return `${Math.round(m / 60)}h ago`;
  return `${Math.round(m / 1440)}d ago`;
}

export default class Sources extends View {
  init(_props, cx) {
    this.published = {}; // space id -> [{ url, name, kind?, agent?, at? }], oldest first
    this.referenced = load("referenced"); // space id -> { url: { name, agent } }, oldest first
    this.loadPublished(cx);
    this.refresh(cx);
    cx.timer.every(LOAD_EVERY, (cx) => this.loadPublished(cx));
    cx.timer.every(SCAN_EVERY, (cx) => this.refresh(cx));
  }

  // Every local space's file, so a link here can show the name it was published under elsewhere.
  loadPublished(cx) {
    cx.spawn(async (cx) => {
      const next = {};
      for (const s of spaces().filter((s) => !s.machine)) {
        try {
          const text = await readTextFile(`${PUBLISHED_DIR}/${s.id}.json`);
          if (text) next[s.id] = JSON.parse(text);
        } catch {} // a half-written or unreadable file: keep none until the next look
      }
      if (JSON.stringify(next) === JSON.stringify(this.published)) return;
      this.published = next;
      cx.notify();
    });
  }

  refresh(cx) {
    const space = spaces().find((s) => s.active);
    if (!onScreen()) { this.visible = false; return; } // scan again as soon as it shows
    if (!space || this.scanning) return;
    this.scanned = space.id;
    const list = agents().filter((a) => a.space === space.id && a.app === "claude-code" && !a.address.includes("/"));
    if (!list.length) return;
    const names = new Map(list.map((a) => [a.address, agentName(a)]));
    this.scanning = true;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("python3", ["-I", SCAN, ...list.map((a) => a.address)], { timeout: 20000 });
        if (r.code === 0) this.merge(space.id, JSON.parse(r.stdout).referenced ?? [], names);
      } catch {} // a failed scan shows what was found before; the next one retries
      finally { this.scanning = false; cx.notify(); }
    });
  }

  // The scan picks the best name its conversations give a link, so a new name replaces the old one.
  merge(space, found, names) {
    const known = (this.referenced[space] ??= {});
    let changed = false;
    for (const { url, name, terminal } of found) {
      const old = known[url];
      if (old && (!name || name === old.name)) continue;
      known[url] = { name: name ?? null, agent: old?.agent ?? names.get(terminal) ?? terminal };
      changed = true;
    }
    if (changed) save("referenced", this.referenced);
  }

  row(url, a, t, linked) {
    const kind = a.kind === "doc" ? "Doc" : a.kind === "page" ? "Page" : null;
    const meta = [linked ? host(url) : kind, a.agent, a.at ? ago(a.at) : null].filter(Boolean);
    const glyph = linked ? iconFor(url) : PUBLISHED_ICON[a.kind] ?? "icons/claude.svg";
    return h_flex().id(`source-${url}`).h(44).flex_none().px(10).gap(10).items_center().cursor_pointer()
      .hover((s) => s.bg(t.hover)).tooltip(url)
      .on_click(() => { exec("open", [url]).catch(() => {}); })
      .child(div().flex_none().size(26).rounded(6).bg(t.raised).flex().items_center().justify_center()
        .child(icon(glyph, 14, t.muted)))
      .child(v_flex().flex_1().min_w(0).gap(1)
        .child(div().min_w(0).truncate().child(a.name || label(url)))
        // Entries recorded before the hook saved kind, agent and time have no second line.
        .when(meta.length > 0, (el) => el.child(div().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(meta.join(" · ")))));
  }

  // One card per section, like the Schedules panel: a header with its icon and count, then its rows.
  section(key, title, glyph, entries, t, linked) {
    if (!entries.length) return [];
    return [v_flex().id(`sources-${key}`).flex_none().rounded(9).overflow_hidden().border_1().border_color(t.border).bg(t.surface)
      .child(h_flex().h(34).px(10).gap(8).items_center().bg(t.raised).border_b(1).border_color(t.border)
        .child(icon(glyph, 15, t.foreground))
        .child(div().flex_1().font_semibold().child(title))
        .child(div().px(6).rounded(4).bg(t.background).text_size(11).text_color(t.muted).child(String(entries.length))))
      .child(v_flex().py(2).children(entries.map(([url, a]) => this.row(url, a, t, linked))))];
  }

  render(cx) {
    const t = theme(), space = spaces().find((s) => s.active);
    const visible = onScreen();
    if (space && visible && (space.id !== this.scanned || !this.visible)) this.refresh(cx);
    this.visible = visible;
    const nameOf = new Map(Object.values(this.published).flat().map((a) => [a.url, a.name]));
    // Newest first: both lists are stored in the order the sources appeared.
    const published = (this.published[space?.id] ?? []).map((a) => [a.url, a]).reverse();
    const mine = new Set(published.map(([url]) => url));
    // A link to an artifact published in another space shows the name it was published under.
    const linked = Object.entries(this.referenced[space?.id] ?? {}).reverse()
      .filter(([url]) => !mine.has(url))
      .map(([url, a]) => [url, { ...a, name: nameOf.get(url) || a.name }]);
    const count = published.length + linked.length;
    return v_flex().id("sources").size_full().min_h(0).rounded(10).overflow_hidden().bg(t.background).border_1().border_color(t.border)
      .text_color(t.foreground).text_size(13)
      .child(h_flex().h(42).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().font_semibold().child("Sources"))
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.dim).child(space?.name ?? ""))
        .child(div().px(5).py(1).rounded(4).border_1().border_color(t.border).text_size(10).text_color(t.muted).child(String(count))))
      .child(div().flex_1().min_h(0).relative()
        .child(v_flex().id("sources-list").absolute().inset_0().overflow_y_scroll().p(10).gap(12)
          .children([...this.section("published", "Published", "icons/claude.svg", published, t, false),
            ...this.section("linked", "Linked", "link", linked, t, true)])
          .when(!count, (el) => el.child(div().p(8).text_color(t.dim)
            .child(space?.machine ? "Sources lists spaces on this computer only"
              : this.scanning ? "Reading conversations…" : "No artifacts or links in this space yet"))))
        .child(Scrollbar.vertical("sources-list").absolute().inset_0()));
  }
}
