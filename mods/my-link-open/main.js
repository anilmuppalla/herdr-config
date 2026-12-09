// The browser choice for a Cmd-clicked link. Opened at the pointer by link.js
// with props { url, overlay }. ↑/↓ or 1/2 pick, Enter opens, Esc closes.
import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { props, closeOverlay, exec, theme } from "herdr";

const CHOICES = [
  ["Zen", ["-a", "Zen"]],
  ["Chrome", ["-a", "Google Chrome"]],
];

export default class LinkOpen extends View {
  init(_props, cx) {
    this.at = 0;
    this.handle = cx.focus_handle();
    this.handle.focus();
  }

  choose(i) {
    const { url, overlay } = props() ?? {};
    closeOverlay(overlay);
    if (url) exec("open", [...CHOICES[i][1], url]).catch(() => {});
  }

  render() {
    const t = theme();
    return v_flex()
      .id("link-open")
      .track_focus(this.handle)
      .w_full()
      .p(5)
      .bg(t.popover)
      .text_size(12.8)
      .on_key_down((e, cx) => {
        if (e.key === "down") this.at = (this.at + 1) % CHOICES.length;
        else if (e.key === "up") this.at = (this.at + CHOICES.length - 1) % CHOICES.length;
        else if (e.key === "enter") return this.choose(this.at);
        else if (e.key === "1" || e.key === "2") return this.choose(Number(e.key) - 1);
        else if (e.key === "escape") return closeOverlay(props()?.overlay);
        else return;
        cx.notify();
      })
      .children(
        CHOICES.map(([label], i) =>
          h_flex()
            .id(`lo-${i}`)
            .h(31)
            .px(8)
            .rounded(7)
            .items_center()
            .justify_between()
            .text_color(t.foreground)
            .when(i === this.at, (el) => el.bg(t.selected))
            .hover((s) => s.bg(t.hover))
            .on_click(() => this.choose(i))
            .child(div().child(label))
            .child(div().text_size(11).text_color(t.dim).child(String(i + 1))),
        ),
      );
  }
}
