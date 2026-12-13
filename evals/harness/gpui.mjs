// A fake `gpui-kit` / `gpui-base`. Every builder call returns the same element, which keeps
// its id, children and click handlers, so an eval can find a row by id and click it.

class El {
  constructor(text) { this.ids = []; this.kids = text == null ? [] : [String(text)]; this.handlers = {}; this.calls = []; }
}

function element(text) {
  const el = new El(text);
  const proxy = new Proxy(el, {
    get(target, name) {
      if (name in target) return target[name];
      if (name === "then") return undefined;
      return (...args) => {
        target.calls.push([name, ...args]);
        if (name === "id") target.ids.push(args[0]);
        else if (name === "child") target.kids.push(args[0]);
        else if (name === "children") target.kids.push(...(args[0] ?? []));
        else if (name === "when") { if (args[0]) args[1](proxy); }
        else if (name === "when_some") { if (args[0] != null) args[1](proxy, args[0]); }
        else if (name === "on_click") target.handlers.click = args[0];
        else if (name === "on_mouse_down") target.handlers[`down:${args[0]}`] = args[1];
        else if (name.startsWith("on_")) target.handlers[name] = args.at(-1);
        return proxy;
      };
    },
  });
  return proxy;
}

export class View {}
export const div = () => element();
export const h_flex = () => element();
export const v_flex = () => element();
export const svg = () => element();
export const image = () => element();
export const list = () => element();
export const uniform_list = () => element();
export const v_virtual_list = () => element();
export const h_virtual_list = () => element();
export const Scrollbar = { vertical: () => element(), horizontal: () => element(), new: () => element() };
export const ScrollHandle = { new: () => ({ scroll_to_item() {}, offset: () => ({ x: 0, y: 0 }), content_size: () => ({ width: 0, height: 0 }), viewport_size: () => ({ width: 0, height: 0 }) }) };
// A text state that holds its value and selection like Herdr's. `replace` and `set_value`
// change the text without events; an eval fires them with `state.emit("change", cx)`.
const state = (options = {}) => {
  let value = options.value ?? "", sel = { start: 0, end: 0 };
  const handlers = {};
  return {
    options, value: () => value, set_value(v) { value = String(v); },
    selected_range: () => sel, set_selected_range(r) { sel = { start: r.start, end: r.end }; },
    replace(text) { value = value.slice(0, sel.start) + text + value.slice(sel.end); sel = { start: sel.start + text.length, end: sel.start + text.length }; },
    on(name, fn) { handlers[name] = fn; return true; }, emit: (name, cx) => handlers[name]?.({}, cx),
    set_placeholder() {}, focus() {}, blur() {}, release() {}, set_soft_wrap() {}, set_tab_size() {},
  };
};
export const InputState = { new: state };
export const TextareaState = { new: state };
export const EditorState = { new: state };
export const Input = { new: () => element() };
export const Textarea = { new: () => element() };
export const Editor = { new: () => element() };
export const TextView = { markdown: (_id, text) => element(text) };
export const Button = { new: () => element() };

/** Every element under `root` (depth first), itself included. */
export function walk(root, out = []) {
  if (root instanceof Object && Array.isArray(root.kids)) {
    out.push(root);
    for (const k of root.kids) walk(k, out);
  }
  return out;
}

/** The element with this id under `root`, or undefined. */
export const byId = (root, id) => walk(root).find((el) => el.ids.includes(id));

/** All the text under an element. */
export const text = (root) => walk(root).flatMap((el) => el.kids.filter((k) => typeof k === "string")).join(" ");

/** Clicks the element with this id: its on_click, else its left on_mouse_down. */
export function click(root, id, cx) {
  const el = byId(root, id);
  if (!el) throw new Error(`no element with id ${id}; ids: ${walk(root).flatMap((e) => e.ids).join(", ")}`);
  const fn = el.handlers.click ?? el.handlers["down:left"];
  if (!fn) throw new Error(`element ${id} has no click handler`);
  return fn({}, cx);
}
