import { readFileSync } from "node:fs";
import { join } from "node:path";

const shared = readFileSync(
  join(import.meta.dirname, "../../templates/hostshared.template.js"),
  "utf8",
);

/**
 * The fake NetSuite's custom record permissions, as the platform behaves
 * (sandbox, 2026.2): a role's custom record permission is stored under the
 * record type's internal id and `getPermission` reads it only as
 * `LIST_CUSTRECORDENTRY<internal id>`. A custom record's script id gives NONE
 * without throwing. The internal id is in the record URL `N/url` resolves.
 * Tests describe a role by script id (`held["customrecord_x_sc"]`); this fake
 * keeps them from being read that way. Set `fakeNetSuite.lookupFails` to make
 * the `N/url` lookup throw.
 */
export const fakeNetSuite = { lookupFails: false };

const wrapRuntime = (runtime: unknown) => {
  const types = new Map<string, string>();
  const ids = new Map<string, number>();
  const url = {
    resolveRecord: ({ recordType }: { recordType: string }) => {
      if (fakeNetSuite.lookupFails) {
        throw Object.assign(new Error("no record type"), {
          name: "SSS_INVALID_RECORD_TYPE",
        });
      }
      const key = recordType.toLowerCase();
      if (!ids.has(key)) ids.set(key, 1000 + ids.size);
      types.set(`LIST_CUSTRECORDENTRY${ids.get(key)}`, recordType);
      return `/app/common/custom/custrecordentry.nl?rectype=${ids.get(key)}`;
    },
  };
  const real = runtime as {
    getCurrentUser?: () => {
      getPermission: (o: { name: string }) => number;
    };
  };
  if (!real || typeof real.getCurrentUser !== "function") {
    return { runtime, url };
  }
  const wrapped = {
    ...real,
    getCurrentUser: () => {
      const user = real.getCurrentUser?.();
      return {
        ...user,
        getPermission: ({ name }: { name: string }) => {
          if (name.toLowerCase().startsWith("customrecord")) return 0;
          const known = types.get(name);
          return user?.getPermission({ name: known ?? name }) ?? 0;
        },
      };
    },
  };
  return { runtime: wrapped, url };
};

/** Every module `loadShared` made, so `load` knows one from a probe. */
const sharedModules = new WeakSet<object>();

/** The run sequence's module over a runtime, as a generated script gets it. */
export const loadShared = (runtime: unknown): Record<string, unknown> => {
  let made: Record<string, unknown> = {};
  new Function("define", shared)(
    (_d: string[], f: (r: unknown, u: unknown) => typeof made) => {
      const fake = wrapRuntime(runtime);
      made = f(fake.runtime, fake.url);
    },
  );
  sharedModules.add(made);
  return made;
};

/**
 * Loads a generated script with a stubbed `define`, handing its factory the
 * given modules in order. A script that depends on `./hostshared` (the run
 * sequence, a file with no placeholders) gets it as its last module,
 * built over the first module given (the runtime), so a test names only the
 * modules it cares about. A test that shares it with a probe hands it in, in
 * its place.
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
  const helpers =
    modules.find((m) => sharedModules.has(m as object)) ??
    loadShared(modules[0]);
  const given = modules.slice(0, last);
  given.length = last;
  return factory(...given, helpers);
}
