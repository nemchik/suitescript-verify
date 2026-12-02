import { readFileSync } from "node:fs";
import { join } from "node:path";

const shared = readFileSync(
  join(import.meta.dirname, "../../templates/hostshared.template.js"),
  "utf8",
);

/**
 * Loads a generated script with a stubbed `define`, handing its factory the
 * given modules in order. A script that depends on `./hostshared` (the helpers
 * the two hosts share, a file with no placeholders) gets it as its last module,
 * built over the first module given (the runtime), so a test names only the
 * modules it cares about.
 */
export function load<T>(source: string, ...modules: unknown[]): T {
  let deps: string[] = [];
  let factory: ((...m: unknown[]) => T) | undefined;
  new Function("define", source)((d: string[], f: typeof factory) => {
    deps = d;
    factory = f;
  });
  if (!factory) throw new Error("no define");
  const last = deps.length - 1;
  if (deps[last] !== "./hostshared") return factory(...modules);
  let helpers: unknown;
  new Function("define", shared)((_d: string[], f: (r: unknown) => unknown) => {
    helpers = f(modules[0]);
  });
  const given = modules.slice(0, last);
  given.length = last;
  return factory(...given, helpers);
}
