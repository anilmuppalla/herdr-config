// Sources in the active space: Claude artifacts its agents published (recorded by
// ~/.claude/hooks/herdr-metadata.py in ~/.cache/herdr-claude/spaces/<space id>.json),
// plus links from your messages and agents' replies (GitHub PRs are in the PRs panel).
// Sources are deduplicated, categorized, enriched with titles/dates, searchable,
// and browsable by type, by conversation, or chronologically.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, Scrollbar } from "gpui-base";
import { spaces, agents, exec, run, theme, appHome, home, readTextFile, layout, window, checking } from "herdr";
import { CATEGORIES, buildSources, matchesQuery, groupByChat, ago } from "./sources.js";

const SCAN = `${appHome()}/mods/my-sources/scan.py`;
const PUBLISHED_DIR = `${home()}/.cache/herdr-claude/spaces`;
const LOAD_EVERY = 5000;
const SCAN_EVERY = 10000;
const VIEWS = [
  { id: "type", label: "By type" },
  { id: "chat", label: "By chat" },
  { id: "recent", label: "Recent" },
];

const load = (key, fallback = {}) => {
  try { return JSON.parse(localStorage.getItem(key) ?? "null") ?? fallback; } catch { return fallback; }
};
const save = (key, value) => {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch {}
};

// Append alpha hex ("1c", "26", etc.) safely to a #rrggbb or #rrggbbaa color.
function alpha(color, hexAlpha) {
  if (typeof color !== "string" || !color.startsWith("#")) return color;
  const base = color.length === 9 ? color.slice(0, 7) : color;
  return base.length === 7 ? `${base}${hexAlpha}` : color;
}

function iconPath(name) {
  if (name.startsWith("icons/") || name.startsWith("mods/")) return name;
  return `mods/my-sources/${name}.svg`;
}

const icon = (name, size, color) => svg(iconPath(name)).size(size).flex_none().text_color(color);

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) { const found = find(child, id); if (found) return found; }
  return null;
}

// On screen while the side panel is open and this panel's block is shown in it.
export function onScreen() {
  if (window()?.visible === false) return false;
  const root = layout(), body = find(root, "panel-body");
  return !body || (!body.hidden && !find(root, "sources")?.hidden);
}

const agentName = (a) => (!/^\d+$/.test(a.tab_name ?? "") && a.tab_name) || a.title || a.address;

export default class Sources extends View {
  init(_props, cx) {
    this.published = {}; // space id -> [{ url, name, kind?, agent?, at?, description? }]
    this.referenced = load("referenced", {}); // space id -> { url: { name, agent, terminal?, at?, snippet? } }
    this.artifactMeta = load("artifactMeta", {}); // artifact:<id> -> { title, description }
    this.hiddenKeys = new Set(load("hidden", []));
    this.view = load("view", "type");
    if (!VIEWS.some((v) => v.id === this.view)) this.view = "type";
    this.category = null; // null = All, or a CATEGORIES id
    this.query = "";
    this.collapsed = {}; // section key -> boolean (explicit user override)
    this.expandedLimits = {}; // section key -> boolean (show all rows beyond defaultLimit)
    this.showMetrics = false; // Datadog raw metric queries collapsed sub-group inside Work
    this.showNoisy = false; // localhost / API URLs
    this.copiedKey = null;
    this.hoveredRow = null;

    this.input = InputState.new({ placeholder: "Filter by title, domain, or chat…" });
    this.input.on("change", (_e, cx) => {
      this.query = this.input.value();
      cx.notify();
    });

    if (checking()) return;
    this.loadPublished(cx);
    this.refresh(cx);
    cx.timer.every(LOAD_EVERY, (cx) => this.loadPublished(cx));
    cx.timer.every(SCAN_EVERY, (cx) => this.refresh(cx));
  }

  close() {
    try { this.input?.release(); } catch {}
  }

