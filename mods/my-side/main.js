import { View, div } from "gpui-kit";
import { theme, spaces } from "herdr";

// Shown in the side panel while my-tabs starts the space's side chat, or for a space on
// another machine, where side chats don't run yet.
export default class Side extends View {
  render() {
    const t = theme();
    const remote = spaces().find(p => p.active)?.machine;
    return div().size_full().flex().items_center().justify_center().p(16).bg(t.background)
      .text_size(12).text_color(t.muted)
      .child(remote ? "The orchestrator runs only for spaces on this computer for now." : "Starting the orchestrator…");
  }
}
