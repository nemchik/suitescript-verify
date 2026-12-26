import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

const prefix = "SUITESCRIPT_VERIFY_";
const probesFolder = "probes";

/** Layout keys: the only ones the committed `.env` may hold. Each is a path in the project. */
export const layoutKeys = [
  "SUITESCRIPT_VERIFY_PROBES_DIR",
  "SUITESCRIPT_VERIFY_RESULTS_DIR",
  "SUITESCRIPT_VERIFY_SDF_DIR",
] as const;

export const resultsDirKey = "SUITESCRIPT_VERIFY_RESULTS_DIR";
/** What `init` suggests for the results folder; it is never applied without the project's say-so. */
export const suggestedResultsDir = "docs/verification/results";

/** What every command says when the results folder is not chosen: one sentence, so the commands cannot drift apart. */
export const resultsDirGuidance = `Choose where results pages live in your project, then run suitescript-verify init --results-dir <path> (${suggestedResultsDir} is the suggested value) or set ${resultsDirKey} in the committed .env.`;

/** The committed `.env` may also register extra probe tags: a comma-separated list of tag names, not a path. */
export const extraTagsKey = "SUITESCRIPT_VERIFY_EXTRA_TAGS";

/**
 * A committed setting that holds an id the platform checks. NetSuite rejects a
 * script, deployment or role id over 40 characters, prefix included (checked by
 * SDF server validation), so the pattern carries the length and a bad value
 * stops every command before a deploy can.
 */
interface IdSetting {
  key: string;
  /** The value when no layer sets one, from the other layered values. */
  fallback: (values: Record<string, string>) => string;
  pattern: RegExp;
  /** What the value should be, for the message: "is not <expects>". */
  expects: string;
}

/**
 * The committed `.env` may name the runner role: a NetSuite custom role id.
 * By default each project has its own role, named from its runner id, since a
 * deploy rewrites the role and two projects deploying one would overwrite each
 * other (ADR 0004).
 */
export const roleIdKey = "SUITESCRIPT_VERIFY_ROLE_ID";
const roleSetting: IdSetting = {
  // `customrole_` is 11 characters, so 29 more make 40; a 24-character runner id makes 35.
  expects:
    "a NetSuite custom role id like customrole_my_project (lowercase letters, digits and underscores after customrole_, 40 characters at most in all)",
  fallback: (values) => `customrole_${idValueOf(runnerSetting, values)}`,
  key: roleIdKey,
  pattern: /^customrole_[a-z0-9_]{1,29}$/,
};

/** The committed `.env` may name the runner: a short stem for its script id, deployment id and File Cabinet folder. */
export const runnerIdKey = "SUITESCRIPT_VERIFY_RUNNER_ID";
export const defaultRunnerId = "suitescript_verify";
const runnerSetting: IdSetting = {
  // `customscript_` and `customdeploy_` are 13 characters and the script-type suffix (`_rl`, `_sl`) is 3, so 24 more make 40.
  expects:
    "a runner id like my_project (a lowercase letter, then lowercase letters, digits and underscores, 24 characters at most)",
  fallback: () => defaultRunnerId,
  key: runnerIdKey,
  pattern: /^[a-z][a-z0-9_]{0,23}$/,
};

const idSettings = [roleSetting, runnerSetting];

const idValueOf = (setting: IdSetting, values: Record<string, string>) =>
  values[setting.key] || setting.fallback(values);

const tagName = /^[A-Za-z][A-Za-z0-9_-]*$/;

/** The tag names in a registration value, without the `@`; blank entries are dropped. */
export const parseTagList = (value: string) =>
  value
    .split(",")
    .map((name) => name.trim().replace(/^@/, ""))
    .filter((name) => name !== "");

/** One thing wrong with the configuration. The message names a key or file and never holds a value. */
export interface Problem {
  message: string;
}