  // Read every local space's published file so links to artifacts published elsewhere get their real names.
  loadPublished(cx) {
    cx.spawn(async (cx) => {
      const next = {};
      for (const s of spaces().filter((s) => !s.machine)) {
        try {
          const text = await readTextFile(`${PUBLISHED_DIR}/${s.id}.json`);
          if (text) next[s.id] = JSON.parse(text);
        } catch {}
      }
      if (JSON.stringify(next) === JSON.stringify(this.published)) return;
      this.published = next;
      cx.notify();
      const active = spaces().find((s) => s.active);
      if (active && this.untitledArtifactIds(active.id).length) this.refresh(cx);
    });
  }

  untitledArtifactIds(spaceId) {
    const out = [];
    for (const a of this.published[spaceId] ?? []) {
      const m = /^https:\/\/claude\.ai\/(?:code\/)?artifact\/([A-Za-z0-9_-]+)/.exec(a.url ?? "");
      if (!m) continue;
      const aid = m[1];
      const key = `artifact:${aid}`;
      const nm = (a.name ?? "").trim().toLowerCase();
      if (nm && nm !== "artifact" && !nm.startsWith("untitled")) continue;
      if (this.artifactMeta[key]?.checked || this.artifactMeta[key]?.title) continue;
      out.push(aid);
    }
    return [...new Set(out)];
  }

