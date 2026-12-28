import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { byHost, hostKeys, hosts, isType, type Placement } from "./hosts.ts";
import { moduleProblems, type ProbeImports, probeImports } from "./modules.ts";
import { permissionKeys } from "./permissions.ts";

export const read = (path: string) =>
  readFileSync(path, "utf8").replace(/\r\n/g, "\n");

/** The first 12 hex digits of a text's sha256: enough to tell versions apart, and too short for the scrubber to take for a token. */
export const fingerprint = (text: string) =>
  createHash("sha256").update(text).digest("hex").slice(0, 12);

/**
 * The hash that tells one copy of a probe from another. The deploy bakes each
 * probe's into the runner. `run` sends the local file's, the runner refuses to
 * run another copy and puts its own on every answer, and `run` compares the
 * two. It covers the file's whole text, a comment too, but not its line endings
 * (see `read`), nor another file the probe loads. The build fingerprint covers
 * it, as part of the runner's text.
 */
export const probeHash = ({ source }: Pick<Probe, "source">) =>
  fingerprint(source);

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
  /** The event a User Event probe runs in: its `@event`. */
  event?: UserEvent;
  /** What is wrong with the probe's `@event` tag, or with a User Event probe that lacks a tag it needs. */
  eventProblems: string[];
  /** Whether a User Event probe has an `@event` that is the package's: without one, a person runs it by hand. */
  hasEvent: boolean;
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

/** The events of a User Event script. */
export const userEvents = [
  "beforeLoad",
  "beforeSubmit",
  "afterSubmit",
] as const;
export type UserEvent = (typeof userEvents)[number];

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

/** The host a probe runs in: the runner itself, or a script host it is reached through. Undefined when no host runs it. */
const hostOf = (probe: Placement) =>
  hostKeys.find((key) => hosts[key].runs(probe));

/** What the table of hosts says of the host a probe runs in; for a probe that is not runnable, what it says of the runner. */
export const hostEntry = (probe: Placement) => hosts[hostOf(probe) ?? "runner"];

function parseTimeout(
  block: string,
  probe: Placement,
): Pick<Probe, "timeoutProblems" | "timeoutSeconds"> {
  const { ceiling, ceilingWhy } = hostEntry(probe);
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
      `@timeout "${value}" must be a whole number of seconds from 1 to ${ceiling}${ceilingWhy}: @timeout <seconds>`,
    );
  }
  return { timeoutProblems: [], timeoutSeconds: seconds };
}

/**
 * The event of a User Event probe, which must name one and declare `@writes`:
 * the host saves a scratch record to run it, so its role can write. One with no
 * `@event` is run by hand. On any other probe `@event` is a mistake.
 *
 * A project that `registered` the name as its own tag keeps it: the package
 * takes the tag as its own only on a User Event probe that has all it needs.
 */
function parseEvent(
  block: string,
  probe: Pick<Probe, "scriptType" | "writes">,
  registered: boolean,
): Pick<Probe, "event" | "eventProblems" | "hasEvent"> {
  const tags = [
    ...block.matchAll(/^[ \t]*\*?[ \t]*@(event)(?![\w-])[ \t]*(.*)$/gim),
  ];
  if (!isType(probe, "userevent")) {
    return {
      eventProblems:
        tags.length > 0 && !registered
          ? [
              "@event is only for a User Event probe (@scriptType UserEvent); to keep it as a tag of your own, register it with SUITESCRIPT_VERIFY_EXTRA_TAGS=event",
            ]
          : [],
      hasEvent: false,
    };
  }
  const values = tags
    .filter(([, name]) => name === "event")
    .map(([, , value = ""]) => value.trim());
  const event =
    values.length === 1
      ? userEvents.find((name) => name === values[0])
      : undefined;
  if (registered) {
    return event && probe.writes
      ? { event, eventProblems: [], hasEvent: true }
      : { eventProblems: [], hasEvent: false };
  }
  if (values.length === 0) return { eventProblems: [], hasEvent: false };
  const eventProblems = [
    ...(values.length > 1
      ? ["@event is declared more than once: a probe runs in one event"]
      : event === undefined
        ? [
            `@event "${values[0]}" is not an event: a User Event probe needs @event beforeLoad, @event beforeSubmit or @event afterSubmit`,
          ]
        : []),
    ...(probe.writes
      ? []
      : [
          "a User Event probe must declare @writes, since a scratch record is saved to run it",
        ]),
  ];
  return { ...(event ? { event } : {}), eventProblems, hasEvent: true };
}

