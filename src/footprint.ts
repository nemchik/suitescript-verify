import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "./config.ts";
import type { Check } from "./doctor.ts";
import { hostKeys, hosts, runnerFolder, scriptNames } from "./hosts.ts";
import { isRunnable, listProbes, probesByHost } from "./probes.ts";
import { planSlots, runnerPrefix, runnerRolePermissions } from "./roles.ts";
import { callSuiteql } from "./run.ts";
import { scratchFolderName, scratchRecordId } from "./scratch.ts";
import { type DeploySnapshot, optionalScripts, sentScripts } from "./sdf.ts";
import { requireSandbox, suitecloud } from "./shared.ts";

/**
 * What one runner id has put in the sandbox, read with the SuiteCloud CLI's
 * read-only `object:list` and `file:list` through the SDF login. The list has
 * two parts: what the next deploy recreates, and what deleting means setting
 * up again.
 */
export interface Footprint {
  /** Deployments of the hosts whose script was found, in the order of the table of hosts. */
  deployments: string[];
  /** The runner's files in its folder, probes included, the scratch folder's apart: a stale probe file or an old root `runner.js` marked. */
  files: { path: string; stale: "probe" | "runner" | false }[];
  /** Execution roles found: the generated roles that hold a probe's permissions. */
  executionRoles: string[];
  /** Whether the runner's role is in the account. */
  runnerRole: boolean;
  scratchFiles: string[];
  scratchRecord: boolean;
  scripts: string[];
}

/** The object types `object:list` is asked for: the scripts, the scratch record type and the roles. */
const objectTypes = [
  ...new Set(hostKeys.map((key) => hosts[key].objectType)),
  "customrecordtype",
  "role",
];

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
  `/SuiteScripts/${runnerFolder(config.runnerId)}`;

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

/** The paths in the runner's folder and the folders in it (`file:list` is recursive), listed once; undefined when the listing failed. */
async function listRunnerFiles(config: Config): Promise<string[] | undefined> {
  const output = await list(config, [
    "file:list",
    "--folder",
    folderOf(config),
  ]);
  return output === undefined ? undefined : filePaths(output);
}

/** Whether a probe file path has no probe in this project now. */
const isStale = (slugs: Set<string>, path: string) => {
  const slug = probeSlugOf(path);
  return slug !== undefined && !slugs.has(slug);
};

/** The probe files among the runner's that no probe in this project has now. */
function staleProbeFiles(config: Config, paths: string[]) {
  const slugs = currentSlugs(config);
  return paths.filter(
    (path) =>
      path.startsWith(`${folderOf(config)}/probes/`) && isStale(slugs, path),
  );
}

/**
 * A warning for each optional script whose file is in the account, but that no
 * probe here needs and nothing sent from here: another checkout deployed it, and
 * a deploy from here does not switch it off. The files cannot tell whether it is
 * still on.
 */
function strayScripts(config: Config, paths: string[]): Check[] {
  const hosted = probesByHost(listProbes(config.probesDir, config.extraTags));
  const sent = sentScripts(config.sdfDir, config.runnerId);
  return optionalScripts(config.runnerId)
    .filter(
      ({ id, key }) =>
        hosted[key].length === 0 &&
        !sent.has(id) &&
        paths.includes(`${folderOf(config)}/${hosts[key].file}`),
    )
    .map(({ key }) => ({
      name: `The ${hosts[key].name}'s deployment ${scriptNames(config.runnerId, key).deployId} may still be on: its file is in the sandbox, but no probe here needs it and it was not deployed from here`,
      next: "Another checkout with this runner id deployed it, and a deploy from here does not switch it off. If that checkout still uses it, leave it. Otherwise the user runs cleanup --approved, which switches it off, then deploy --approved. Deploys from here keep it off from then on.",
      ok: true,
      warn: true,
    }));
}

/** What the listings gave: the ids of every script, record type and role, and the footprint of this runner id. Each is undefined when a listing it needs failed. */
export interface Listed {
  footprint: Footprint | undefined;
  ids: Set<string> | undefined;
}

