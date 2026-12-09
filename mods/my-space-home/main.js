// A pinned space's Home tab. Spaces close with their last tab, so this tab
// keeps a pinned space open after its terminals close. The space menu's Pin
// adds it; spaces-pr adds it back if it goes.
// props { space }.

import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { props, spaces, panes, run, exec, theme, knownAgents, checking } from "herdr";

// props.space is the id as the screen that pinned it saw it (`id` or
// `machine/id`); another screen may show the same space the other way.
const bare = (id) => id?.split("/").pop();
const mine = () => spaces().find((s) => bare(s.id) === bare(props()?.space));

export default class SpaceHome extends View {
  init(_props, cx) {
    this.agents = [];
    if (checking()) return;
    const space = mine();
    cx.spawn(async (cx) => {
      try { this.agents = (await knownAgents({ on: space?.machine ?? null })).filter((a) => a.installed).slice(0, 3); } catch {}
      cx.notify();
    });
  }

  // Where the space's terminals were last, so a new one starts there.
  folder(space) {
    const tabs = new Set(space.tabs.map((t) => t.id));
    const cwd = panes().find((p) => tabs.has(p.tab) && p.cwd)?.cwd;
    if (cwd && cwd !== localStorage.getItem("cwd")) localStorage.setItem("cwd", cwd);
    return cwd || localStorage.getItem("cwd") || space.folder;
  }

  render() {
    const t = theme();
    const space = mine();
    if (!space) return div().size_full().bg(t.background);
    const folder = this.folder(space);
    // A folder that's gone would fail the new tab: leave it out and Herdr picks one.
    const open = (agent, cx) => cx.spawn(async () => {
      const list = agent && await knownAgents({ on: space.machine }).catch(() => null);
      if (list) this.agents = list.filter((a) => a.installed).slice(0, 3);
      const argv = (list?.find((a) => a.key === agent.key) ?? agent)?.run;
      const there = folder && (await exec("test", ["-d", folder], { on: space.machine }).catch(() => null))?.code === 0;
      run("tab.new", { space: space.id, ...(there ? { folder } : {}), ...(argv ? { argv } : {}) });
    });
    const button = (id, label, pic, agent) => h_flex().id(id).h(32).px(12).gap(8).items_center().rounded(7)
      .border_1().border_color(t.border).bg(t.raised).text_color(t.foreground).cursor_pointer()
      .hover((s) => s.bg(t.hover)).on_click((_e, cx) => open(agent, cx)).child(pic).child(label);
    const icon = (p) => p.icon ? (p.tint ? svg(p.icon).size(14).text_color(t.muted) : image(p.icon).size(14)) : div();
    return v_flex().size_full().bg(t.background).items_center().justify_center().gap(14).text_size(13).p(20)
      .child(h_flex().gap(6).items_center().text_color(t.dim)
        .child(svg("mods/workspace-chrome/pin.svg").size(13))
        .child("Pinned space"))
      .child(div().text_size(18).font_semibold().text_color(t.foreground).child(space.name))
      .when(Boolean(folder), (el) => el.child(div().max_w_full().truncate().text_color(t.muted).child(folder)))
      .child(h_flex().gap(8).flex_wrap().justify_center()
        .child(button("home-terminal", "New terminal", svg("mods/workspace-chrome/terminal.svg").size(14).text_color(t.muted), null))
        .children(this.agents.map((a) => button(`home-${a.key}`, a.name, icon(a), a))));
  }
}