export interface Config {
  /** The folder holding `.env` and `.env.local` (default `verification`, moved with `--dir`). */
  root: string;
  probesDir: string;
  /** Where results pages go, from SUITESCRIPT_VERIFY_RESULTS_DIR. No default: the project chooses. */
  resultsDir: string | undefined;
  sdfDir: string;
  /** The runner's role id, from SUITESCRIPT_VERIFY_ROLE_ID (default `customrole_<runner id>`). */
  roleId: string;
  /** The runner's name stem, from SUITESCRIPT_VERIFY_RUNNER_ID (default `suitescript_verify`). */
  runnerId: string;
  /** Probe tags registered beyond the package's own, from SUITESCRIPT_VERIFY_EXTRA_TAGS. */
  extraTags: string[];
  /** Every SUITESCRIPT_VERIFY_ value after layering, for the commands that need one. */
  values: Record<string, string>;
  problems: Problem[];
}

const unquote = (raw: string) => {
  const value = raw.trim();
  const quote = value[0];
  if (
    value.length >= 2 &&
    (quote === '"' || quote === "'") &&
    value.endsWith(quote)
  ) {
    return value.slice(1, -1);
  }
  return value;
};

/** Reads `NAME=value` lines; comments and other lines are ignored. */
export function parseEnv(text: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(
      line,
    );
    if (match) values.set(match[1] ?? "", unquote(match[2] ?? ""));
  }
  return values;
}

function readEnvFile(path: string): Map<string, string> {
  return existsSync(path)
    ? parseEnv(readFileSync(path, "utf8"))
    : new Map<string, string>();
}

/**
 * Whether `folder` already looks like a verification folder: a `probes`
 * folder, or a `.env` holding `SUITESCRIPT_VERIFY_` keys. Run from there
 * without `--dir .`, the package would look for a nested one.
 */
export function looksLikeVerificationFolder(folder: string): boolean {
  return (
    existsSync(join(folder, probesFolder)) ||
    [...readEnvFile(join(folder, ".env")).keys()].some((key) =>
      key.startsWith(prefix),
    )
  );
}

export const insideProject = (project: string, path: string) => {
  const rel = relative(project, resolve(project, path));
  return !isAbsolute(rel) && rel.split(/[\\/]/)[0] !== "..";
};

/** A value a person would not write as a folder: a PEM block, a JWT or a long token. */
const looksSecret = (value: string) =>
  /-----BEGIN /.test(value) ||
  /^eyJ[\w-]+\.[\w-]+\.[\w-]+$/.test(value) ||
  /^[A-Za-z0-9+_=-]{32,}$/.test(value);

const idProblem = (setting: IdSetting, file: string) => ({
  message: `${setting.key} in ${file} is not ${setting.expects}.`,
});

/** Checks the committed `.env` against the allowlist. Messages name the key, never the value. */
function checkCommitted(
  project: string,
  committed: Map<string, string>,
  file: string,
): Problem[] {
  const problems: Problem[] = [];
  for (const [key, value] of committed) {
    const idSetting = idSettings.find((setting) => setting.key === key);
    if (idSetting) {
      // The pattern is the whole check: a valid id may be long enough to look like a token.
      if (!idSetting.pattern.test(value)) {
        problems.push(idProblem(idSetting, file));
      }
    } else if (key === extraTagsKey) {
      if (!parseTagList(value).every((name) => tagName.test(name))) {
        problems.push({
          message: `${key} in ${file} is not a comma-separated list of tag names like flavor,other.`,
        });
      } else if (looksSecret(value)) {
        problems.push({
          message: `${key} in ${file} looks like a secret, not a list of tag names. The committed file is public: move a secret to .env.local.`,
        });
      }
    } else if (!(layoutKeys as readonly string[]).includes(key)) {
      problems.push({
        message: `${key} in ${file} is not a layout key. The committed file holds layout only (${[...layoutKeys, extraTagsKey, ...idSettings.map((setting) => setting.key)].join(", ")}); put anything else in .env.local or the process environment.`,
      });
    } else if (!insideProject(project, value)) {
      problems.push({
        message: `${key} in ${file} points outside the project. Use a path inside the project.`,
      });
    } else if (looksSecret(value)) {
      problems.push({
        message: `${key} in ${file} looks like a secret, not a path. The committed file is public: move a secret to .env.local.`,
      });
    }
  }
  return problems;
}

