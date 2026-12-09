// Shows the focused agent's replies as rendered Markdown, over the chat. Works for
// Claude Code, cursor-agent and Codex. Open and close with mod.open {name: "my-md-view"}.
// The session id comes from the terminal's `claude.session` label, which
// ~/.claude/hooks/herdr-session-label.py sets for all three agents. replies.py finds and
// reads that session's transcript, so only the replies' text reaches this script.
import { View, div } from "gpui-kit";
import { v_flex, h_flex, TextView } from "gpui-base";
import { exec, props, theme, checking, focused, panes, terminals, closeOverlay, appHome } from "herdr";

/** The terminal to show: the focused one, else the first in its tab with a session. */
function sessionTerminal() {
  const hasSession = (address) => terminals().find((t) => t.address === address)?.labels?.["claude.session"];
  const f = focused();
  if (!f) return null;
  const inTab = panes().filter((p) => p.tab === f.tab && p.terminal).map((p) => p.terminal);
  return [f.terminal, ...inTab].find((address) => address && hasSession(address)) ?? null;
}

export default class MdView extends View {
  init(_props, cx) {
    this.replies = [];
    this.index = 0;
    this.message = null;
    this.session = null;
    this.size = "";
    this.handle = cx.focus_handle();
    if (checking()) return;
    this.terminal = sessionTerminal();
    if (!this.terminal) { this.message = "No agent session in this tab."; return; }
    this.handle.focus();
    cx.timer.after(300, () => this.handle.focus());
    this.load(cx);
    cx.timer.every(2000, (cx) => this.load(cx));
  }

  load(cx) {
    cx.spawn(async (cx) => {
      try {
        // Read the label each time: the session id changes on /clear, resume and a new chat.
        const session = terminals().find((t) => t.address === this.terminal)?.labels?.["claude.session"] ?? "";
        if (session !== this.session) { this.session = session; this.size = ""; }
        const script = `${appHome()}/mods/my-md-view/replies.py`;
        const out = await exec("python3", ["-I", script, session, this.size]);
        if (out.code !== 0) throw new Error(out.stderr.trim().split("\n").pop());
        const { size, replies, error } = JSON.parse(out.stdout);
        if (error) throw new Error(error);
        this.size = size;
        if (replies) {
          const atEnd = this.index >= this.replies.length - 1;
          this.replies = replies;
          if (atEnd) this.index = Math.max(0, replies.length - 1);
        }
        this.message = this.replies.length ? null : "No replies yet.";
      } catch (e) { this.replies = []; this.size = ""; this.message = `${e.message ?? e}`; }
      cx.notify();
    });
  }

  step(by, cx) {
    this.index = Math.min(this.replies.length - 1, Math.max(0, this.index + by));
    cx.notify();
  }

  button(id, label, enabled, onClick, t) {
    return div().id(id).px(10).py(3).rounded(5).text_size(12)
      .border(1).border_color(t.border)
      .text_color(enabled ? t.foreground : t.dim)
      .when(enabled, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click(onClick))
      .child(label);
  }

  render() {
    const t = theme();
    const total = this.replies.length;
    const reply = this.replies[this.index];
    const header = h_flex().flex_shrink_0().h(40).px(16).gap(8).items_center()
      .border_b(1).border_color(t.border)
      .child(div().text_size(12).text_color(t.muted).child(total ? `Reply ${this.index + 1} of ${total}` : "Reply viewer"))
      .child(div().flex_1())
      .child(this.button("md-older", "Older", this.index > 0, (_e, cx) => this.step(-1, cx), t))
      .child(this.button("md-newer", "Newer", this.index < total - 1, (_e, cx) => this.step(1, cx), t))
      .child(this.button("md-close", "Esc", true, () => closeOverlay(props().overlay), t));

    const page = v_flex().w_full().max_w(780).px(28).py(24).gap(16);
    if (this.message) page.child(div().text_size(13).text_color(t.muted).child(this.message));
    if (reply?.question) {
      page.child(div().pl(12).border_l(2).border_color(t.accent)
        .text_size(13).text_color(t.muted).child(reply.question));
    }
    if (reply) {
      page.child(div().text_size(14).text_color(t.foreground)
        .child(TextView.markdown(`md-reply-${this.index}-${reply.text.length}`, reply.text).selectable(true)));
    }

    return v_flex().id("my-md-view").track_focus(this.handle).size_full().bg(t.popover)
      .on_key_down((e, cx) => {
        if (e.key === "escape") closeOverlay(props().overlay);
        else if (e.key === "left") this.step(-1, cx);
        else if (e.key === "right") this.step(1, cx);
        else return;
        cx.stop_propagation();
      })
      .child(header)
      .child(h_flex().id(`md-scroll-${this.index}`).flex_1().min_h(0).justify_center().items_start()
        .overflow_y_scrollbar().child(page));
  }
}
