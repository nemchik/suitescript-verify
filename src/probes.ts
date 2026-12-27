import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { moduleProblems, type ProbeImports, probeImports } from "./modules.ts";
import { permissionKeys } from "./permissions.ts";

export const read = (path: string) =>
  readFileSync(path, "utf8").replace(/\r\n/g, "\n");

/** A parameter a probe declares with `@param <name> <pattern>`; its value is always a string. */
export interface ProbeParam {
  name: string;
  pattern: string;
}

/** A role permission a probe declares with `@permission <permkey> <level>`. */
export interface ProbePermission {
  level: PermissionLevel;
  permkey: string;
}

export interface Probe {
  /** The package's own tags written in the wrong case, which would otherwise be ignored. */
  caseProblems: string[];
  /** The modules the probe's `define` dependencies and `require` calls name. */
  imports: ProbeImports;
  /** What is wrong with the probe's `@param` tags, if anything. */
  paramProblems: string[];
  params: ProbeParam[];
  /** What is wrong with the probe's `@permission` tags, if anything. */
  permissionProblems: string[];
  permissions: ProbePermission[];
  scriptType: string;
  slug: string;
  /** The probe file's text as it was read, which is what a deploy uploads. */
  source: string;
  /** The seconds `run` waits for the probe: its `@timeout`, else the default. */
  timeoutSeconds: number;
  /** What is wrong with the probe's `@timeout` tag, if anything. */
  timeoutProblems: string[];
  /** Tags in the block that neither the package nor the project registered. */
  unknownTags: string[];
  writes: boolean;
}

/** A probe name is a lowercase slug: it ends up in a file name and the runner's fixed list. */
export const isSlug = (name: string) => /^[a-z0-9][a-z0-9-]*$/.test(name);

const paramName = /^[a-z][A-Za-z0-9]*$/;

/** The whole value must match: a declared pattern is anchored, so `[0-9]+` cannot match `1;x`. */
export const anchored = (pattern: string) =>
  new RegExp(`^(?:${pattern})$`, "u");

function parseParams(block: string): Pick<Probe, "paramProblems" | "params"> {
  const params: ProbeParam[] = [];
  const paramProblems: string[] = [];
  for (const match of block.matchAll(/^[ \t]*\*?[ \t]*@param\b[ \t]*(.*)$/gm)) {
    const line = (match[1] ?? "").trim();
    const [, name = "", pattern = ""] = /^(\S*)[ \t]*(.*)$/.exec(line) ?? [];
    if (!paramName.test(name)) {
      paramProblems.push(
        `@param "${name}" needs a name like recordType: @param <name> <pattern>`,
      );
    } else if (params.some((param) => param.name === name)) {
      paramProblems.push(`@param ${name} is declared more than once`);
    } else if (pattern === "") {
      paramProblems.push(
        `@param ${name} needs a pattern: @param ${name} <pattern>`,
      );
    } else {
      try {
        anchored(pattern);
        params.push({ name, pattern });
      } catch {
        paramProblems.push(`@param ${name} has an invalid pattern: ${pattern}`);
      }
    }
  }
  return { paramProblems, params };
}

/** How long `run` waits for a probe without a `@timeout`, unless its script type allows less. */
export const defaultTimeoutSeconds = 60;

/** The most a RESTlet probe's `@timeout` may declare: NetSuite's per-execution limit for RESTlets (unverified). */
export const maxTimeoutSeconds = 300;

/**
 * The most a Suitelet probe may declare: the runner reaches the Suitelet host
 * through `requestSuitelet`, which gave up with SSS_REQUEST_TIME_EXCEEDED at
 * about 45 seconds in a sandbox at NetSuite 2026.2. A RESTlet probe that
 * declares a permission runs behind the same call (runner, then slot, then
 * RESTlet host), and `requestRestlet` gave up at about 46 seconds, so it has
 * the same maximum.
 */
export const suiteletMaxTimeoutSeconds = 45;

/** The script a probe runs in. */
export type ProbeHost = "restlet-host" | "runner" | "suitelet";