  refresh(cx) {
    const space = spaces().find((s) => s.active);
    if (!onScreen()) { this.visible = false; return; }
    if (!space || this.scanning) return;
    this.scanned = space.id;
    const list = agents().filter((a) => a.space === space.id && ["claude-code", "codex", "cursor"].includes(a.app) && !a.address.includes("/"));
    const resolveIds = this.untitledArtifactIds(space.id);
    if (!list.length && !resolveIds.length) return;
    const names = new Map(list.map((a) => [a.address, agentName(a)]));
    const args = ["-I", SCAN, ...list.map((a) => a.address)];
    if (resolveIds.length) args.push("--resolve", ...resolveIds);
    this.scanning = true;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("python3", args, { timeout: 25000 });
        if (r.code === 0) {
          const data = JSON.parse(r.stdout);
          this.merge(space.id, data.referenced ?? [], data.artifacts ?? {}, resolveIds, names);
        }
      } catch {}
      finally { this.scanning = false; cx.notify(); }
    });
  }

  merge(space, found, artifacts, resolvedIds, names) {
    const known = (this.referenced[space] ??= {});
    let refChanged = false;
    for (const { url, name, terminal, at, snippet } of found) {
      const old = known[url];
      const nextName = name || old?.name || null;
      const nextAt = Math.max(at || 0, old?.at || 0) || null;
      const nextSnippet = snippet || old?.snippet || null;
      const nextAgent = old?.agent || names.get(terminal) || terminal;
      const nextTerminal = terminal || old?.terminal || null;
      if (old && old.name === nextName && old.at === nextAt && old.snippet === nextSnippet && old.terminal === nextTerminal) {
        continue;
      }
      known[url] = { name: nextName, agent: nextAgent, terminal: nextTerminal, at: nextAt, snippet: nextSnippet };
      refChanged = true;
    }
    if (refChanged) save("referenced", this.referenced);

    let artChanged = false;
    for (const [aid, meta] of Object.entries(artifacts)) {
      const k = `artifact:${aid}`;
      const old = this.artifactMeta[k] ?? {};
      const title = meta?.title || old.title || null;
      const description = meta?.description || old.description || null;
      if (title !== old.title || description !== old.description || !old.checked) {
        this.artifactMeta[k] = { title, description, checked: true };
        artChanged = true;
      }
    }
    for (const aid of resolvedIds ?? []) {
      const k = `artifact:${aid}`;
      if (!this.artifactMeta[k]?.checked) {
        this.artifactMeta[k] = { ...(this.artifactMeta[k] ?? {}), checked: true };
        artChanged = true;
      }
    }
    if (artChanged) save("artifactMeta", this.artifactMeta);
  }

  copyUrl(item, cx) {
    this.copiedKey = item.key;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await exec("sh", ["-c", 'printf "%s" "$1" | pbcopy', "copy", item.url], { timeout: 3000 });
      } catch {}
      await cx.sleep(1500);
      if (this.copiedKey === item.key) {
        this.copiedKey = null;
        cx.notify();
      }
    });
  }

  hideSource(key, cx) {
    this.hiddenKeys.add(key);
    save("hidden", [...this.hiddenKeys]);
    cx.notify();
  }

  restoreHidden(cx) {
    this.hiddenKeys.clear();
    save("hidden", []);
    cx.notify();
  }

  isCollapsed(sectionKey, defaultCollapsed) {
    if (Object.prototype.hasOwnProperty.call(this.collapsed, sectionKey)) {
      return this.collapsed[sectionKey];
    }
    return defaultCollapsed;
  }

  toggleCollapse(sectionKey, defaultCollapsed, cx) {
    this.collapsed[sectionKey] = !this.isCollapsed(sectionKey, defaultCollapsed);
    cx.notify();
  }

  row(item, t, { prefix, omitAgent = false, liveTabByName, liveTabByAddr }) {
    const rowId = `${prefix}-${item.key}`;
    const accent = t[item.color] ?? t.muted;
    const copied = this.copiedKey === item.key;
    const hovered = this.hoveredRow === rowId;
    const showActions = hovered || copied;
    const when = ago(item.at);
    const liveTab = (item.terminal && liveTabByAddr.get(item.terminal))
      || (item.agent && liveTabByName.get(item.agent))
      || null;

    // Build a clean, non-redundant second line alongside the service badge.
    const metaParts = [];
    if (item.subtitle && item.subtitle !== item.title) metaParts.push(item.subtitle);
    if (!omitAgent && item.agent && item.agent !== item.subtitle) {
      metaParts.push(item.untitled && !metaParts.length ? `From ${item.agent}` : item.agent);
    }
    if (!metaParts.length && item.host) metaParts.push(item.host);
    const metaLine = metaParts.join(" · ");

    const tipParts = [item.title];
    if (item.description && item.description !== item.title) tipParts.push(item.description);
    tipParts.push(item.url);

    return h_flex()
      .id(rowId)
      .min_h(46)
      .flex_none()
      .px(10)
      .py(5)
      .gap(10)
      .items_center()
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_hover((isHover, cx) => {
        if (isHover && this.hoveredRow !== rowId) {
          this.hoveredRow = rowId;
          cx.notify();
        } else if (!isHover && this.hoveredRow === rowId) {
          this.hoveredRow = null;
          cx.notify();
        }
      })
      .tooltip(tipParts.join("\n"))
      .on_click(() => { exec("open", [item.url]).catch(() => {}); })
      // Tinted service icon badge
      .child(
        div()
          .flex_none()
          .size(28)
          .rounded(7)
          .bg(alpha(accent, "1c"))
          .border_1()
          .border_color(alpha(accent, "30"))
          .flex()
          .items_center()
          .justify_center()
          .child(icon(item.icon, 14, accent)),
      )
      // Full-width title on line 1; tinted badge + contextual metadata on line 2
      .child(
        v_flex()
          .flex_1()
          .min_w(0)
          .gap(2)
          .child(
            h_flex()
              .min_w(0)
              .gap(8)
              .items_center()
              .child(
                div()
                  .flex_1()
                  .min_w(0)
                  .truncate()
                  .text_size(12.8)
                  .when(!item.untitled, (el) => el.font_medium().text_color(t.foreground))
                  .when(item.untitled, (el) => el.text_color(t.muted))
                  .child(item.title),
              )
              .when(!showActions && Boolean(when), (el) =>
                el.child(div().flex_none().text_size(10.5).text_color(t.dim).child(when)),
              )
              .when(showActions, (el) =>
                el.child(
                  h_flex()
                    .flex_none()
                    .gap(2)
                    .items_center()
                    .when(Boolean(liveTab), (jEl) =>
                      jEl.child(
                        div()
                          .id(`jump-${rowId}`)
                          .size(20)
                          .rounded(5)
                          .flex()
                          .items_center()
                          .justify_center()
                          .hover((s) => s.bg(t.raised))
                          .tooltip(`Go to tab: ${liveTab.name}`)
                          .on_click((_e, cx) => {
                            cx.stop_propagation();
                            run("tab.select", { id: liveTab.id });
                          })
                          .child(icon("mods/workspace-chrome/terminal.svg", 11.5, t.muted)),
                      ),
                    )
                    .child(
                      div()
                        .id(`copy-${rowId}`)
                        .size(20)
                        .rounded(5)
                        .flex()
                        .items_center()
                        .justify_center()
                        .hover((s) => s.bg(t.raised))
                        .tooltip(copied ? "Copied!" : "Copy link")
                        .on_click((_e, cx) => {
                          cx.stop_propagation();
                          this.copyUrl(item, cx);
                        })
                        .child(icon(copied ? "mods/workspace-chrome/check.svg" : "copy", 11.5, copied ? t.ansi2 : t.muted)),
                    )
                    .child(
                      div()
                        .id(`hide-${rowId}`)
                        .size(20)
                        .rounded(5)
                        .flex()
                        .items_center()
                        .justify_center()
                        .hover((s) => s.bg(t.raised))
                        .tooltip("Hide from Sources")
                        .on_click((_e, cx) => {
                          cx.stop_propagation();
                          this.hideSource(item.key, cx);
                        })
                        .child(icon("mods/workspace-chrome/x.svg", 11, t.dim)),
                    ),
                ),
              ),
          )
          .child(
            h_flex()
              .min_w(0)
              .gap(6)
              .items_center()
              .child(
                div()
                  .flex_none()
                  .px(5)
                  .h(15)
                  .rounded(4)
                  .bg(alpha(accent, "18"))
                  .flex()
                  .items_center()
                  .text_size(9.8)
                  .text_color(accent)
                  .child(item.badge),
              )
              .when(Boolean(metaLine), (el) =>
                el.child(div().flex_1().min_w(0).truncate().text_size(11.3).text_color(t.dim).child(metaLine)),
              ),
          ),
      );
  }

  sectionCard({ key, title, glyph, glyphColor, count, hint, collapsed, onToggle, body, extraAction, t }) {
    return v_flex()
      .id(`section-${key}`)
      .flex_none()
      .rounded(9)
      .overflow_hidden()
      .border_1()
      .border_color(t.border)
      .bg(t.surface)
      .child(
        h_flex()
          .id(`section-head-${key}`)
          .h(34)
          .px(10)
          .gap(7)
          .items_center()
          .bg(t.raised)
          .when(!collapsed, (el) => el.border_b(1).border_color(t.border))
          .cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => onToggle(cx))
          .child(icon(collapsed ? "mods/workspace-chrome/chevron-right.svg" : "mods/workspace-chrome/chevron-down.svg", 12, t.dim))
          .when(Boolean(glyph), (el) => el.child(icon(glyph, 14, glyphColor ?? t.foreground)))
          .child(div().flex_1().min_w(0).truncate().font_semibold().text_size(12.5).child(title))
          .when(Boolean(hint && collapsed), (el) =>
            el.child(div().flex_none().text_size(11).text_color(t.dim).child(hint)),
          )
          .when(Boolean(extraAction), (el) => el.child(extraAction))
          .child(
            div()
              .flex_none()
              .px(6)
              .py(1)
              .rounded(4)
              .bg(t.background)
              .text_size(10.5)
              .text_color(t.muted)
              .child(String(count)),
          ),
      )
      .when(!collapsed, (el) => el.child(body));
  }

  renderTypeSections(filtered, allItems, t, ctx) {
    const searching = Boolean(this.query.trim());
    const focusedCat = Boolean(this.category);
    const hasHighSignal = allItems.some((x) => x.category === "published" || x.category === "docs" || x.category === "work");
    const cards = [];

    for (const cat of CATEGORIES) {
      if (this.category && this.category !== cat.id) continue;
      const list = filtered.filter((x) => x.category === cat.id);
      if (!list.length) continue;

      const defaultCollapsed = !searching && !focusedCat && Boolean(cat.collapseOver) && list.length > cat.collapseOver && hasHighSignal;
      const collapsed = this.isCollapsed(`cat:${cat.id}`, defaultCollapsed);

      // Inside Work, separate high-signal items (Dashboards, Linear, Hex, Monitors, Ashby) from
      // high-volume Datadog metric explorer queries so dashboards & issues come first.
      let primary = list;
      let tuckedMetrics = [];
      if (cat.id === "work" && !searching) {
        const nonMetrics = list.filter((x) => x.subkind !== "metric");
        const metrics = list.filter((x) => x.subkind === "metric");
        if (nonMetrics.length && metrics.length > 3) {
          primary = nonMetrics;
          tuckedMetrics = metrics;
        } else {
          primary = [...nonMetrics, ...metrics];
        }
      }

      const limit = searching || focusedCat || this.expandedLimits[cat.id] ? Infinity : (cat.defaultLimit ?? Infinity);
      const shown = primary.slice(0, limit);
      const remaining = primary.length - shown.length;

      const body = v_flex()
        .py(2)
        .children(shown.map((item) => this.row(item, t, { prefix: cat.id, ...ctx })))
        .when(remaining > 0, (el) =>
          el.child(
            div()
              .id(`more-${cat.id}`)
              .h(30)
              .px(12)
              .flex()
              .items_center()
              .justify_center()
              .border_t(1)
              .border_color(t.border)
              .text_size(11.5)
              .text_color(t.accent)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover))
              .on_click((_e, cx) => {
                this.expandedLimits[cat.id] = true;
                cx.notify();
              })
              .child(`Show ${remaining} more ${cat.label.toLowerCase()}`),
          ),
        )
        .when(Boolean(this.expandedLimits[cat.id] && !searching && !focusedCat && primary.length > (cat.defaultLimit ?? Infinity)), (el) =>
          el.child(
            div()
              .id(`less-${cat.id}`)
              .h(28)
              .px(12)
              .flex()
              .items_center()
              .justify_center()
              .border_t(1)
              .border_color(t.border)
              .text_size(11)
              .text_color(t.dim)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover).text_color(t.muted))
              .on_click((_e, cx) => {
                this.expandedLimits[cat.id] = false;
                cx.notify();
              })
              .child("Show fewer"),
          ),
        )
        .when(tuckedMetrics.length > 0, (el) =>
          el.child(
            v_flex()
              .border_t(1)
              .border_color(t.border)
              .child(
                h_flex()
                  .id("toggle-dd-metrics")
                  .h(30)
                  .px(10)
                  .gap(6)
                  .items_center()
                  .cursor_pointer()
                  .hover((s) => s.bg(t.hover))
                  .on_click((_e, cx) => {
                    this.showMetrics = !this.showMetrics;
                    cx.notify();
                  })
                  .child(icon(this.showMetrics ? "mods/workspace-chrome/chevron-down.svg" : "mods/workspace-chrome/chevron-right.svg", 11, t.dim))
                  .child(icon("activity", 12, t.ansi3))
                  .child(div().flex_1().text_size(11.5).text_color(t.muted).child(`${tuckedMetrics.length} Datadog metric queries`)),
              )
              .when(this.showMetrics, (mEl) =>
                mEl.children(tuckedMetrics.map((item) => this.row(item, t, { prefix: "metric", ...ctx }))),
              ),
          ),
        );

      cards.push(
        this.sectionCard({
          key: cat.id,
          title: cat.label,
          glyph: cat.icon,
          glyphColor: t[cat.color] ?? t.foreground,
          count: list.length,
          hint: cat.id === "code" ? "click to expand" : null,
          collapsed,
          onToggle: (cx) => this.toggleCollapse(`cat:${cat.id}`, defaultCollapsed, cx),
          body,
          t,
        }),
      );
    }
    return cards;
  }

  renderChatSections(filtered, t, ctx) {
    const searching = Boolean(this.query.trim());
    const groups = groupByChat(filtered);
    return groups.map((g, idx) => {
      const sectionKey = `chat:${g.key}`;
      const defaultCollapsed = !searching && idx >= 4;
      const collapsed = this.isCollapsed(sectionKey, defaultCollapsed);
      const liveTab = ctx.liveTabByName.get(g.key);
      const extraAction = liveTab
        ? div()
            .id(`chat-open-${idx}`)
            .px(6)
            .py(1)
            .rounded(4)
            .text_size(10.5)
            .text_color(t.accent)
            .hover((s) => s.bg(t.background))
            .cursor_pointer()
            .on_click((_e, cx) => {
              cx.stop_propagation();
              run("tab.select", { id: liveTab.id });
            })
            .child("Open tab")
        : null;

      return this.sectionCard({
        key: `chat-${idx}`,
        title: g.title,
        glyph: "mods/workspace-chrome/terminal.svg",
        glyphColor: liveTab ? t.accent : t.muted,
        count: g.items.length,
        collapsed,
        onToggle: (cx) => this.toggleCollapse(sectionKey, defaultCollapsed, cx),
        extraAction,
        body: v_flex().py(2).children(g.items.map((item) => this.row(item, t, { prefix: `chat-${idx}`, omitAgent: true, ...ctx }))),
        t,
      });
    });
  }

  renderRecentSection(filtered, t, ctx) {
    if (!filtered.length) return [];
    const sorted = [...filtered].sort((a, b) => (b.at || 0) - (a.at || 0));
    return [
      v_flex()
        .id("section-recent")
        .flex_none()
        .rounded(9)
        .overflow_hidden()
        .border_1()
        .border_color(t.border)
        .bg(t.surface)
        .child(v_flex().py(2).children(sorted.map((item) => this.row(item, t, { prefix: "recent", ...ctx })))),
    ];
  }

  render(cx) {
    const t = theme();
    const space = spaces().find((s) => s.active);
    const visible = onScreen();
    if (space && visible && !checking() && (space.id !== this.scanned || !this.visible)) {
      this.refresh(cx);
    }
    this.visible = visible;

    // Map live agents & tabs in the active space so rows can resolve terminal IDs & jump to open tabs.
    const liveAgents = space ? agents().filter((a) => a.space === space.id) : [];
    const liveByAddress = new Map(liveAgents.map((a) => [a.address, agentName(a)]));
    const tabById = new Map((space?.tabs ?? []).map((tb) => [tb.id, tb]));
    const liveTabByAddr = new Map();
    const liveTabByName = new Map();
    for (const a of liveAgents) {
      const tb = tabById.get(a.tab);
      if (!tb) continue;
      const nm = agentName(a);
      liveTabByAddr.set(a.address, { id: tb.id, name: nm });
      if (nm) liveTabByName.set(nm, { id: tb.id, name: nm });
    }
    for (const tb of space?.tabs ?? []) {
      if (tb.name && !/^\d+$/.test(tb.name) && !liveTabByName.has(tb.name)) {
        liveTabByName.set(tb.name, { id: tb.id, name: tb.name });
      }
    }

    const { items: rawItems, hiddenCount, noisyCount } = buildSources({
      spaceId: space?.id,
      allPublished: this.published,
      referenced: this.referenced[space?.id] ?? {},
      artifactMeta: this.artifactMeta,
      liveByAddress,
      hidden: this.hiddenKeys,
    });

    const searching = Boolean(this.query.trim());
    const baseItems = searching || this.showNoisy ? rawItems : rawItems.filter((x) => !x.noisy);
    const queryMatched = searching ? baseItems.filter((x) => matchesQuery(x, this.query)) : baseItems;

    // Category counts reflect current search query so filter chips always stay truthful.
    const catCounts = {};
    for (const item of queryMatched) catCounts[item.category] = (catCounts[item.category] ?? 0) + 1;
    if (this.category && !catCounts[this.category]) this.category = null;

    const filtered = this.category ? queryMatched.filter((x) => x.category === this.category) : queryMatched;
    const ctx = { liveTabByName, liveTabByAddr };

    const bodyCards = !filtered.length
      ? []
      : this.view === "chat"
        ? this.renderChatSections(filtered, t, ctx)
        : this.view === "recent"
          ? this.renderRecentSection(filtered, t, ctx)
          : this.renderTypeSections(filtered, queryMatched, t, ctx);

    const emptyMessage = space?.machine
      ? "Sources lists spaces on this computer only"
      : searching
        ? `No sources matching "${this.query.trim()}"`
        : this.scanning
          ? "Reading conversations…"
          : "No artifacts or links in this space yet";

    const filterChips = CATEGORIES.filter((c) => (catCounts[c.id] ?? 0) > 0);

    return v_flex()
      .id("sources")
      .size_full()
      .min_h(0)
      .rounded(10)
      .overflow_hidden()
      .bg(t.background)
      .border_1()
      .border_color(t.border)
      .text_color(t.foreground)
      .text_size(13)
      // Top header: title, space name, view mode switcher, total count
      .child(
        h_flex()
          .h(42)
          .flex_none()
          .px(12)
          .gap(8)
          .items_center()
          .border_b(1)
          .border_color(t.border)
          .child(div().font_semibold().child("Sources"))
          .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.dim).child(space?.name ?? ""))
          .child(
            h_flex()
              .flex_none()
              .p(2)
              .gap(2)
              .rounded(7)
              .bg(t.surface)
              .border_1()
              .border_color(t.border)
              .children(
                VIEWS.map((v) => {
                  const on = this.view === v.id;
                  return div()
                    .id(`view-${v.id}`)
                    .px(7)
                    .h(20)
                    .rounded(5)
                    .flex()
                    .items_center()
                    .text_size(11)
                    .cursor_pointer()
                    .when(on, (el) => el.bg(t.selected).text_color(t.foreground).font_medium())
                    .when(!on, (el) => el.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
                    .on_click((_e, cx) => {
                      this.view = v.id;
                      save("view", v.id);
                      cx.notify();
                    })
                    .child(v.label);
                }),
              ),
          )
          .child(
            div()
              .flex_none()
              .px(5)
              .py(1)
              .rounded(4)
              .border_1()
              .border_color(t.border)
              .text_size(10.5)
              .text_color(t.muted)
              .child(String(queryMatched.length)),
          ),
      )
      // Search + Category filter chips
      .when(rawItems.length > 0 || searching, (el) =>
        el.child(
          v_flex()
            .flex_none()
            .px(10)
            .pt(8)
            .pb(7)
            .gap(7)
            .border_b(1)
            .border_color(t.border)
            .child(
              h_flex()
                .h(30)
                .px(8)
                .gap(7)
                .items_center()
                .rounded(7)
                .bg(t.surface)
                .border_1()
                .border_color(searching ? t.accent : t.border)
                .child(icon("mods/workspace-chrome/search.svg", 13, t.dim))
                .child(Input.new(this.input).flex_1().h_full().text_size(12.2).text_color(t.foreground))
                .when(searching, (clearEl) =>
                  clearEl.child(
                    div()
                      .id("sources-clear-query")
                      .size(18)
                      .rounded(4)
                      .flex()
                      .items_center()
                      .justify_center()
                      .cursor_pointer()
                      .hover((s) => s.bg(t.hover))
                      .on_click((_e, cx) => {
                        this.query = "";
                        this.input.set_value("");
                        cx.notify();
                      })
                      .child(icon("mods/workspace-chrome/x.svg", 11, t.muted)),
                  ),
                ),
            )
            .when(filterChips.length > 1, (chipsEl) =>
              chipsEl.child(
                h_flex()
                  .gap(5)
                  .flex_wrap()
                  .child(
                    h_flex()
                      .id("cat-all")
                      .h(23)
                      .px(8)
                      .gap(5)
                      .items_center()
                      .rounded(12)
                      .border_1()
                      .cursor_pointer()
                      .border_color(!this.category ? t.accent : t.border)
                      .bg(!this.category ? t.selected : t.background)
                      .hover((s) => s.bg(!this.category ? t.selected : t.hover))
                      .on_click((_e, cx) => {
                        this.category = null;
                        cx.notify();
                      })
                      .child(div().text_size(11).text_color(!this.category ? t.foreground : t.muted).child("All"))
                      .child(div().text_size(10.5).text_color(t.dim).child(String(queryMatched.length))),
                  )
                  .children(
                    filterChips.map((c) => {
                      const on = this.category === c.id;
                      const dot = t[c.color] ?? t.muted;
                      return h_flex()
                        .id(`cat-${c.id}`)
                        .h(23)
                        .px(8)
                        .gap(5)
                        .items_center()
                        .rounded(12)
                        .border_1()
                        .cursor_pointer()
                        .border_color(on ? t.accent : t.border)
                        .bg(on ? t.selected : t.background)
                        .hover((s) => s.bg(on ? t.selected : t.hover))
                        .on_click((_e, cx) => {
                          this.category = on ? null : c.id;
                          cx.notify();
                        })
                        .child(div().size(6).rounded(3).bg(dot))
                        .child(div().text_size(11).text_color(on ? t.foreground : t.muted).child(c.label))
                        .child(div().text_size(10.5).text_color(t.dim).child(String(catCounts[c.id])));
                    }),
                  ),
              ),
            ),
        ),
      )
      // Scrollable body
      .child(
        div()
          .flex_1()
          .min_h(0)
          .relative()
          .child(
            v_flex()
              .id("sources-list")
              .absolute()
              .inset_0()
              .overflow_y_scroll()
              .p(10)
              .gap(10)
              .children(bodyCards)
              .when(!bodyCards.length, (el) =>
                el.child(div().p(12).text_color(t.dim).text_size(12.5).child(emptyMessage)),
              )
              .when((noisyCount > 0 && !searching) || hiddenCount > 0, (el) =>
                el.child(
                  h_flex()
                    .pt(2)
                    .px(4)
                    .gap(12)
                    .items_center()
                    .text_size(11)
                    .text_color(t.dim)
                    .when(noisyCount > 0 && !searching, (nEl) =>
                      nEl.child(
                        div()
                          .id("toggle-noisy")
                          .cursor_pointer()
                          .hover((s) => s.text_color(t.muted))
                          .on_click((_e, cx) => {
                            this.showNoisy = !this.showNoisy;
                            cx.notify();
                          })
                          .child(this.showNoisy ? "Hide local/API links" : `Show ${noisyCount} local/API link${noisyCount === 1 ? "" : "s"}`),
                      ),
                    )
                    .when(hiddenCount > 0, (hEl) =>
                      hEl.child(
                        div()
                          .id("restore-hidden")
                          .cursor_pointer()
                          .hover((s) => s.text_color(t.muted))
                          .on_click((_e, cx) => this.restoreHidden(cx))
                          .child(`${hiddenCount} hidden · Restore all`),
                      ),
                    ),
                ),
              ),
          )
          .child(Scrollbar.vertical("sources-list").absolute().inset_0()),
      );
  }
}
