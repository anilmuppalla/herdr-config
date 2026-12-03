// Anil's dashboard: the exec communication rules ("Be brief. Be brilliant. Be gone."), this
// week's WRAP, the Q1 ranking and the decisions owed. Opened from the Herdr title in the top-left
// bar. The content is a snapshot of the vision doc in data/my-dashboard/dashboard.json, which
// is gitignored so internal notes stay off GitHub; an agent refreshes it.
import { View, div } from "gpui-kit";
import { v_flex, h_flex, Scrollbar } from "gpui-base";
import { theme, exec, appHome, readTextFile, checking } from "herdr";

const FILE = `${appHome()}/data/my-dashboard/dashboard.json`;
const open = (url) => exec("open", [url]).catch(() => {});

export default class Dashboard extends View {
  init(_props, cx) {
    this.data = null;
    this.error = null;
    if (checking()) return;
    cx.spawn(async (cx) => {
      try {
        const text = await readTextFile(FILE);
        if (text === null) this.error = "file not found";
        else this.data = JSON.parse(text) ?? {};
      } catch (e) { this.error = String(e); }
      cx.notify();
    });
  }

  heading(text, t) {
    return div().pt(14).pb(6).text_size(11).font_semibold().text_color(t.dim).child(text.toUpperCase());
  }

  lines(items, t, mark = "·") {
    return v_flex().gap(4).children((items ?? []).map((s) => h_flex().gap(6).items_start()
      .child(div().flex_none().text_color(t.dim).child(mark))
      .child(div().flex_1().min_w(0).whitespace_normal().child(s))));
  }

  card(id, title, items, t) {
    return v_flex().id(id).flex_1().min_w(0).p(12).gap(8).rounded(8).bg(t.raised).border_1().border_color(t.border)
      .child(div().font_semibold().text_color(t.accent).child(title))
      .child(this.lines(items, t));
  }

  button(id, label, url, t) {
    if (!url) return div();
    return div().id(id).h(28).px(10).flex().items_center().rounded(6).border_1().border_color(t.border).bg(t.raised)
      .text_color(t.foreground).cursor_pointer().hover((s) => s.bg(t.hover)).on_click(() => open(url)).child(label);
  }

  render() {
    const t = theme(), d = this.data;
    const shell = v_flex().id("dashboard").size_full().min_h(0).bg(t.background).text_color(t.foreground).text_size(13);
    if (!d) return shell.items_center().justify_center().text_color(t.dim).child(this.error ? `Can't read dashboard.json: ${this.error}` : "Loading…");
    const w = d.week ?? {}, rules = d.rules ?? {};
    return shell
      .child(h_flex().h(48).flex_none().px(18).gap(10).items_center().border_b(1).border_color(t.border)
        .child(div().text_size(15).font_semibold().child("Dashboard"))
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.dim).child(`Snapshot of the vision doc, ${d.asOf}`))
        .child(this.button("open-doc", "Vision doc", d.doc, t)))
      .child(div().flex_1().min_h(0).relative()
        .child(v_flex().id("dashboard-body").absolute().inset_0().overflow_y_scroll().px(18).pb(18)
          .child(div().pt(14).text_color(t.muted).whitespace_normal().child(d.focus))

          .child(h_flex().items_center().gap(8)
            .child(this.heading("Before you talk to an exec", t))
            .child(div().id("rules-source").pt(8).text_size(11).text_color(t.dim).cursor_pointer().hover((s) => s.text_color(t.foreground))
              .when(Boolean(rules.source), (el) => el.on_click(() => open(rules.source)).child("source"))))
          .child(h_flex().gap(10).items_start()
            .child(this.card("brief", "Brief", rules.brief, t))
            .child(this.card("brilliant", "Brilliant", rules.brilliant, t))
            .child(this.card("gone", "Gone", rules.gone, t)))

          .child(this.heading([w.label ?? "This week", w.status].filter(Boolean).join(" · "), t))
          .child(h_flex().gap(10).items_start()
            .child(this.card("wins", "Wins", w.wins, t))
            .child(this.card("roadblocks", "Roadblocks", w.roadblocks, t)))
          .child(h_flex().gap(10).items_start().pt(10)
            .child(this.card("asks", "Asks", w.asks, t))
            .child(this.card("priorities", "Priorities", w.priorities, t)))

          .child(this.heading("Q1 ranking", t))
          .child(v_flex().rounded(8).border_1().border_color(t.border).overflow_hidden()
            .children((d.ranking ?? []).map((r, i) => h_flex().px(12).py(7).gap(10).items_center()
              .when(i > 0, (el) => el.border_t(1).border_color(t.border))
              .child(div().w(16).text_color(t.dim).child(String(i + 1)))
              .child(div().flex_1().min_w(0).whitespace_normal().child(r.name))
              .child(div().w(110).text_color(t.muted).child(r.call))
              .child(div().w(150).truncate().text_color(t.dim).child(r.staffing)))))
          .child(div().pt(8).text_color(t.muted).whitespace_normal().child(d.hiring))

          .child(this.heading("Decisions I owe", t))
          .child(this.lines(d.decisions, t, "□")))
        .child(Scrollbar.vertical("dashboard-body").absolute().inset_0()));
  }
}
