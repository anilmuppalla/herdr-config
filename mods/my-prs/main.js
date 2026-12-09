// Unmerged PRs in the active space's Claude conversations, plus live PR CI watches
// managed by `tasks/herdr-task pr-watch` across all agent sessions.
// Remembered per space, so a PR stays listed after its agent exits or its
// conversation is cleared.
import { View, div } from "gpui-kit";
import { v_flex, h_flex, Scrollbar } from "gpui-base";
import { spaces, agents, run, exec, theme, appHome, checking, notify } from "herdr";

const SCAN = `${appHome()}/mods/my-prs/scan.py`;
const HERDR_TASK = `${appHome()}/tasks/herdr-task`;
const SCAN_EVERY = 10000;
const INFO_TTL = 300000; // how long a PR's title and state (gh) are reused
const STATE = { OPEN: "Open", DRAFT: "Draft", MERGED: "Merged", CLOSED: "Closed" };
const WATCH_STATE = {
  green: "Green",
  pending: "Pending",
  watching: "Watching",
  notified: "Fixing",
  action_needed: "Needs fix",
  escalated: "Needs you",
  paused: "Paused",
};

const load = (key) => { try { return JSON.parse(localStorage.getItem(key) ?? "{}"); } catch { return {}; } };
const save = (key, value) => { try { localStorage.setItem(key, JSON.stringify(value)); } catch {} };
const short = (url) => { const m = /github\.com\/[^/]+\/([^/]+)\/pull\/(\d+)/.exec(url); return m ? `${m[1]}#${m[2]}` : url; };
// An agent reads as its tab's name, or its own title when the tab only has a number.
const agentName = (a) => (!/^\d+$/.test(a.tab_name ?? "") && a.tab_name) || a.title || a.address;

export default class Prs extends View {
  init(_props, cx) {
    // "prs-v2": entries saved under "prs" counted links from tool output as referenced.
    this.prs = load("prs-v2"); // space id -> { url: { kind: "created" | "referenced", agent } }, oldest first
    this.info = load("info"); // url -> { title, state, at }
    this.watchStatus = { enabled: true, watch_reviews: true, watch_comments: true, watches: [] };
    this.busyKeys = new Set();
    this.checkingAll = false;
    if (checking()) return;
    this.refresh(cx);
    cx.timer.every(SCAN_EVERY, (cx) => this.refresh(cx));
  }

  refresh(cx) {
    const space = spaces().find((s) => s.active);
    if (this.scanning) return;
    this.scanned = space?.id ?? null;
    const list = space ? agents().filter((a) => a.space === space.id && a.app === "claude-code" && !a.address.includes("/")) : [];
    const names = new Map(list.map((a) => [a.address, agentName(a)]));
    this.scanning = true;
    cx.spawn(async (cx) => {
      try {
        const [scanRes, watchRes] = await Promise.all([
          list.length
            ? exec("python3", ["-I", SCAN, ...list.map((a) => a.address)], { timeout: 20000 }).catch(() => null)
            : Promise.resolve(null),
          exec(HERDR_TASK, ["pr-watch", "status"], { timeout: 15000 }).catch(() => null),
        ]);
        if (space && scanRes?.code === 0) this.merge(space.id, JSON.parse(scanRes.stdout), names);
        if (watchRes?.code === 0 && watchRes.stdout.trim()) {
          const parsed = JSON.parse(watchRes.stdout);
          if (parsed && typeof parsed === "object") this.watchStatus = parsed;
        }
        cx.notify();
        if (space) await this.lookup(space.id, cx);
      } catch {} // a failed scan shows what was found before; the next one retries
      finally { this.scanning = false; }
    });
  }

  refreshWatches(cx) {
    cx.spawn(async (cx) => {
      try {
        const r = await exec(HERDR_TASK, ["pr-watch", "status"], { timeout: 15000 });
        if (r.code === 0 && r.stdout.trim()) this.watchStatus = JSON.parse(r.stdout);
      } catch {}
      cx.notify();
    });
  }

