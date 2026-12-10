// Loads a mod's JavaScript under Node with fake `herdr`, `gpui-kit` and `gpui-base` modules,
// so an eval can give it spaces, agents and terminals and see what it runs.
// Use: node --import ./evals/harness/register.mjs --test evals/*.test.mjs
import { register } from "node:module";

register("./hooks.mjs", import.meta.url);