/** What a probe's `@timeout` and its timeout message depend on: where the probe runs. */
type Route = {
  /** The most seconds `@timeout` may declare: NetSuite cuts the probe off there. */
  ceiling: number;
  /** Where the probe runs: the runner itself, the Suitelet host (through a slot) or the RESTlet host (through a slot, then `requestRestlet`). */
  host: ProbeHost;
  /** The kind of probe, as a timeout message names it. */
  label: string;
  /** Why the ceiling is what it is, when it is below the usual one. */
  why: string;
};

/** The parts of a probe that decide where it runs; `parseTimeout` needs them before the probe exists. */
type Placement = Pick<Probe, "permissions" | "scriptType" | "writes">;

/**
 * Where a probe runs decides its ceiling and how to word it: a Suitelet probe
 * and a RESTlet probe reached through a slot (it declares a permission or
 * `@writes`) go through requestSuitelet and requestRestlet; any other RESTlet
 * probe runs in the runner itself.
 */
export const routeOf = (probe: Placement): Route => {
  if (isSuitelet(probe)) {
    return {
      ceiling: suiteletMaxTimeoutSeconds,
      host: "suitelet",
      label: "a Suitelet probe",
      why: " for a Suitelet probe, since requestSuitelet gave up at about 45 seconds in a sandbox at 2026.2",
    };
  }
  if (isRestlet(probe) && needsExecutionRole(probe)) {
    return {
      ceiling: suiteletMaxTimeoutSeconds,
      host: "restlet-host",
      label: "a RESTlet probe that declares a permission or @writes",
      why: " for a RESTlet probe that declares a permission or @writes, since it runs through requestSuitelet and requestRestlet, which gave up at about 45 and 46 seconds in a sandbox at 2026.2",
    };
  }
  return {
    ceiling: maxTimeoutSeconds,
    host: "runner",
    label: "a RESTlet probe",
    why: "",
  };
};

/** The most seconds this probe's `@timeout` may declare. */
export const timeoutCeiling = (probe: Placement) => routeOf(probe).ceiling;

function parseTimeout(
  block: string,
  probe: Placement,
): Pick<Probe, "timeoutProblems" | "timeoutSeconds"> {
  const { ceiling, why } = routeOf(probe);
  const fallback = Math.min(defaultTimeoutSeconds, ceiling);
  const values = [
    ...block.matchAll(/^[ \t]*\*?[ \t]*@timeout\b[ \t]*(.*)$/gm),
  ].map((match) => (match[1] ?? "").trim());
  const [value = "", ...more] = values;
  const problem = (text: string) => ({
    timeoutProblems: [text],
    timeoutSeconds: fallback,
  });
  if (values.length === 0) {
    return { timeoutProblems: [], timeoutSeconds: fallback };
  }
  if (more.length > 0) return problem("@timeout is declared more than once");
  const seconds = /^[0-9]+$/.test(value) ? Number(value) : Number.NaN;
  if (!(seconds >= 1 && seconds <= ceiling)) {
    return problem(
      `@timeout "${value}" must be a whole number of seconds from 1 to ${ceiling}${why}: @timeout <seconds>`,
    );
  }
  return { timeoutProblems: [], timeoutSeconds: seconds };
}

/** The permission levels SDF knows, lowest first. */
export const permissionLevels = ["VIEW", "CREATE", "EDIT", "FULL"] as const;

/** One of the permission levels SDF knows. */
export type PermissionLevel = (typeof permissionLevels)[number];

/** Whether `level` is a permission level SDF knows. */
export const isPermissionLevel = (level: string): level is PermissionLevel =>
  (permissionLevels as readonly string[]).includes(level);