/** Lists what is in the account. */
export async function readFootprint(config: Config): Promise<Listed> {
  const folder = folderOf(config);
  const objects = await list(config, ["object:list", "--type", ...objectTypes]);
  // `file:list` is recursive: the root listing holds the probes too.
  const root = await list(config, ["file:list", "--folder", folder]);
  const scratch = await list(config, [
    "file:list",
    "--folder",
    `${folder}/${scratchFolderName}`,
  ]);
  const ids = objects === undefined ? undefined : objectIds(objects);
  return {
    footprint:
      ids === undefined || root === undefined || scratch === undefined
        ? undefined
        : footprintOf(config, ids, root, scratch),
    ids,
  };
}

/** The footprint of this runner id in the listings of the objects, the runner's folder and the scratch folder. */
function footprintOf(
  config: Config,
  ids: Set<string>,
  root: string,
  scratch: string,
): Footprint {
  const folder = folderOf(config);
  const found = hostKeys.filter((key) =>
    ids.has(scriptNames(config.runnerId, key).scriptId),
  );
  const scripts = found.map(
    (key) => scriptNames(config.runnerId, key).scriptId,
  );
  // A 1.x runner under the same id, which may still be deployed.
  const oldRunner = `customscript_${config.runnerId}_runner`;
  if (ids.has(oldRunner)) scripts.push(oldRunner);
  // The deployment ids are the same whatever the probes: a plan with none has them all.
  const plan = {
    deployed: true,
    roleId: config.roleId,
    runnerId: config.runnerId,
    scratchRecord: scratchRecordId(config.runnerId),
    slots: planSlots(config.runnerId, []).slots,
  };
  const deployments = found.flatMap((key) =>
    hosts[key].deployments(plan).map(({ id }) => id),
  );
  const slugs = currentSlugs(config);
  const scratchPrefix = `${folder}/${scratchFolderName}/`;
  const staleKind = (path: string) =>
    path === `${folder}/runner.js`
      ? "runner"
      : probeSlugOf(path) !== undefined && !slugs.has(probeSlugOf(path) ?? "")
        ? "probe"
        : false;
  return {
    deployments,
    executionRoles: [...ids]
      .filter((id) => isExecutionRoleId(config, id))
      .sort(),
    files: [...new Set(filePaths(root))]
      .filter((path) => !path.startsWith(scratchPrefix))
      .map((path) => ({ path, stale: staleKind(path) })),
    runnerRole: ids.has(config.roleId),
    scratchFiles: filePaths(scratch),
    scratchRecord: ids.has(scratchRecordId(config.runnerId)),
    scripts,
  };
}

/**
 * The snapshot for a cleanup, naming each optional script that `cleanup` must
 * switch off: one the listing found, whichever checkout deployed it, or that a
 * deploy from here sent. With no scratch record type in the account there can
 * be no deployment on it, and a project that names one would fail and leave the
 * runner on. When the objects could not be listed, a probe that needs the script
 * counts, and `unknown` holds what is left: each script that may be on, but that
 * cleanup does not switch off.
 */
export function withScriptsFound(
  config: Config,
  snapshot: DeploySnapshot,
  ids: Set<string> | undefined,
): { snapshot: DeploySnapshot; unknown: string[] } {
  const hosted = probesByHost(snapshot.probes);
  const optional = optionalScripts(config.runnerId);
  const off = optional.filter(({ id, key }) => {
    const sent = snapshot.sentScripts.has(id);
    return ids
      ? ids.has(id) || (sent && ids.has(scratchRecordId(config.runnerId)))
      : sent || hosted[key].length > 0;
  });
  return {
    snapshot: { ...snapshot, sentScripts: new Set(off.map(({ id }) => id)) },
    unknown: ids
      ? []
      : optional
          .filter((one) => !off.includes(one))
          .map(
            ({ key }) =>
              `the ${hosts[key].name}'s deployment (${scriptNames(config.runnerId, key).deployId})`,
          ),
  };
}

/** What deleting each of these costs: the second list's entries after the runner's role. */
const setupAgain = [
  "the certificate mappings (the runner's and the SDF login's): revoking one removes that access; setting up again means a new key pair and mapping, and `setup-ci` again for the SDF pair, each a maintainer's step (Setup > Integration > Manage Authentication > OAuth 2.0 Client Credentials (M2M) Setup)",
  "the integration record: its client id goes with it, so setting up again means a new client id in .env.local and both mappings",
  "Oracle's SuiteCloud Development Integration: Oracle's own record, which every SDF login in the account uses; deleting it breaks them all until the maintainer sets it up again, which is the one-time browser login (suitescript-verify setup-ci)",
];

