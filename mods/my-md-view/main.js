// Shows the focused agent's replies as rendered Markdown, over the chat. Works for
// Claude Code, cursor-agent and Codex. Open and close with mod.open {name: "my-md-view"}.
// replies.py finds the terminal's session through lib/agent_session.py (from the agent's own
// process) and reads its transcript, so only the replies' text reaches this script.
import { View, div } from "gpui-kit";
import { v_flex, h_flex, TextView } from "gpui-base";
import { exec, props, theme, checking, focused, panes, agents, closeOverlay, appHome } from "herdr";

/** "claude", "codex", "cursor", or null for other agents. Same test as my-agents (mods can't import each other). */
export function agentKind(a) {
  const k = `${a.program?.key ?? ""} ${a.app ?? ""} ${a.agent ?? ""}`.toLowerCase();
  return k.includes("claude") ? "claude" : k.includes("codex") ? "codex" : k.includes("cursor") ? "cursor" : null;
}

/** The terminal to show: the focused one, else the first Claude, Codex or Cursor agent in its
 *  tab. Agents on other machines are left out: their sessions are not on this one. */
export function sessionTerminal() {
  const hasSession = (address) => !address.includes("/") && agents().some((a) => a.address === address && agentKind(a));
  const f = focused();
  if (!f) return null;
  const inTab = panes().filter((p) => p.tab === f.tab && p.terminal).map((p) => p.terminal);
  return [f.terminal, ...inTab].find((address) => address && hasSession(address)) ?? null;
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const DELIM_CELL = /^:?-+:?$/;

/** A table row's cells: outer pipes dropped, split on unescaped pipes, `\|` kept as `|`. */
function splitRow(line) {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  const cells = [];
  let cell = "";
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "\\" && s[i + 1] === "|") { cell += "|"; i++; }
    else if (s[i] === "|") { cells.push(cell.trim()); cell = ""; }
    else cell += s[i];
  }
  cells.push(cell.trim());
  return cells;
}

/** The column alignments if `line` is a table's delimiter row for `count` columns, else null. */
function delimiter(line, count) {
  if (!line?.includes("|")) return null;
  const cells = splitRow(line);
  if (cells.length !== count || !cells.every((c) => DELIM_CELL.test(c))) return null;
  return cells.map((c) => c.endsWith(":") ? (c.startsWith(":") ? "center" : "right") : "left");
}

/**
 * Splits Markdown into text parts and tables, so each table cell can be its own
 * TextView and a selection stays inside one cell. Tables in code fences stay text.
 */
function parts(markdown) {
  const lines = markdown.split("\n");
  const out = [];
  let text = [];
  let fence = null;
  const flush = () => {
    const md = text.join("\n").trim();
    if (md) out.push({ md });
    text = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const open = line.match(FENCE);
    if (fence) { if (open && open[1][0] === fence[0] && open[1].length >= fence.length) fence = null; }
    else if (open) fence = open[1];
    else if (line.includes("|") && !/^ {4}/.test(line)) {
      const header = splitRow(line);
      const align = delimiter(lines[i + 1], header.length);
      if (align) {
        const rows = [header];
        i += 2;
        for (; i < lines.length && lines[i].trim() && lines[i].includes("|"); i++) {
          const row = splitRow(lines[i]).slice(0, header.length);
          while (row.length < header.length) row.push("");
          rows.push(row);
        }
        i--;
        flush();
        out.push({ align, rows });
        continue;
      }
    }
    text.push(line);
  }
  flush();
  return out;
}

/** A table drawn as a grid of cells, each its own selectable TextView. */
function table({ align, rows }, id, t) {
  // Columns share the width by their longest cell, within limits.
  const weight = align.map((_, c) => Math.min(40, Math.max(4, ...rows.map((r) => r[c].length))));
  return v_flex().w_full().border(1).border_color(t.border).rounded(6).overflow_hidden()
    .children(rows.map((row, r) => h_flex().w_full().items_stretch()
      .when(r === 0, (el) => el.bg(t.raised).font_semibold())
      .when(r > 0, (el) => el.border_t(1).border_color(t.border))
      .children(row.map((cell, c) => div().flex_basis(0).flex_grow(weight[c]).min_w(0).px(10).py(6)
        .when(c > 0, (el) => el.border_l(1).border_color(t.border))
        .when(align[c] === "right", (el) => el.text_right())
        .when(align[c] === "center", (el) => el.text_center())
        .child(TextView.markdown(`${id}-r${r}-c${c}`, cell).selectable(true))))));
}

export default class MdView extends View {
  init(_props, cx) {
    this.replies = [];
    this.index = 0;
    this.message = null;
    this.stamp = "";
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
    // One read at a time, so an older read can never land after a newer one.
    if (this.loading) return;
    this.loading = true;
    cx.spawn(async (cx) => {
      try {
        // The session is found again each time: it changes on /clear, resume and a new chat,
        // and the stamp (transcript path and size) then changes with it.
        const script = `${appHome()}/mods/my-md-view/replies.py`;
        const out = await exec("python3", ["-I", script, this.terminal, this.stamp]);
        if (out.code !== 0) throw new Error(out.stderr.trim().split("\n").pop());
        const { path, stamp, replies, error } = JSON.parse(out.stdout);
        if (error) throw new Error(error);
        this.stamp = stamp;
        if (replies) {
          // Another session (after /clear, resume or a new chat) opens on its last reply.
          const atEnd = path !== this.path || this.index >= this.replies.length - 1;
          this.path = path;
          this.replies = replies;
          if (atEnd) this.index = Math.max(0, replies.length - 1);
        }
        this.message = this.replies.length ? null : "No replies yet.";
      } catch (e) { this.replies = []; this.stamp = ""; this.message = `${e.message ?? e}`; }
      finally { this.loading = false; }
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
      const id = `md-reply-${this.index}-${reply.text.length}`;
      page.child(v_flex().gap(12).text_size(14).text_color(t.foreground)
        .children(parts(reply.text).map((part, i) => part.md !== undefined
          ? TextView.markdown(`${id}-p${i}`, part.md).selectable(true)
          : table(part, `${id}-p${i}`, t))));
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
