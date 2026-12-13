// Markdown formatting for the Notes toolbar. Each function takes the note's text and the
// selection ({start, end}, UTF-16 offsets as the editor reports them) and returns the edit:
// replace [start, end) with `insert`, then select `select`.

// How many `ch` run from `at` going left (step -1) or right (step 1).
function run(text, at, step, ch) {
  let n = 0;
  while (text[at + n * step] === ch) n++;
  return n;
}

// Whether a run of n stars (or backticks) includes this marker: a single marker means
// italic when the run is odd (*, ***), a double means bold when it is 2 or more.
const includes = (n, m) => (m === 1 ? n % 2 === 1 : n >= 2);

/** Wraps the selection in `marker` (** for bold), or unwraps it if it is already wrapped. */
export function wrap(text, { start, end }, marker) {
  const m = marker.length, ch = marker[0];
  const sel = text.slice(start, end);
  const inL = run(sel, 0, 1, ch), inR = run(sel, sel.length - 1, -1, ch);
  if (inL < sel.length && includes(inL, m) && includes(inR, m)) {
    const inner = sel.slice(m, -m);
    return { start, end, insert: inner, select: { start, end: start + inner.length } };
  }
  if (includes(run(text, start - 1, -1, ch), m) && includes(run(text, end, 1, ch), m)) {
    return { start: start - m, end: end + m, insert: sel, select: { start: start - m, end: end - m } };
  }
  return { start, end, insert: marker + sel + marker, select: { start: start + m, end: end + m } };
}

function lines(text, { start, end }) {
  const from = start === 0 ? 0 : text.lastIndexOf("\n", start - 1) + 1;
  let to = text.indexOf("\n", end > start && text[end - 1] === "\n" ? end - 1 : end);
  if (to < 0) to = text.length;
  to = Math.max(to, from);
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

// The longest run of backticks in `text`.
function ticks(text) {
  let most = 0, n = 0;
  for (const ch of text) { n = ch === "`" ? n + 1 : 0; if (n > most) most = n; }
  return most;
}

/** Inline code with backticks, or a fenced block when the selection spans lines. A selected
 *  code span is unwrapped. Backticks in or right next to the selection become part of it,
 *  with a longer fence, so the result is one code span. */
export function code(text, range) {
  if (range.start === range.end) return wrap(text, range, "`");
  if (!text.slice(range.start, range.end).includes("\n")) {
    let start = range.start, end = range.end;
    while (text[start - 1] === "`") start--;
    while (text[end] === "`") end++;
    const sel = text.slice(start, end);
    const lead = run(sel, 0, 1, "`"), trail = run(sel, sel.length - 1, -1, "`");
    const inner0 = sel.slice(lead, -lead);
    // One span only when no run inside could close it early, as in `a` and `b`.
    const oneSpan = lead && lead === trail && sel.length > 2 * lead && !(inner0.match(/`+/g) ?? []).some((r) => r.length === lead);
    if (oneSpan) {
      let inner = inner0;
      if (inner.length > 2 && inner.startsWith(" ") && inner.endsWith(" ") && inner.trim()) inner = inner.slice(1, -1);
      return { start, end, insert: inner, select: { start, end: start + inner.length } };
    }
    const fence = "`".repeat(ticks(sel) + 1), pad = /^`|`$/.test(sel) ? " " : "";
    const insert = fence + pad + sel + pad + fence, at = start + fence.length + pad.length;
    return { start, end, insert, select: { start: at, end: at + sel.length } };
  }
  const { from, to } = lines(text, range);
  const body = text.slice(from, to), fence = "`".repeat(Math.max(3, ticks(body) + 1));
  const insert = fence + "\n" + body + "\n" + fence, at = from + fence.length + 1;
  return { start: from, end: to, insert, select: { start: at, end: at + body.length } };
}

/** Applies an edit to plain text (what the editor ends up holding). */
export const apply = (text, e) => text.slice(0, e.start) + e.insert + text.slice(e.end);
