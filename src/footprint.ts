import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "./config.ts";
import type { Check } from "./doctor.ts";
import { type ScriptType, scriptNames } from "./netsuite.ts";
import { isRunnable, listProbes } from "./probes.ts";
import { deploymentIds, runnerPrefix } from "./roles.ts";
import { callSuiteql } from "./run.ts";
import { scratchFolderName, scratchRecordId } from "./scratch.ts";
import { requireSandbox, suitecloud } from "./shared.ts";

/**
 * What one runner id has put in the sandbox, read with the SuiteCloud CLI's
 * read-only `object:list` and `file:list` through the SDF login. The list has
 * two parts: what the next deploy recreates, and what deleting means setting
 * up again.
 */
export interface Footprint {
  /** Deployments of the scripts found: the runner's, the Suitelet host's slots and the RESTlet host's. */
  deployments: string[];
  /** The runner's files in its folder, probes included, the scratch folder's apart: a stale probe file or an old root `runner.js` marked. */
  files: { path: string; stale: boolean }[];
  /** Execution roles found: the generated roles that hold a probe's permissions. */
  executionRoles: string[];
  /** Whether the runner's role is in the account. */
  runnerRole: boolean;
  scratchFiles: string[];
  scratchRecord: boolean;
  scripts: string[];
}

/** The object types `object:list` is asked for: the scripts, the scratch record type and the roles. */
const objectTypes = ["restlet", "suitelet", "customrecordtype", "role"];

/** Every custom object id (`customscript_…`, `customrole_…`, `customrecord_…`) in the CLI's output, lower-cased. */
export const objectIds = (output: string): Set<string> =>
  new Set(
    [...output.matchAll(/\b(custom(?:script|role|record)_[a-z0-9_]+)\b/gi)].map(
      (match) => (match[1] ?? "").toLowerCase(),
    ),
  );