/** What the inventory says of a file, by the reason it is stale. */
const staleNotes = {
  probe: "  (stale probe file: no probe in this project has it)",
  runner: "  (stale: an old runner.js, which the runner no longer uses)",
} as const;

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
      ({ path, stale }) => `    ${path}${stale ? staleNotes[stale] : ""}`,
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

/** The custom record types that need no permission: the real columns at NetSuite 2026.2 (`customrecordtype` has no `accesstype`). */
export const openRecordTypesQuery =
  "SELECT scriptid FROM customrecordtype WHERE nopermissionrequired = 'T' AND isinactive = 'F'";

/** The runner's role's permission keys, for an administrator or a token that may read them. */
export const runnerRoleKeysQuery = (roleId: string) =>
  `SELECT rp.permkey FROM rolepermissions rp JOIN role r ON rp.role = r.id WHERE LOWER(r.scriptid) = '${roleId.toLowerCase()}'`;

/** Keys NetSuite adds itself to a role made in the UI; the runner's role may hold them. */
const allowedExtraKeys = ["LIST_OTHER_ADDRESS"];

/** A read the runner's token may refuse: the whole error and the query for an administrator to run, never cut off. */
function refusedRead(what: string, reason: string, query: string): Check {
  return {
    name: `${what} could not be read: ${reason}`,
    next: `The runner's role gets no permission for this, and doctor never widens it. To check by hand, an administrator runs this SuiteQL (Setup > Reports > SuiteAnalytics Workbook, or any SuiteQL console): ${query}`,
    ok: true,
    warn: true,
  };
}

const errorText = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** The count line and the warnings `doctor` adds, whether or not the deployed runner passes its self-check. */
export async function footprintChecks(
  config: Config,
  /** Whether the SDF login is for the configured account: nothing is listed through another one. */
  loginOk: boolean,
): Promise<Check[]> {
  const checks: Check[] = [];
  const paths = loginOk ? await listRunnerFiles(config) : undefined;
  const stale = paths && staleProbeFiles(config, paths);
  let warnings: string[] | undefined;
  let unread: string | undefined;
  let held: string[] | undefined;
  let keysUnread: string | undefined;
  const roleQuery = runnerRoleKeysQuery(config.roleId);
  try {
    const records = await callSuiteql(
      requireSandbox(config),
      openRecordTypesQuery,
    );
    warnings = records.map((row) => String(row.scriptid).toLowerCase()).sort();
  } catch (error) {
    unread = errorText(error);
  }
  try {
    const rows = await callSuiteql(requireSandbox(config), roleQuery);
    held = rows.map((row) => String(row.permkey)).sort();
  } catch (error) {
    keysUnread = errorText(error);
  }
  checks.push({
    name: `Stale probe files: ${stale === undefined ? "not read" : stale.length}; inactive execution roles: ${inactiveExecutionRoles(config)} (counted in this checkout's generated folder; cleanup leaves roles inactive and the next deploy makes current ones active)`,
    ok: true,
  });
  checks.push(...strayScripts(config, paths ?? []));
  if (unread !== undefined) {
    checks.push(
      refusedRead("Custom record types", unread, openRecordTypesQuery),
    );
  }
  if (keysUnread !== undefined) {
    checks.push(
      refusedRead("The runner's role's permissions", keysUnread, roleQuery),
    );
  }
  const minimal = new Set([
    ...runnerRolePermissions.map(({ permkey }) => permkey),
    ...allowedExtraKeys,
  ]);
  const extra = (held ?? []).filter((key) => !minimal.has(key));
  if (extra.length > 0) {
    checks.push({
      name: `The runner's role holds ${extra.join(", ")}, beyond its minimal set`,
      next: `A deploy writes only ${runnerRolePermissions.map(({ permkey }) => permkey).join(" and ")} and never removes others, so a 2.x upgrade leaves its probe keys here. Remove each by hand (Setup > Users/Roles > Manage Roles, delete the line and save); a probe that needs one declares it with @permission and runs under an execution role. Nothing here changed the role.`,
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
