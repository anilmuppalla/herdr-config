// Scheduled tasks across apps, for every space: the Claude desktop app's and the Codex
// app's (read from their files by scan.py), and a link to Cursor's automations, which
// live only in Cursor's cloud. A row opens the task's page in its app; its file button
// opens the prompt.
import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, Scrollbar } from "gpui-base";
import { exec, theme, appHome, layout, window, checking } from "herdr";

const SCAN = `${appHome()}/mods/my-schedules/scan.py`;
const SCAN_EVERY = 15000;
const CURSOR_URL = "https://cursor.com/automations";
const APPS = [
  { id: "claude", label: "Claude", icon: "icons/claude.svg" },
  { id: "codex", label: "Codex", icon: "icons/codex.svg" },
];

// The copy stays alive, timers and all, while the right panel is closed or shows another
// tab, so files are read only while Schedules is on screen.
function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) { const found = find(child, id); if (found) return found; }
  return null;
}
// On screen while the side panel is open and this panel's block is shown in it.
export function onScreen() {
  if (window()?.visible === false) return false;
  const root = layout(), body = find(root, "panel-body");
  return !body || (!body.hidden && !find(root, "schedules")?.hidden);
}

function ago(ms) {
  const m = Math.round((Date.now() - ms) / 60000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  if (m < 1440) return `${Math.round(m / 60)}h ago`;
  return `${Math.round(m / 1440)}d ago`;
}

export default class Schedules extends View {
  init(_props, cx) {
    this.tasks = { claude: [], codex: [] };
    this.refresh(cx);
    cx.timer.every(SCAN_EVERY, (cx) => this.refresh(cx));
  }

  refresh(cx) {
    if (checking()) return;
    if (!onScreen()) { this.visible = false; return; } // read again as soon as it shows
    if (this.scanning) return;
    this.scanning = true;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("python3", ["-I", SCAN], { timeout: 10000 });
        if (r.code !== 0) throw new Error(r.stderr);
        this.tasks = JSON.parse(r.stdout);
        this.loaded = true;
        this.failed = false;
      } catch { this.failed = true; } // keeps what was found before; the next read retries
      finally { this.scanning = false; cx.notify(); }
    });
  }

  row(id, name, meta, on, url, file, t) {
    return h_flex().id(`schedule-${id}`).h(44).flex_none().px(10).gap(8).items_center().cursor_pointer()
      .hover((s) => s.bg(t.hover)).tooltip(url)
      .on_click(() => { exec("open", [url]).catch(() => {}); })
      .child(div().flex_none().size(7).rounded(4).bg(on ? t.ansi2 : t.dim))
      .child(v_flex().flex_1().min_w(0).gap(1)
        .child(div().min_w(0).truncate().text_color(on ? t.foreground : t.muted).child(name))
        .child(div().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(meta)))
      .when(Boolean(file), (el) => el.child(div().id(`schedule-file-${id}`).flex_none().size(24).rounded(5)
        .flex().items_center().justify_center().text_color(t.dim).tooltip("Open prompt file")
        .hover((s) => s.bg(t.raised).text_color(t.foreground))
        .on_click((_e, cx) => { cx.stop_propagation(); exec("open", ["-t", file]).catch(() => {}); })
        .child(svg("mods/files/file.svg").size(14))));
  }

  // One card per app: a header with its icon and count, then its rows.
  card(key, label, icon, count, rows, t) {
    return v_flex().id(`card-${key}`).flex_none().rounded(9).overflow_hidden().border_1().border_color(t.border).bg(t.surface)
      .child(h_flex().h(34).px(10).gap(8).items_center().bg(t.raised).border_b(1).border_color(t.border)
        .child(image(icon).size(16).flex_none())
        .child(div().flex_1().font_semibold().child(label))
        .when(count != null, (el) => el.child(div().px(6).rounded(4).bg(t.background).text_size(11).text_color(t.muted).child(String(count)))))
      .child(v_flex().py(2).children(rows));
  }

  section(app, t) {
    // Running tasks first, each group by name.
    const list = [...(this.tasks[app.id] ?? [])].sort((a, b) => (b.on - a.on) || a.name.localeCompare(b.name));
    if (!list.length) return [];
    const rows = list.map((task) => {
      const when = task.on ? task.last && `ran ${ago(task.last)}` : "Paused";
      const meta = [task.schedule, when].filter(Boolean).join(" · ");
      return this.row(`${app.id}-${task.id}`, task.name, meta, task.on, task.url, task.file, t);
    });
    return [this.card(app.id, app.label, app.icon, list.length, rows, t)];
  }

  render(cx) {
    const t = theme();
    const visible = onScreen();
    if (visible && !this.visible) this.refresh(cx);
    this.visible = visible;
    const count = APPS.reduce((n, app) => n + (this.tasks[app.id]?.length ?? 0), 0);
    const empty = this.failed ? "Couldn't read scheduled tasks; retrying"
      : this.loaded ? "No Claude or Codex scheduled tasks found" : "Reading scheduled tasks…";
    return v_flex().id("schedules").size_full().min_h(0).rounded(10).overflow_hidden().bg(t.background).border_1().border_color(t.border)
      .text_color(t.foreground).text_size(13)
      .child(h_flex().h(42).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().flex_1().font_semibold().child("Schedules"))
        .child(div().px(5).py(1).rounded(4).border_1().border_color(t.border).text_size(10).text_color(t.muted).child(String(count))))
      .child(div().flex_1().min_h(0).relative()
        .child(v_flex().id("schedules-list").absolute().inset_0().overflow_y_scroll().p(10).gap(12)
          .children(APPS.flatMap((app) => this.section(app, t)))
          .when(!count, (el) => el.child(div().p(8).text_color(t.dim).child(empty)))
          .child(this.card("cursor", "Cursor", "icons/cursor.svg", null,
            [this.row("cursor", "Cursor automations", "cursor.com/automations", true, CURSOR_URL, null, t)], t)))
        .child(Scrollbar.vertical("schedules-list").absolute().inset_0()));
  }
}
