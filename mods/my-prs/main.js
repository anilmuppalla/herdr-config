// Unmerged PRs in the active space's Claude conversations, plus live PR CI watches
// managed by `tasks/herdr-task pr-watch` across all agent sessions.
// Remembered per space, so a PR stays listed after its agent exits or its
// conversation is cleared.
import { View, div } from "gpui-kit";
import { v_flex, h_flex, Scrollbar } from "gpui-base";
import { spaces, agents, run, exec, theme, appHome, checking, notify } from "herdr";

const SCAN = `${appHome()}/mods/my-prs/scan.py`;
// The agents scan.py can read (lib/agent_session.py).
const AGENT_APPS = new Set(["claude-code", "codex", "cursor"]);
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
const normUrl = (url) => (url ?? "").replace(/\/+$/, "").toLowerCase();
// An agent reads as its tab's name, or its own title when the tab only has a number.
const agentName = (a) => (!/^\d+$/.test(a.tab_name ?? "") && a.tab_name) || a.title || a.address;

export default class Prs extends View {
  init(_props, cx) {
    // "prs-v2": entries saved under "prs" counted links from tool output as referenced.
    this.prs = load("prs-v2"); // space id -> { url: { kind: "created" | "referenced", agent, terminal? } }, oldest first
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
    const list = space ? agents().filter((a) => a.space === space.id && AGENT_APPS.has(a.app) && !a.address.includes("/")) : [];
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

  runWatchCmd(key, args, cx, toastTitle = null, followUpArgs = null) {
    if (this.busyKeys.has(key)) return;
    this.busyKeys.add(key);
    if (key === "all") this.checkingAll = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await exec(HERDR_TASK, ["pr-watch", ...args], { timeout: 60000 });
        if (r.code !== 0 && toastTitle) {
          notify({ title: toastTitle, body: (r.stderr || r.stdout || `exit ${r.code}`).trim().slice(0, 200), level: "error" });
        } else if (followUpArgs) {
          await exec(HERDR_TASK, ["pr-watch", ...followUpArgs], { timeout: 60000 }).catch(() => {});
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

  toggleGlobalWatch(cx) {
    const next = this.watchStatus?.enabled === false;
    this.watchStatus = { ...this.watchStatus, enabled: next };
    this.runWatchCmd("toggle", [next ? "enable" : "disable"], cx, "PR watch toggle failed");
  }

  toggleGlobalComments(cx) {
    const next = this.watchStatus?.watch_comments === false;
    this.watchStatus = { ...this.watchStatus, watch_comments: next };
    this.runWatchCmd("comments", ["comments", next ? "on" : "off"], cx, "PR comments toggle failed");
  }

  togglePrWatch(w, cx) {
    const resume = Boolean(w.paused);
    this.watchStatus = {
      ...this.watchStatus,
      watches: (this.watchStatus?.watches ?? []).map((item) =>
        item.pr_key === w.pr_key
          ? { ...item, paused: !resume, state: resume ? "watching" : "paused" }
          : item,
      ),
    };
    this.runWatchCmd(
      w.pr_key,
      [resume ? "resume" : "pause", w.pr_key],
      cx,
      "PR watch update failed",
      resume ? ["run", "--pr", w.pr_key] : null,
    );
  }

  startWatchingUrl(url, pr, cx) {
    const args = ["watch", url];
    if (pr?.terminal) args.push("--terminal", pr.terminal);
    this.runWatchCmd(`add:${url}`, args, cx, "Could not start watching PR");
  }

  // Herdr's native pill toggle switch (matches Settings > Look).
  toggleSwitch(t, id, on, onClick, tip, disabled = false) {
    return div()
      .id(id)
      .w(32)
      .h(18)
      .flex_none()
      .rounded(9)
      .p(2)
      .cursor_pointer()
      .bg(on && !disabled ? t.accent : t.hover)
      .border_1()
      .border_color(on && !disabled ? t.accent : t.border)
      .flex()
      .items_center()
      .when(on, (el) => el.justify_end())
      .when(disabled, (el) => el.opacity(0.5))
      .tooltip(tip)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); })
      .child(div().w(12).h(12).rounded(6).bg(on && !disabled ? t.accent_foreground : t.muted));
  }