  runWatchCmd(key, args, cx, toastTitle = null) {
    if (this.busyKeys.has(key)) return;
    this.busyKeys.add(key);
    if (key === "all") this.checkingAll = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await exec(HERDR_TASK, ["pr-watch", ...args], { timeout: 60000 });
        if (r.code !== 0 && toastTitle) {
          notify({ title: toastTitle, body: (r.stderr || r.stdout || `exit ${r.code}`).trim().slice(0, 200), level: "error" });
        }
      } catch (e) {
        if (toastTitle) notify({ title: toastTitle, body: String(e), level: "error" });
      } finally {
        this.busyKeys.delete(key);
        if (key === "all") this.checkingAll = false;
        this.refreshWatches(cx);
      }
    });
  }

  // A PR seen as referenced and later created moves to Created, under the agent that created it.
  merge(space, found, names) {
    const known = (this.prs[space] ??= {});
    let changed = false;
    for (const kind of ["created", "referenced"]) {
      for (const { url, terminal } of found[kind] ?? []) {
        const old = known[url];
        if (old && (old.kind === "created" || kind === "referenced")) continue;
        known[url] = { kind, agent: names.get(terminal) ?? terminal };
        changed = true;
      }
    }
    if (changed) save("prs-v2", this.prs);
  }

  // Title and state from gh, one PR at a time; a merged PR never changes again.
  async lookup(space, cx) {
    for (const url of Object.keys(this.prs[space] ?? {})) {
      const old = this.info[url];
      if (old && (old.state === "MERGED" || Date.now() - old.at < INFO_TTL)) continue;
      const r = await exec("gh", ["pr", "view", url, "--json", "title,state,isDraft"], { timeout: 15000 }).catch(() => null);
      if (r?.code === 0) {
        const p = JSON.parse(r.stdout);
        this.info[url] = { title: p.title, state: p.isDraft && p.state === "OPEN" ? "DRAFT" : p.state, at: Date.now() };
      } else this.info[url] = { ...old, at: Date.now() }; // keep what we had; try again after INFO_TTL
      cx.notify();
    }
    save("info", this.info);
  }

  watchRow(w, t) {
    const color = {
      green: t.ansi2,
      pending: t.working,
      watching: t.dim,
      notified: t.accent,
      action_needed: t.blocked,
      escalated: t.blocked,
      paused: t.dim,
    }[w.state] ?? t.dim;
    const busy = this.busyKeys.has(w.pr_key);
    const repoShort = (w.repo ?? "").split("/").pop() || w.repo;
    const sub = `${repoShort}#${w.number} · ${w.branch}${w.total_rounds ? ` · r${w.total_rounds}` : ""}`;
    const btn = (id, label, onClick, tip) =>
      div().id(id).flex_none().px(6).h(20).rounded(5).bg(t.raised).border_1().border_color(t.border)
        .text_size(10.5).text_color(t.muted).flex().items_center().cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip(tip)
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); })
        .child(label);

    return v_flex().id(`watch-${w.pr_key}`).flex_none().px(8).py(7).gap(4).rounded(7).cursor_pointer()
      .hover((s) => s.bg(t.hover)).tooltip(w.url)
      .on_click(() => { if (w.url) exec("open", [w.url]).catch(() => {}); })
      .child(h_flex().gap(8).items_center()
        .child(v_flex().flex_1().min_w(0).gap(1)
          .child(div().min_w(0).truncate().child(w.title || `${repoShort}#${w.number}`))
          .child(div().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(sub)))
        .child(div().flex_none().px(6).h(18).rounded(5).bg(color + "26")
          .text_size(10.5).font_medium().text_color(color).flex().items_center()
          .child(WATCH_STATE[w.state] ?? w.state)))
      .child(h_flex().gap(6).items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(w.state === "escalated" || w.state === "action_needed" ? t.blocked : t.muted)
          .child(w.summary || (w.paused ? "Paused" : "Watching")))
        .when(Boolean(w.terminal), (el) => el.child(btn(
          `watch-term-${w.pr_key}`,
          w.terminal,
          () => run("pane.focus", { terminal: w.terminal }),
          `Focus agent terminal ${w.terminal}`,
        )))
        .child(btn(
          `watch-check-${w.pr_key}`,
          busy ? "…" : "Check",
          (cx) => this.runWatchCmd(w.pr_key, ["run", "--pr", w.pr_key], cx, "PR check failed"),
          "Check CI & reviews now",
        ))
        .child(btn(
          `watch-toggle-${w.pr_key}`,
          w.paused ? "Resume" : "Pause",
          (cx) => this.runWatchCmd(w.pr_key, [w.paused ? "resume" : "pause", w.pr_key], cx, "PR watch update failed"),
          w.paused ? "Resume auto-fixing this PR" : "Pause auto-fixing this PR",
        )));
  }

  row(url, pr, t) {
    const info = this.info[url] ?? {};
    const color = { OPEN: t.ansi2, DRAFT: t.dim, MERGED: t.ansi5, CLOSED: t.ansi1 }[info.state] ?? t.dim;
    return h_flex().id(`pr-${url}`).h(44).flex_none().px(8).gap(8).items_center().rounded(7).cursor_pointer()
      .hover((s) => s.bg(t.hover)).tooltip(url)
      .on_click(() => { exec("open", [url]).catch(() => {}); })
      .child(v_flex().flex_1().min_w(0).gap(1)
        .child(div().min_w(0).truncate().child(info.title ?? short(url)))
        .child(div().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(`${short(url)} · ${pr.agent}`)))
      .when(Boolean(info.state), (el) => el.child(div().flex_none().px(6).h(18).rounded(5).bg(color + "26")
        .text_size(10.5).text_color(color).flex().items_center().child(STATE[info.state] ?? info.state)));
  }

  section(label, entries, t) {
    if (!entries.length) return [];
    return [
      div().px(8).pt(8).pb(4).text_size(11).text_color(t.dim).child(`${label} ${entries.length}`),
      ...entries.map(([url, pr]) => this.row(url, pr, t)),
    ];
  }

  render(cx) {
    const t = theme(), space = spaces().find((s) => s.active);
    if (space && space.id !== this.scanned) this.refresh(cx);
    const watches = (this.watchStatus?.watches ?? []).filter((w) => w.state !== "closed");
    const watchEnabled = this.watchStatus?.enabled !== false;
    const commentsEnabled = this.watchStatus?.watch_comments !== false;
    // Newest first: entries are stored in the order the conversations reached them.
    const all = Object.entries(this.prs[space?.id] ?? {}).reverse().filter(([url]) => this.info[url]?.state !== "MERGED");
    const created = all.filter(([, pr]) => pr.kind === "created"), referenced = all.filter(([, pr]) => pr.kind === "referenced");
    const totalCount = watches.length + all.length;
    const watchSection = watches.length
      ? [
          div().px(8).pt(6).pb(4).text_size(11).text_color(t.dim).child(`CI Watch ${watches.length}`),
          ...watches.map((w) => this.watchRow(w, t)),
        ]
      : [];

    return v_flex().id("prs").size_full().min_h(0).rounded(10).overflow_hidden().bg(t.background).border_1().border_color(t.border)
      .text_color(t.foreground).text_size(13)
      .child(h_flex().h(42).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().font_semibold().child("PRs"))
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.dim).child(space?.name ?? ""))
        .child(div().id("pr-watch-toggle").flex_none().px(7).h(22).rounded(5).cursor_pointer()
          .bg((watchEnabled ? t.ansi2 : t.dim) + "22")
          .text_size(10.5).font_medium().text_color(watchEnabled ? t.ansi2 : t.dim)
          .flex().items_center().tooltip(watchEnabled ? "Pause automatic PR CI & comment watching" : "Enable automatic PR CI & comment watching")
          .on_click((_e, cx) => this.runWatchCmd("toggle", [watchEnabled ? "disable" : "enable"], cx, "PR watch toggle failed"))
          .child(watchEnabled ? "Watch: On" : "Watch: Off"))
        .child(div().id("pr-watch-comments").flex_none().px(7).h(22).rounded(5).cursor_pointer()
          .bg((commentsEnabled ? t.accent : t.dim) + "1f")
          .text_size(10.5).font_medium().text_color(commentsEnabled ? t.accent : t.dim)
          .flex().items_center().tooltip(commentsEnabled ? "Watching PR comments for follow-on actions (click to pause)" : "PR comment actions paused (click to enable)")
          .on_click((_e, cx) => this.runWatchCmd("comments", ["comments", commentsEnabled ? "off" : "on"], cx, "PR comments toggle failed"))
          .child(commentsEnabled ? "Comments: On" : "Comments: Off"))
        .child(div().id("pr-watch-run").flex_none().px(7).h(22).rounded(5).border_1().border_color(t.border)
          .text_size(10.5).text_color(t.muted).flex().items_center().cursor_pointer()
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .tooltip("Discover and check all live-session PRs now")
          .on_click((_e, cx) => this.runWatchCmd("all", ["run"], cx, "PR watch run failed"))
          .child(this.checkingAll ? "Checking…" : "Check"))
        .child(div().px(5).py(1).rounded(4).border_1().border_color(t.border).text_size(10).text_color(t.muted).child(String(totalCount))))
      .child(div().flex_1().min_h(0).relative()
        .child(v_flex().id("prs-list").absolute().inset_0().overflow_y_scroll().p(6)
          .children([...watchSection, ...this.section("Created", created, t), ...this.section("Referenced", referenced, t)])
          .when(!totalCount, (el) => el.child(div().p(8).text_color(t.dim)
            .child(this.scanning ? "Reading conversations…" : "No watched PRs or unmerged PRs in this space's conversations"))))
        .child(Scrollbar.vertical("prs-list").absolute().inset_0()));
  }
}