/** A User Event probe that no host runs, so a person does. */
export const isHandRunEvent = (probe: Probe) =>
  isType(probe, "userevent") && !probe.hasEvent;

/** How to have the package run such a probe. */
export const eventHowTo =
  "declare one @event (beforeLoad, beforeSubmit or afterSubmit) and @writes";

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
const packageTags = [
  "scriptType",
  "writes",
  "param",
  "permission",
  "timeout",
  "event",
];

/** The package's own tags read anywhere in a line; the others only count at its start. */
const inlineTags = new Set(["scriptType", "writes"]);

/** What is wrong with the case of the package's own `tags` in a block: each is read only as it is spelled. */
const parseTagCase = (block: string, tags: string[]) => [
  ...new Set(
    tags.flatMap((tag) =>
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

/**
 * A probe as it reads with the package's own tags in the right case, which is
 * how it was last deployed if only their case has changed since.
 */
export const withTagCase = (
  { slug, source }: Pick<Probe, "slug" | "source">,
  extraTags: readonly string[] = [],
) =>
  parseProbe(
    slug,
    source.replace(/^\s*\/\*\*[\s\S]*?\*\//, (block) =>
      packageTags.reduce(
        (text, tag) =>
          text.replace(new RegExp(`@${tag}(?![\\w-])`, "gi"), `@${tag}`),
        block,
      ),
    ),
    extraTags,
  );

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
  const writes = tags("writes").length > 0;
  const event = parseEvent(
    block,
    { scriptType, writes },
    registered.has("event"),
  );
  const placement = {
    hasEvent: event.hasEvent,
    permissions: permissions.permissions,
    scriptType,
    writes,
  };
  // `@event` is newer than the tags a project may have of its own: on another probe, or registered, its case is the project's.
  const ownsEvent =
    isType({ scriptType }, "userevent") && !registered.has("event");
  return {
    ...parseParams(block),
    caseProblems: parseTagCase(
      block,
      packageTags.filter((tag) => tag !== "event" || ownsEvent),
    ),
    ...event,
    ...permissions,
    ...parseTimeout(block, placement),
    imports: probeImports(source),
    scriptType,
    slug,
    source,
    unknownTags,
    writes,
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

/** A RESTlet probe that declares a permission, or `@writes` with or without one: it runs in the RESTlet host, reached through its set's Suitelet slot. */
export const isRestletHosted = (probe: Placement) =>
  hostOf(probe) === "restlet-host";

/** A User Event probe: it runs in the User Event host, when its set's Suitelet slot saves a scratch record. */
export const isEventProbe = (probe: Placement) =>
  hostOf(probe) === "user-event";

/** A probe that goes through a Suitelet host slot: a Suitelet or User Event probe, or a RESTlet probe that declares a permission or `@writes`. */
export const needsSlot = (probe: Probe) =>
  isRunnable(probe) && hostOf(probe) !== "runner";

/** The runnable probes grouped by where they run. */
export const probesByHost = (probes: Probe[]) =>
  byHost((key) => probes.filter((probe) => hostOf(probe) === key));

/** A probe the runner can run, itself or through a script host. */
export const isRunnable = (probe: Probe) => hostOf(probe) !== undefined;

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
  ...probe.eventProblems,
  ...(doesNotWrite(probe) ? moduleProblems(probe.slug, probe.imports) : []),
  ...probe.unknownTags.map(
    (name) =>
      `@${name} is not a tag the package knows; register it with SUITESCRIPT_VERIFY_EXTRA_TAGS=${name}`,
  ),
];
