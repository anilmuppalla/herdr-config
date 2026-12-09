// Cmd-click on a web link: ask which browser opens it (main.js draws the choice).
import { openOverlay } from "herdr";

export function handleLink({ link }) {
  if (link.kind !== "url") return "pass";
  openOverlay({ mod: "my-link-open", kind: "popup", width: 230, height: 72, props: { url: link.url } });
  return "handled";
}