/** Whether git ignores or tracks a file, given relative to the project. Outside a repository nothing can be committed, so it counts as ignored. */
export function gitState(project: string, file: string) {
  const succeeds = (...args: string[]) =>
    spawnSync("git", args, { cwd: project, encoding: "utf8" }).status === 0;
  if (!succeeds("rev-parse", "--is-inside-work-tree")) {
    return { ignored: true, tracked: false };
  }
  return {
    ignored: succeeds("check-ignore", "-q", "--", file),
    tracked: succeeds("ls-files", "--error-unmatch", "--", file),
  };
}

/** `.env.local` holds credentials: it must be gitignored and never tracked. */
function checkLocalIgnored(project: string, localFile: string): Problem[] {
  const rel = relative(project, localFile).replaceAll("\\", "/");
  const { ignored, tracked } = gitState(project, rel);
  const problems: Problem[] = [];
  if (tracked) {
    problems.push({
      message: `${rel} is tracked by git, so its credentials are in the repository. Run git rm --cached ${rel} and rotate what it held.`,
    });
  }
  if (!ignored) {
    problems.push({
      message: `${rel} is not gitignored. Add it to .gitignore before saving any value: it holds credentials.`,
    });
  }
  return problems;
}

/**
 * Layers defaults, the committed `.env`, the gitignored `.env.local` and the
 * process environment (later wins). The root of the env files is `dir`
 * (default `verification`), relative to the project.
 */
export function loadConfig(
  project: string,
  dir: string | undefined,
  processEnv: NodeJS.ProcessEnv = process.env,
): Config {
  const root = resolve(project, dir ?? "verification");
  const envFile = join(root, ".env");
  const localFile = join(root, ".env.local");
  const committed = readEnvFile(envFile);
  const values: Record<string, string> = {};
  const layers: Iterable<[string, string | undefined]>[] = [
    committed,
    readEnvFile(localFile),
    Object.entries(processEnv),
  ];
  for (const layer of layers) {
    for (const [key, value] of layer) {
      if (key.startsWith(prefix) && value !== undefined) values[key] = value;
    }
  }
  const path = (key: string, fallback: string) =>
    resolve(project, values[key] || fallback);
  const idValue = (setting: IdSetting) => idValueOf(setting, values);
  // The committed file reports its own bad value; this covers .env.local and the
  // environment. A default is not checked: a bad runner id is reported once, as itself.
  const idProblems = idSettings.flatMap((setting) => {
    const committedValue = committed.get(setting.key);
    return !values[setting.key] ||
      setting.pattern.test(idValue(setting)) ||
      (committedValue !== undefined && !setting.pattern.test(committedValue))
      ? []
      : [idProblem(setting, ".env.local or the environment")];
  });
  const shown = relative(project, envFile).replaceAll("\\", "/");
  return {
    extraTags: parseTagList(values[extraTagsKey] ?? ""),
    probesDir: path("SUITESCRIPT_VERIFY_PROBES_DIR", join(root, probesFolder)),
    problems: [
      ...checkCommitted(project, committed, shown),
      ...checkLocalIgnored(project, localFile),
      ...idProblems,
    ],
    resultsDir: values[resultsDirKey]
      ? resolve(project, values[resultsDirKey])
      : undefined,
    roleId: idValue(roleSetting),
    root,
    runnerId: idValue(runnerSetting),
    sdfDir: path("SUITESCRIPT_VERIFY_SDF_DIR", join(root, "sdf")),
    values,
  };
}
