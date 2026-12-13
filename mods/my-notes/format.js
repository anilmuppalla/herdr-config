// Markdown formatting for the Notes toolbar. Each function takes the note's text and the
// selection ({start, end}, UTF-16 offsets as the editor reports them) and returns the edit:
// replace [start, end) with `insert`, then select `select`.

/** Wraps the selection in `marker` (** for bold), or unwraps it if it is already wrapped. */
export function wrap(text, { start, end }, marker) {
  const m = marker.length;
  const sel = text.slice(start, end);
  if (sel.length >= 2 * m && sel.startsWith(marker) && sel.endsWith(marker)) {
    const inner = sel.slice(m, -m);
    return { start, end, insert: inner, select: { start, end: start + inner.length } };
  }
  if (text.slice(start - m, start) === marker && text.slice(end, end + m) === marker) {
    return { start: start - m, end: end + m, insert: sel, select: { start: start - m, end: end - m } };
  }
  return { start, end, insert: marker + sel + marker, select: { start: start + m, end: end + m } };
}

function lines(text, { start, end }) {
  const from = text.lastIndexOf("\n", start - 1) + 1;
  let to = text.indexOf("\n", end > start && text[end - 1] === "\n" ? end - 1 : end);
  if (to < 0) to = text.length;
  return { from, to, rows: text.slice(from, to).split("\n") };
}

/** Adds `prefix` ("- ", "- [ ] ", "> ") to every selected line, or removes it if all have it. */
export function prefixLines(text, range, prefix) {
  const { from, to, rows } = lines(text, range);
  const all = rows.every((r) => r.startsWith(prefix));
  const out = rows.map((r) => (all ? r.slice(prefix.length) : r.startsWith(prefix) ? r : prefix + r)).join("\n");
  return { start: from, end: to, insert: out, select: { start: from, end: from + out.length } };
}

/** Cycles the selected lines through no heading, #, ## and ###. */
export function heading(text, range) {
  const { from, to, rows } = lines(text, range);
  const level = /^(#{1,6}) /.exec(rows[0])?.[1].length ?? 0;
  const next = level >= 3 ? 0 : level + 1;
  const out = rows.map((r) => (next ? "#".repeat(next) + " " : "") + r.replace(/^#{1,6} /, "")).join("\n");
  return { start: from, end: to, insert: out, select: { start: from, end: from + out.length } };
}

/** Makes the selection a link and selects the URL part to type over. */
export function link(text, { start, end }) {
  const label = text.slice(start, end) || "link";
  const insert = `[${label}](https://)`;
  const urlAt = start + label.length + 3;
  return { start, end, insert, select: { start: urlAt, end: urlAt + 8 } };
}

/** Inline code with backticks, or a fenced block when the selection spans lines. */
export function code(text, range) {
  if (!text.slice(range.start, range.end).includes("\n")) return wrap(text, range, "`");
  const { from, to } = lines(text, range);
  const body = text.slice(from, to);
  const insert = "```\n" + body + "\n```";
  return { start: from, end: to, insert, select: { start: from + 4, end: from + 4 + body.length } };
}

/** Applies an edit to plain text (what the editor ends up holding). */
export const apply = (text, e) => text.slice(0, e.start) + e.insert + text.slice(e.end);