function parsePermissions(
  block: string,
): Pick<Probe, "permissionProblems" | "permissions"> {
  const permissions: ProbePermission[] = [];
  const permissionProblems: string[] = [];
  for (const match of block.matchAll(
    /^[ \t]*\*?[ \t]*@permission\b[ \t]*(.*)$/gm,
  )) {
    const line = (match[1] ?? "").trim();
    const [permkey = "", level = "", ...rest] = line.split(/\s+/);
    if (permkey === "" || level === "" || rest.length > 0) {
      permissionProblems.push(
        `@permission "${line}" needs a key and a level: @permission <permkey> VIEW`,
      );
    } else if (!permissionKeys.has(permkey)) {
      permissionProblems.push(
        `@permission ${permkey} is not a permission key the package knows (an SDF permkey such as LIST_CUSTJOB)`,
      );
    } else if (!isPermissionLevel(level)) {
      permissionProblems.push(
        `@permission ${permkey} ${level}: ${level} is not a permission level; use VIEW, CREATE, EDIT or FULL`,
      );
    } else if (permissions.some((p) => p.permkey === permkey)) {
      permissionProblems.push(
        `@permission ${permkey} is declared more than once`,
      );
    } else {
      permissions.push({ level, permkey });
    }
  }
  return { permissionProblems, permissions };
}

/** The tags the package gives meaning to, as they must be written. */
const packageTags = ["scriptType", "writes", "param", "permission", "timeout"];

/** The package's own tags read anywhere in a line; the others only count at its start. */
const inlineTags = new Set(["scriptType", "writes"]);

/** What is wrong with the case of the package's own tags in a block: each is read only as it is spelled. */
const parseTagCase = (block: string) => [
  ...new Set(
    packageTags.flatMap((tag) =>
      [
        ...block.matchAll(
          new RegExp(
            `${inlineTags.has(tag) ? "" : "^[ \\t]*\\*?[ \\t]*"}@(${tag})(?![\\w-])`,
            "gim",
          ),
        ),
      ]
        .filter((match) => match[1] !== tag)
        .map((match) => `@${match[1]} must be written @${tag}`),
    ),
  ),
];

/** The package's own tags, and the ordinary NetSuite and JSDoc ones it lets through. */
const builtinTags = new Set(
  [
    ...packageTags,
    "NApiVersion",
    "NScriptType",
    "NModuleScope",
    "see",
    "link",
    "example",
    "returns",
    "since",
    "deprecated",
  ].map((name) => name.toLowerCase()),
);

/**
 * Reads the tags in a probe's leading JSDoc block. A tag that is neither the
 * package's own nor in `extraTags` (registered by the project) is reported.
 */
export function parseProbe(
  slug: string,
  source: string,
  extraTags: readonly string[] = [],
): Probe {
  const block = /^\s*\/\*\*([\s\S]*?)\*\//.exec(source)?.[1] ?? "";
  const tags = (name: string) =>
    [...block.matchAll(new RegExp(`@${name}\\b[ \\t]*([^\\n*]*)`, "g"))].map(
      (match) => (match[1] ?? "").trim(),
    );
  const registered = new Set(extraTags.map((name) => name.toLowerCase()));
  const unknownTags = [
    ...new Set(
      [...block.matchAll(/^[ \t]*\*?[ \t]*@([A-Za-z][\w-]*)/gm)].map(
        (match) => match[1] ?? "",
      ),
    ),
  ].filter(
    (name) =>
      !builtinTags.has(name.toLowerCase()) &&
      !registered.has(name.toLowerCase()),
  );
  const scriptType = tags("scriptType")[0] ?? "";
  const permissions = parsePermissions(block);
  return {
    ...parseParams(block),
    caseProblems: parseTagCase(block),
    ...permissions,
    ...parseTimeout(block, {
      permissions: permissions.permissions,
      scriptType,
      writes: tags("writes").length > 0,
    }),
    imports: probeImports(source),
    scriptType,
    slug,
    source,
    unknownTags,
    writes: tags("writes").length > 0,
  };
}

export function listProbes(
  dir: string,
  extraTags: readonly string[] = [],
): Probe[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((file) => file.endsWith(".js"))
    .map((file) => file.replace(/\.js$/, ""))
    .filter(isSlug)
    .sort()
    .map((slug) => parseProbe(slug, read(join(dir, `${slug}.js`)), extraTags));
}

/** Whether a declared `@scriptType` is Suitelet, in any case. */
const isSuiteletType = (scriptType: string) =>
  scriptType.toLowerCase() === "suitelet";

export const isRestlet = (probe: Pick<Probe, "scriptType">) =>
  probe.scriptType.toLowerCase() === "restlet";