  // A PR seen as referenced and later created moves to Created, under the agent that created it.
  merge(space, found, names) {
    const known = (this.prs[space] ??= {});
    let changed = false;
    for (const kind of ["created", "referenced"]) {
      for (const { url, terminal } of found[kind] ?? []) {
        const old = known[url];
        if (old && (old.kind === "created" || kind === "referenced") && old.terminal === terminal) continue;
        known[url] = { kind, agent: names.get(terminal) ?? terminal, terminal };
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

  watchRow(w, t, watchEnabled) {
    const on = !w.paused;
    const effectiveState = !on ? "paused" : w.state;
    const color = {
      green: t.ansi2,
      pending: t.working,
      watching: t.dim,
      notified: t.accent,
      action_needed: t.blocked,
      escalated: t.blocked,
      paused: t.dim,
    }[effectiveState] ?? t.dim;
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

    return v_flex().id(`watch-${w.pr_key}`).flex_none().px(8).py(7).gap(5).rounded(7).cursor_pointer()
      .hover((s) => s.bg(t.hover)).tooltip(w.url)
      .on_click(() => { if (w.url) exec("open", [w.url]).catch(() => {}); })
      .child(h_flex().gap(8).items_center()
        .child(v_flex().flex_1().min_w(0).gap(1)
          .child(div().min_w(0).truncate().child(w.title || `${repoShort}#${w.number}`))
          .child(div().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(sub)))
        .child(div().flex_none().px(6).h(18).rounded(5).bg(color + "26")
          .text_size(10.5).font_medium().text_color(color).flex().items_center()
          .child(WATCH_STATE[effectiveState] ?? effectiveState))
        .child(this.toggleSwitch(
          t,
          `watch-switch-${w.pr_key}`,
          on,
          (cx) => this.togglePrWatch(w, cx),
          on ? "Watching this PR — click to turn off" : "Watch off for this PR — click to turn on",
          !watchEnabled,
        )))
      .child(h_flex().gap(6).items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(effectiveState === "escalated" || effectiveState === "action_needed" ? t.blocked : t.muted)
          .child(!watchEnabled ? "Global auto-watch is off" : !on ? "Watch turned off" : (w.summary || "Watching")))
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
          "Check CI & comments now",
        )));
  }

  row(url, pr, t, watchEnabled) {
    const info = this.info[url] ?? {};
    const color = { OPEN: t.ansi2, DRAFT: t.dim, MERGED: t.ansi5, CLOSED: t.ansi1 }[info.state] ?? t.dim;
    const canWatch = info.state !== "MERGED" && info.state !== "CLOSED";
    return h_flex().id(`pr-${url}`).h(46).flex_none().px(8).gap(8).items_center().rounded(7).cursor_pointer()
      .hover((s) => s.bg(t.hover)).tooltip(url)
      .on_click(() => { exec("open", [url]).catch(() => {}); })
      .child(v_flex().flex_1().min_w(0).gap(1)
        .child(div().min_w(0).truncate().child(info.title ?? short(url)))
        .child(div().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(`${short(url)} · ${pr.agent}`)))
      .when(Boolean(info.state), (el) => el.child(div().flex_none().px(6).h(18).rounded(5).bg(color + "26")
        .text_size(10.5).text_color(color).flex().items_center().child(STATE[info.state] ?? info.state)))
      .when(canWatch, (el) => el.child(this.toggleSwitch(
        t,
        `watch-add-${url}`,
        false,
        (cx) => this.startWatchingUrl(url, pr, cx),
        "Turn on CI & comment watching for this PR",
        !watchEnabled,
      )));
  }

