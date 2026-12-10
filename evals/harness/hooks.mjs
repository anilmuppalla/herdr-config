// Node module hooks: the bare names a mod imports resolve to the fakes here.
const FAKES = { herdr: "herdr.mjs", "gpui-kit": "gpui.mjs", "gpui-base": "gpui.mjs" };

export async function resolve(specifier, context, next) {
  if (FAKES[specifier]) return { url: new URL(FAKES[specifier], import.meta.url).href, shortCircuit: true };
  return next(specifier, context);
}