/** A Suitelet probe runs in the Suitelet host, which the runner calls. */
export const isSuitelet = (probe: Pick<Probe, "scriptType">) =>
  isSuiteletType(probe.scriptType);

/** Whether a probe that declares these permissions and `@writes` runs under an execution role: it declares a permission or writes (every writing probe holds the scratch permissions). */
export const needsExecutionRole = (
  probe: Pick<Probe, "permissions" | "writes">,
) => probe.permissions.length > 0 || probe.writes;

/** A RESTlet probe that declares a permission, or `@writes` with or without one: it runs in the RESTlet host, reached through its set's Suitelet slot. */
export const isRestletHosted = (probe: Placement) =>
  routeOf(probe).host === "restlet-host";

/** A probe that goes through a Suitelet host slot: a Suitelet probe, or a RESTlet probe that declares a permission or `@writes`. */
export const needsSlot = (probe: Probe) => routeOf(probe).host !== "runner";

/** The runnable probes grouped by where they run, the one place the three hosts are told apart. */
export const probesByHost = (probes: Probe[]) => ({
  "restlet-host": probes.filter(
    (probe) => isRestlet(probe) && routeOf(probe).host === "restlet-host",
  ),
  runner: probes.filter(
    (probe) => isRestlet(probe) && routeOf(probe).host === "runner",
  ),
  suitelet: probes.filter(isSuitelet),
});

/** A probe the runner can run, itself or through a script host. */
export const isRunnable = (probe: Probe) =>
  isRestlet(probe) || isSuitelet(probe);

/** The output a probe produced when it was verified, if it declared one. */
export function readExpect(slug: string, dir: string): unknown {
  const path = join(dir, `${slug}.expect.json`);
  return existsSync(path) ? JSON.parse(read(path)) : undefined;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Where two outputs differ, as sorted dotted paths under `path`: objects are compared key by key, anything else whole. */
export function differingPaths(
  actual: unknown,
  expected: unknown,
  path: string,
): string[] {
  if (isDeepStrictEqual(actual, expected)) return [];
  if (!isRecord(actual) || !isRecord(expected)) return [path];
  const keys = [
    ...new Set([...Object.keys(actual), ...Object.keys(expected)]),
  ].sort();
  return keys.flatMap((key) =>
    differingPaths(actual[key], expected[key], `${path}.${key}`),
  );
}

/** A JSON value with every object's keys sorted, as an expectation is written. */
export const sortKeys = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(sortKeys)
    : isRecord(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, sortKeys(value[key])]),
        )
      : value;

/** The differing paths as one phrase, naming at most ten. */
export const listDifferences = (paths: string[]) =>
  paths.length > 10
    ? `${paths.slice(0, 10).join(", ")} and ${paths.length - 10} more`
    : paths.join(", ");

/** Whether a permission level is above VIEW. */
export const aboveView = (level: string) =>
  (permissionLevels as readonly string[]).indexOf(level) >
  permissionLevels.indexOf("VIEW");

/** Whether a probe declares no `@writes` and nothing above VIEW, so the module allowlist applies to it. */
export const doesNotWrite = (probe: Pick<Probe, "permissions" | "writes">) =>
  !probe.writes && probe.permissions.every((p) => !aboveView(p.level));

/** A writing probe declares `@writes` or a level above VIEW: it only ever runs through its execution role's slot. */
export const isWriting = (probe: Pick<Probe, "permissions" | "writes">) =>
  !doesNotWrite(probe);

/** What is wrong with a probe's tags and imports, for the commands that refuse to run it; `caseProblems` are apart, since they also matter for a probe that is not runnable. */
export const tagProblems = (probe: Probe) => [
  ...probe.paramProblems,
  ...probe.permissionProblems,
  ...probe.timeoutProblems,
  ...(doesNotWrite(probe) ? moduleProblems(probe.slug, probe.imports) : []),
  ...probe.unknownTags.map(
    (name) =>
      `@${name} is not a tag the package knows; register it with SUITESCRIPT_VERIFY_EXTRA_TAGS=${name}`,
  ),
];
