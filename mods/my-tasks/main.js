// Agent tasks, grouped by what they need from Anil: Needs you, Running, Queued, Done today.
// A read-only view of the task daemon's store (`rex-task board-data`); the daemon moves
// tasks, this only shows them. Click a task to go to its terminal, or wake it if it sleeps.
// props: { store } points at another task store folder (a demo or a test).
import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { basename } from "path";
import { exec, panes, terminals, props, run, theme, home, window, checking, notify } from "herdr";

const REFRESH_MS = 5000;
const STAGES = {
  knowledge: ["brief", "work", "done"],
  local_code: ["brief", "work", "review", "merged"],
  pr_code: ["brief", "work", "review", "pr", "merged"],
};
const STAGE_OF = { todo: "brief", working: "work", blocked: "work", sleeping: "work", verifying: "review" };
const WAKEABLE = ["working", "blocked", "sleeping", "verifying", "ready"];

function stageIndex(task, stages) {
  if (task.status === "done") return stages.length - 1;
  if (task.status === "ready") return stages.indexOf(task.lane === "pr_code" ? "pr" : "review");
  return stages.indexOf(STAGE_OF[task.status] ?? "work");
}

function age(ms) {
  const m = Math.floor(Math.max(0, Date.now() - ms) / 60000);
  if (m < 1) return "now";
  if (m < 60) return `${m}m`;
  if (m < 1440) return `${Math.floor(m / 60)}h`;
  return `${Math.floor(m / 1440)}d`;
}