  section(label, entries, t, watchEnabled) {
    if (!entries.length) return [];
    return [
      div().px(8).pt(8).pb(4).text_size(11).text_color(t.dim).child(`${label} ${entries.length}`),
      ...entries.map(([url, pr]) => this.row(url, pr, t, watchEnabled)),
    ];
  }

  render(cx) {
    const t = theme(), space = spaces().find((s) => s.active);
    if (space && space.id !== this.scanned) this.refresh(cx);
    const watches = (this.watchStatus?.watches ?? []).filter((w) => w.state !== "closed");
    const watchedUrls = new Set(watches.map((w) => normUrl(w.url)));
    const watchEnabled = this.watchStatus?.enabled !== false;
    const commentsEnabled = this.watchStatus?.watch_comments !== false;
    // Newest first: entries are stored in the order the conversations reached them.
    const all = Object.entries(this.prs[space?.id] ?? {})
      .reverse()
      .filter(([url]) => this.info[url]?.state !== "MERGED" && !watchedUrls.has(normUrl(url)));
    const created = all.filter(([, pr]) => pr.kind === "created"), referenced = all.filter(([, pr]) => pr.kind === "referenced");
    const totalCount = watches.length + all.length;
    const watchSection = watches.length
      ? [
          div().px(8).pt(6).pb(4).text_size(11).text_color(t.dim).child(`CI Watch ${watches.length}`),
          ...watches.map((w) => this.watchRow(w, t, watchEnabled)),
        ]
      : [];

    return v_flex().id("prs").size_full().min_h(0).rounded(10).overflow_hidden().bg(t.background).border_1().border_color(t.border)
      .text_color(t.foreground).text_size(13)
      .child(h_flex().h(42).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().font_semibold().child("PRs"))
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.dim).child(space?.name ?? ""))
        .child(div().px(5).py(1).rounded(4).border_1().border_color(t.border).text_size(10).text_color(t.muted).child(String(totalCount))))
      .child(h_flex().h(36).flex_none().px(12).gap(12).items_center().border_b(1).border_color(t.border).bg(t.surface)
        .child(h_flex().gap(6).items_center()
          .child(this.toggleSwitch(
            t,
            "pr-watch-toggle",
            watchEnabled,
            (cx) => this.toggleGlobalWatch(cx),
            watchEnabled ? "Auto-watch is on — click to turn off" : "Auto-watch is off — click to turn on",
          ))
          .child(div().text_size(11.5).text_color(watchEnabled ? t.foreground : t.dim).child("Watch")))
        .child(h_flex().gap(6).items_center()
          .child(this.toggleSwitch(
            t,
            "pr-watch-comments",
            commentsEnabled,
            (cx) => this.toggleGlobalComments(cx),
            commentsEnabled ? "Watching PR comments — click to turn off" : "PR comment watching is off — click to turn on",
            !watchEnabled,
          ))
          .child(div().text_size(11.5).text_color(watchEnabled && commentsEnabled ? t.foreground : t.dim).child("Comments")))
        .child(div().flex_1())
        .child(div().id("pr-watch-run").flex_none().px(8).h(22).rounded(5).bg(t.raised).border_1().border_color(t.border)
          .text_size(11).text_color(t.muted).flex().items_center().cursor_pointer()
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .tooltip("Discover and check all live-session PRs now")
          .on_click((_e, cx) => this.runWatchCmd("all", ["run"], cx, "PR watch run failed"))
          .child(this.checkingAll ? "Checking…" : "Check")))
      .child(div().flex_1().min_h(0).relative()
        .child(v_flex().id("prs-list").absolute().inset_0().overflow_y_scroll().p(6)
          .children([...watchSection, ...this.section("Created", created, t, watchEnabled), ...this.section("Referenced", referenced, t, watchEnabled)])
          .when(!totalCount, (el) => el.child(div().p(8).text_color(t.dim)
            .child(this.scanning ? "Reading conversations…" : "No watched PRs or unmerged PRs in this space's conversations"))))
        .child(Scrollbar.vertical("prs-list").absolute().inset_0()));
  }
}