/** Every File Cabinet path in the CLI's output (lines or words that start with `/SuiteScripts/`). */
export const filePaths = (output: string): string[] =>
  [...output.matchAll(/(\/SuiteScripts\/[^\s"',]+)/g)].map(
    (match) => match[1] ?? "",
  );

const folderOf = (config: Config) =>
  `/SuiteScripts/${scriptNames(config.runnerId, "rl").folder}`;

/** Whether `id` is one of this runner id's execution roles (never the runner's own role). */
export const isExecutionRoleId = (config: Config, id: string) =>
  id !== config.roleId &&
  new RegExp(`^customrole_${runnerPrefix(config.runnerId)}_[0-9a-f]{8}$`).test(
    id,
  );

/** The slugs of the probes this project would deploy now. */
const currentSlugs = (config: Config) =>
  new Set(
    listProbes(config.probesDir, config.extraTags)
      .filter(isRunnable)
      .map((probe) => probe.slug),
  );

/** The slug of a probe file's path in the account's probes folder, if it is one. */
const probeSlugOf = (path: string) => /\/probes\/([^/]+)\.js$/.exec(path)?.[1];

/** Runs a read-only listing command, quietly; undefined when it failed. */
async function list(config: Config, args: string[]) {
  try {
    const { output, status } = await suitecloud(process.cwd(), config, args, {
      quiet: true,
    });
    return status === 0 ? output : undefined;
  } catch {
    return undefined;
  }
}

/** The probe file paths in the account's probes folder, listed once; undefined when the listing failed. */
async function listProbeFiles(config: Config): Promise<string[] | undefined> {
  const output = await list(config, [
    "file:list",
    "--folder",
    `${folderOf(config)}/probes`,
  ]);
  return output === undefined ? undefined : filePaths(output);
}

/** Whether a probe file path has no probe in this project now. */
const isStale = (slugs: Set<string>, path: string) => {
  const slug = probeSlugOf(path);
  return slug !== undefined && !slugs.has(slug);
};

/** The probe files in the account's probes folder that no probe in this project has now. */
export async function staleProbeFiles(
  config: Config,
): Promise<string[] | undefined> {
  const paths = await listProbeFiles(config);
  const slugs = currentSlugs(config);
  return paths?.filter((path) => isStale(slugs, path));
}

/** Reads the footprint of this runner id; undefined when a listing failed. */
export async function readFootprint(
  config: Config,
): Promise<Footprint | undefined> {
  const folder = folderOf(config);
  const objects = await list(config, ["object:list", "--type", ...objectTypes]);
  // `file:list` is recursive: the root listing holds the probes too.
  const root = await list(config, ["file:list", "--folder", folder]);
  const scratch = await list(config, [
    "file:list",
    "--folder",
    `${folder}/${scratchFolderName}`,
  ]);
  if (objects === undefined || root === undefined || scratch === undefined) {
    return undefined;
  }
  const ids = objectIds(objects);
  const names = (type: ScriptType) => scriptNames(config.runnerId, type);
  const scripts = (["rl", "sl", "rh"] as const)
    .map((type) => names(type).scriptId)
    .filter((id) => ids.has(id));
  // A 1.x runner under the same id, which may still be deployed.
  const oldRunner = `customscript_${config.runnerId}_runner`;
  if (ids.has(oldRunner)) scripts.push(oldRunner);
  const deployments = (["rl", "sl", "rh"] as const).flatMap((type) =>
    ids.has(names(type).scriptId) ? deploymentIds(config.runnerId, type) : [],
  );
  const slugs = currentSlugs(config);
  const scratchPrefix = `${folder}/${scratchFolderName}/`;
  const isStaleFile = (path: string) =>
    path === `${folder}/runner.js` ||
    (probeSlugOf(path) !== undefined && !slugs.has(probeSlugOf(path) ?? ""));
  return {
    deployments,
    executionRoles: [...ids]
      .filter((id) => isExecutionRoleId(config, id))
      .sort(),
    files: [...new Set(filePaths(root))]
      .filter((path) => !path.startsWith(scratchPrefix))
      .map((path) => ({ path, stale: isStaleFile(path) })),
    runnerRole: ids.has(config.roleId),
    scratchFiles: filePaths(scratch),
    scratchRecord: ids.has(scratchRecordId(config.runnerId)),
    scripts,
  };
}

/** What deleting each of these costs: the second list's entries after the runner's role. */
const setupAgain = [
  "the certificate mappings (the runner's and the SDF login's): revoking one removes that access; setting up again means a new key pair and mapping, and `setup-ci` again for the SDF pair, each a maintainer's step (Setup > Integration > Manage Authentication > OAuth 2.0 Client Credentials (M2M) Setup)",
  "the integration record: its client id goes with it, so setting up again means a new client id in .env.local and both mappings",
  "Oracle's SuiteCloud Development Integration: Oracle's own record, which every SDF login in the account uses; deleting it breaks them all until the maintainer sets it up again, which is the one-time browser login (suitescript-verify setup-ci)",
];

/** The inventory as `cleanup` prints it, in the order a deletion must go. */
export function formatFootprint(config: Config, found: Footprint): string {
  const none = (items: unknown[]) => (items.length > 0 ? "" : " (none found)");
  const lines = [
    `Footprint of the runner id "${config.runnerId}" in the sandbox (read with object:list and file:list).`,
    "",
    "Safe to delete, because the next deploy recreates it (in deletion order):",
    `  Deployments${none(found.deployments)}:`,
    ...found.deployments.map((id) => `    ${id}`),
    `  Scripts${none(found.scripts)}:`,
    ...found.scripts.map((id) => `    ${id}`),
    `  Files${none(found.files)}:`,
    ...found.files.map(
      ({ path, stale }) =>
        `    ${path}${stale ? (path.endsWith("/runner.js") ? "  (stale: an old runner.js, which the runner no longer uses)" : "  (stale probe file: no probe in this project has it)") : ""}`,
    ),
    "  Scratch record type and folder:",
    `    ${found.scratchRecord ? scratchRecordId(config.runnerId) : "(no scratch record type found)"}`,
    `    ${folderOf(config)}/${scratchFolderName}${found.scratchFiles.length > 0 ? ` (holds ${found.scratchFiles.length} file(s))` : ""}`,
    `  Execution roles${none(found.executionRoles)}:`,
    ...found.executionRoles.map((id) => `    ${id}`),
    "",
    "Deleting these means setting up again:",
    `  - the runner's role ${config.roleId}${found.runnerRole ? "" : " (not found)"}: the next deploy writes it again, but setting up again means a new role created by hand, a new key pair and a new mapping`,
    ...setupAgain.map((text) => `  - ${text}`),
  ];
  return lines.join("\n");
}

/**
 * The execution roles this checkout's generated `Objects` folder holds written
 * inactive: roles a deploy retired or `cleanup` switched off. Read from the
 * folder with no account call, so it reflects this checkout only.
 */
export function inactiveExecutionRoles(config: Config): number {
  const objects = join(config.sdfDir, "src", "Objects");
  if (!existsSync(objects)) return 0;
  return readdirSync(objects).filter(
    (file) =>
      file.endsWith(".xml") &&
      isExecutionRoleId(config, file.replace(/\.xml$/, "")) &&
      readFileSync(join(objects, file), "utf8").includes(
        "<isinactive>T</isinactive>",
      ),
  ).length;
}

/** The count line and the warnings `doctor` adds, whether or not the deployed runner passes its self-check. */
export async function footprintChecks(config: Config): Promise<Check[]> {
  const checks: Check[] = [];
  const stale = await staleProbeFiles(config);
  let warnings: string[] | undefined;
  let unread: string | undefined;
  try {
    const records = await callSuiteql(
      requireSandbox(config),
      "SELECT scriptid FROM customrecordtype WHERE accesstype = 'NONENEEDED' AND isinactive = 'F'",
    );
    warnings = records.map((row) => String(row.scriptid).toLowerCase()).sort();
  } catch (error) {
    unread = error instanceof Error ? error.message : String(error);
  }
  checks.push({
    name: `Stale probe files: ${stale === undefined ? "not read" : stale.length}; inactive execution roles: ${inactiveExecutionRoles(config)} (counted in this checkout's generated folder; cleanup leaves roles inactive and the next deploy makes current ones active)`,
    ok: true,
  });
  if (unread !== undefined) {
    checks.push({
      name: `Custom record types could not be read: ${unread}`,
      next: "The warnings about record types that need no permission were not checked. Run doctor again once the SuiteQL query works.",
      ok: true,
      warn: true,
    });
  }
  const scratchId = scratchRecordId(config.runnerId);
  for (const id of warnings ?? []) {
    if (id === scratchId) {
      checks.push({
        name: `The scratch record type ${id} needs no permission to access`,
        next: "Any role can read and write its records, so a probe that does not write could change them. It is meant to be protected by a permission list: deploy again to restore it. Nothing here changed it.",
        ok: true,
        warn: true,
      });
      continue;
    }
    checks.push({
      name: `Custom record type ${id} needs no permission to access`,
      next: "Any role can read and write its records. Set its access to use a permission list if it holds anything that is not meant for every role. Nothing here changed it.",
      ok: true,
      warn: true,
    });
  }
  return checks;
}