function midnight() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export default class Tasks extends View {
  init(_props, cx) {
    this.tasks = [];
    this.health = null;
    this.error = null;
    this.showDone = false;
    this.waking = new Set();
    this.shown = "";
    if (checking()) return;
    this.rexTask = `${home()}/.config/rex/bin/rex-task`;
    this.refresh(cx);
    cx.timer.every(REFRESH_MS, (cx) => { if (window()?.visible !== false) this.refresh(cx); });
  }

  rexTaskArgs(...args) {
    const store = props()?.store;
    return ["REX_TASK_BACKEND=hc", ...(store ? [`REX_TASKS_DIR=${store}`] : []), this.rexTask, ...args];
  }

  refresh(cx) {
    if (this.loading) return;
    this.loading = true;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("/usr/bin/env", this.rexTaskArgs("board-data"), { timeout: 20000 });
        if (r.code !== 0) throw new Error(r.stderr.trim() || `rex-task exited ${r.code}`);
        const data = JSON.parse(r.stdout);
        this.tasks = data.tasks ?? [];
        this.health = data.health ?? null;
        this.error = null;
      } catch (e) {
        this.error = String(e?.message ?? e);
      } finally {
        this.loading = false;
        // Redraw only when what is shown changed; the minute keeps the ages current.
        const shown = JSON.stringify([this.tasks, this.footerText(), Math.floor(Date.now() / 60000)]);
        if (shown !== this.shown) { this.shown = shown; cx.notify(); }
      }
    });
  }

  // Go to the task's terminal. One without a live terminal is woken, except a queued task:
  // the daemon starts those once their dependencies and file locks clear.
  open(task, cx) {
    if (task.block_id && terminals().some((x) => x.address === task.block_id && x.state === "live")) {
      run("pane.focus", { terminal: task.block_id });
      return;
    }
    if (!WAKEABLE.includes(task.status) || this.waking.has(task.id)) return;
    this.waking.add(task.id);
    cx.spawn(async (cx) => {
      try {
        const r = await exec("/usr/bin/env", this.rexTaskArgs("wake", task.id, "--focus"), { timeout: 60000 });
        if (r.code !== 0) throw new Error(r.stderr.trim() || `rex-task exited ${r.code}`);
      } catch (e) {
        notify({ title: "Could not wake task", body: String(e?.message ?? e), level: "error" });
      } finally {
        this.waking.delete(task.id);
        this.refresh(cx);
      }
    });
  }

  groups() {
    const today = midnight();
    const newest = (a, b) => (b.updated_at ?? 0) - (a.updated_at ?? 0);
    const rest = this.tasks.filter((t) => !t.needs_you);
    return {
      needs: this.tasks.filter((t) => t.needs_you).sort(newest),
      running: rest.filter((t) => ["working", "verifying", "sleeping"].includes(t.status)).sort(newest),
      queued: rest.filter((t) => t.status === "todo").sort(newest),
      done: rest.filter((t) => t.status === "done" && (t.done_at ?? 0) >= today).sort(newest),
    };
  }

  activity(task, titles) {
    if (task.needs_you) return task.needs_you;
    if (task.status === "sleeping") return "Asleep; click to wake";
    return (task.status === "working" && titles.get(task.block_id)) || task.note || "";
  }

  track(task, t) {
    const stages = STAGES[task.lane] ?? STAGES.knowledge;
    const at = stageIndex(task, stages);
    const finished = task.status === "done";
    return h_flex().gap(4).items_center().children(stages.flatMap((name, i) => {
      const current = i === at && !finished;
      const reached = i < at || finished;
      const label = div().text_size(10).px(current ? 6 : 0).rounded(8)
        .text_color(current ? t.accent_foreground : reached ? t.muted : t.dim)
        .when(current, (el) => el.bg(task.needs_you ? t.blocked : t.accent))
        .child(name);
      return i === 0 ? [label] : [div().w(10).h(1).bg(reached ? t.muted : t.border), label];
    }));
  }

  row(task, t, titles) {
    const color = task.needs_you ? t.blocked
      : task.status === "done" ? t.done
      : task.status === "working" || task.status === "verifying" ? t.working
      : t.idle;
    const dot = div().w(8).h(8).rounded(4).flex_shrink_0().bg(color)
      .when(task.status === "working" && !task.needs_you, (el) => el.loop("opacity", { from: 0.35, to: 1, period: 1400 }));
    const when = task.status === "done" ? task.done_at : task.updated_at;
    return v_flex().id(`task-${task.id}`).gap(3).px(10).py(8).rounded(8)
      .bg(t.background).border(1).border_color(task.needs_you ? t.blocked : t.border)
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => this.open(task, cx))
      .child(h_flex().gap(8).items_center()
        .child(dot)
        .child(div().flex_1().min_w(0).truncate().font_semibold().text_color(t.foreground).child(task.title))
        .child(div().flex_shrink_0().text_size(11).text_color(t.dim)
          .child(`${task.agent}  ${basename(task.repo || task.folder || "")}`)))
      .child(h_flex().gap(8).items_center().pl(16)
        .child(div().flex_1().min_w(0).truncate().text_size(12)
          .text_color(task.needs_you ? t.foreground : t.muted).child(this.activity(task, titles)))
        .child(div().flex_shrink_0().text_size(11).text_color(t.dim).child(when ? age(when) : "")))
      .child(div().pl(16).child(this.track(task, t)));
  }

  section(title, tasks, t, titles, { color, collapsed, toggle } = {}) {
    if (!tasks.length) return null;
    const head = h_flex().id(`head-${title}`).gap(6).items_center().px(2)
      .child(div().text_size(11).font_semibold().text_color(color ?? t.muted).child(title.toUpperCase()))
      .child(div().text_size(11).text_color(t.dim).child(String(tasks.length)))
      .when(!!toggle, (el) => el
        .child(div().flex_1())
        .child(div().text_size(11).text_color(t.dim).child(collapsed ? "show" : "hide"))
        .on_click((_e, cx) => { toggle(); cx.notify(); }));
    return v_flex().gap(6).child(head)
      .when(!collapsed, (el) => el.children(tasks.map((task) => this.row(task, t, titles))));
  }

  footerText() {
    if (this.error) return `Could not read tasks: ${this.error}`;
    if (!this.health) return "Loading";
    return this.health.ok ? "Daemon ok" : this.health.summary;
  }

  footer(t) {
    const bad = this.error || this.health?.ok === false;
    return h_flex().gap(6).items_center().px(2).pt(6)
      .child(div().w(6).h(6).rounded(3).flex_shrink_0().bg(bad ? t.blocked : this.health ? t.done : t.idle))
      .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(this.footerText()));
  }

  render(_cx) {
    const t = theme();
    const g = this.groups();
    const titles = new Map(panes().filter((p) => p.terminal).map((p) => [p.terminal, p.title]));
    const sections = [
      this.section("Needs you", g.needs, t, titles, { color: t.blocked }),
      this.section("Running", g.running, t, titles),
      this.section("Queued", g.queued, t, titles),
      this.section("Done today", g.done, t, titles, {
        collapsed: !this.showDone, toggle: () => { this.showDone = !this.showDone; },
      }),
    ].filter(Boolean);
    const empty = div().flex_1().items_center().justify_center().text_size(12).text_color(t.dim)
      .child(this.error ? "" : "No agent tasks yet");
    return v_flex().size_full().bg(t.surface).p(10).gap(10).text_size(13)
      .child(sections.length
        ? v_flex().id("tasks-scroll").flex_1().min_h(0).gap(14).overflow_y_scrollbar().children(sections)
        : empty)
      .child(this.footer(t));
  }
}
