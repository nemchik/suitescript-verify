import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { Config } from "./config.ts";
import { runnerOfObjectFile, scriptNames } from "./netsuite.ts";
import {
  isRestletHosted,
  isRunnable,
  isWriting,
  listProbes,
  needsSlot,
  type Probe,
  type ProbePermission,
  probesByHost,
  read,
  tagProblems,
} from "./probes.ts";
import {
  type ExecutionRole,
  executionRoleNamePrefix,
  permissionSet,
  permissionSetKey,
  planSlots,
  runnerRolePermissions,
  type Slot,
  scratchRecordRoleIds,
  scratchSetKey,
  slotChar,
} from "./roles.ts";
import {
  scratchFolderName,
  scratchMarkerFile,
  scratchMaxAgeSeconds,
  scratchRecordId,
} from "./scratch.ts";
import { UsageError } from "./shared.ts";
import { packageVersion } from "./version.ts";

const templatesDir = new URL("../templates/", import.meta.url);
/** The package's templates by name (`sdf/role.xml`), read once at startup: every step of a deploy is generated from the same ones. */
const templates = new Map(
  readdirSync(templatesDir, { encoding: "utf8", recursive: true })
    .filter((name) => name.includes("."))
    .map((name) => [
      name.replaceAll("\\", "/"),
      readFileSync(new URL(name, templatesDir), "utf8").replace(/\r\n/g, "\n"),
    ]),
);
const template = (name: string) => {
  const text = templates.get(name);
  if (text === undefined) throw new Error(`No template ${name}`);
  return text;
};

const q = (value: string) => JSON.stringify(value);

/** The probes that go through a Suitelet host slot, as `planSlots` takes them. */
const slotProbes = (probes: Probe[]) =>
  probes.filter(needsSlot).map((probe) => ({
    permissions: probe.permissions,
    restlet: isRestletHosted(probe),
    slug: probe.slug,
    writes: probe.writes,
  }));

/**
 * A permission's key as a role object writes it: the scratch record type's
 * key is a reference to the record type (`[customrecord_...]`), which SDF
 * takes in place of a plain key and pairs with the record type naming the role.
 */
const permkeyXml = (permkey: string, runnerId: string) =>
  permkey === scratchRecordId(runnerId) ? `[${permkey}]` : permkey;

/** A role's `<permissions>` element, or nothing when it holds none (an empty element is invalid). */
const permissionsXml = (permissions: string) =>
  permissions === ""
    ? ""
    : `  <permissions>
${permissions}  </permissions>
`;

/**
 * A generated role object. `inactive` writes the role's `isinactive` field
 * (an execution role is always written, active or retired); the runner's role
 * leaves it out.
 */
const roleObject = (
  roleId: string,
  name: string,
  permissions: readonly ProbePermission[],
  runnerId: string,
  inactive?: boolean,
) =>
  template("sdf/role.xml")
    .replaceAll("%%ROLE_ID%%", roleId)
    .replaceAll("%%NAME%%", name)
    .replace(
      "%%INACTIVE%%",
      inactive === undefined
        ? ""
        : `  <isinactive>${inactive ? "T" : "F"}</isinactive>
`,
    )
    .replace("%%PERMISSIONS%%", () =>
      permissionsXml(
        permissions
          .map(
            ({ level, permkey }) =>
              `    <permission>
      <permkey>${permkeyXml(permkey, runnerId)}</permkey>
      <permlevel>${level}</permlevel>
    </permission>
`,
          )
          .join(""),
      ),
    );

/**
 * The scratch record type's object: access by permission list, so only roles
 * that hold its permission can use it. It names those roles back at FULL
 * (`roleIds`, from `scratchRecordRoleIds`), the other half of the roles'
 * reference to it.
 */
const scratchRecordObject = (runnerId: string, roleIds: string[]) =>
  template("sdf/scratch-record.xml")
    .replaceAll("%%RECORD_ID%%", scratchRecordId(runnerId))
    .replaceAll("%%RUNNER_ID%%", runnerId)
    .replace("%%PERMISSIONS%%", () =>
      permissionsXml(
        roleIds
          .map(
            (id) =>
              `    <permission>
      <permittedlevel>FULL</permittedlevel>
      <permittedrole>[${id}]</permittedrole>
    </permission>
`,
          )
          .join(""),
      ),
    );

/** The scratch marker file's path as a script reads it, in the scratch folder inside the runner's folder. */
const scratchMarkerPath = (runnerId: string) =>
  `/SuiteScripts/${scriptNames(runnerId, "rl").folder}/${scratchFolderName}/${scratchMarkerFile}`;

/** The runner's role object: its name comes from the runner id and fits the platform's 40 characters. */
const runnerRoleObject = (roleId: string, runnerId: string) =>
  roleObject(
    roleId,
    `ssv runner role ${runnerId}`,
    runnerRolePermissions,
    runnerId,
  );

/** An execution role's object, active or retired. */
const executionRoleObject = (
  role: ExecutionRole,
  runnerId: string,
  inactive: boolean,
) => roleObject(role.id, role.name, role.permissions, runnerId, inactive);

/**
 * A role's permissions without the scratch record type's: the one place that
 * drops it. A role written without it is one the record type does not name
 * (see `scratchRecordRoleIds`), and a role must not reference a record type
 * that does not name it back.
 */
const withoutScratch = (
  permissions: readonly ProbePermission[],
  runnerId: string,
) => permissions.filter(({ permkey }) => permkey !== scratchRecordId(runnerId));

/**
 * A script's source (the runner or a script host) with its dependency list
 * generated from the probe slugs. Each probe's entry is its module, its
 * parameters and then the `extra` values the script needs about it.
 */
function generateScript<T extends Pick<Probe, "params" | "slug">>(
  probes: T[],
  source: string,
  extra: (probe: T) => unknown[] = () => [],
): string {
  const slugs = probes.map((probe) => probe.slug);
  const names = slugs.map((_, i) => `probe${i}`);
  // Each list item carries its own leading comma, so the template stays valid
  // when the formatter moves the placeholder comments around.
  return source
    .replace(
      "/*PROBE_PATHS*/",
      slugs.map((slug) => `, ${q(`./probes/${slug}`)}`).join(""),
    )
    .replace("/*PROBE_NAMES*/", names.map((name) => `, ${name}`).join(""))
    .replace(
      "/*PROBE_ENTRIES*/",
      slugs
        .map(
          (slug, i) =>
            `[${q(slug)}, [${names[i]}, ${JSON.stringify(probes[i]?.params ?? [])}${(probes[i] ? extra(probes[i]) : []).map((value) => `, ${JSON.stringify(value)}`).join("")}]],`,
        )
        .join(" "),
    );
}

/**
 * The runner's list of probes it hands to the Suitelet host: their names,
 * parameters, the deployment of their slot and the permission keys each declared (`allowed`, what results report) and every key of its set, the scratch permissions included (`setKeys`, what a refusal lists), never their code.
 */
const hostedEntries = (
  hosted: Probe[],
  slotOf: Map<string, Slot>,
  runnerId: string,
) =>
  hosted
    .map(
      (probe) =>
        `{ slug: ${q(probe.slug)}, params: ${JSON.stringify(probe.params)}, slot: ${q(slotOf.get(probe.slug)?.deploymentId ?? "")}, restlet: ${isRestletHosted(probe)}, allowed: ${JSON.stringify(probe.permissions.map(({ permkey }) => permkey))}, setKeys: ${JSON.stringify(permissionSet(probe, runnerId).map(({ permkey }) => permkey))} },`,
    )
    .join(" ");

/** The Suitelet host's list of the RESTlet probes it forwards: their parameters and permission set text, never their code. */
const forwardedEntries = (forwarded: Probe[], runnerId: string) =>
  forwarded
    .map(
      (probe) =>
        `[${q(probe.slug)}, ${JSON.stringify(probe.params)}, ${q(permissionSetKey(permissionSet(probe, runnerId)))}],`,
    )
    .join(" ");

/**
 * The host's table of slots: the deployment id of each slot a probe uses
 * (lower case, as a deployment id is compared) and the text of the permission
 * set it runs as.
 */
const slotEntries = (slots: Slot[]) =>
  slots
    .filter((slot) => slot.used)
    .map((slot) => `[${q(slot.deploymentId.toLowerCase())}, ${q(slot.key)}],`)
    .join(" ");

/** What a script host's table keeps of a probe besides its parameters. */
interface HostedProbeFacts {
  /** The permission keys of the probe's set. */
  permkeys: string[];
  /** The text of the probe's set, which the host compares with its slot's. */
  setKey: string;
  /** Whether the probe writes. */
  writes: boolean;
}

const hostedProbeFacts = (probe: Probe, runnerId: string): HostedProbeFacts => {
  const set = permissionSet(probe, runnerId);
  return {
    permkeys: set.map(({ permkey }) => permkey),
    setKey: permissionSetKey(set),
    writes: isWriting(probe),
  };
};

/** The values after a probe's parameters in a host's table, in the order the host templates read them. */
const hostTableValues = (runnerId: string) => (probe: Probe) => {
  const { permkeys, setKey, writes } = hostedProbeFacts(probe, runnerId);
  return [setKey, permkeys, writes];
};

/** The names of the three scripts a runner id has: the runner, the Suitelet host and the RESTlet host. */
const hostNames = (runnerId: string) => ({
  restletHost: scriptNames(runnerId, "rh"),
  runner: scriptNames(runnerId, "rl"),
  suitelet: scriptNames(runnerId, "sl"),
});

/** The placeholder the build fingerprint replaces, left in place while it is computed. */
const BUILD = "%%BUILD%%";

/**
 * The generated scripts and their build fingerprint: the first 12 hex digits
 * of a sha256 of every one of them (with the placeholder still in place) and
 * every probe's source. The package version stays the same
 * between builds, so the fingerprint is what tells the self-check that the
 * templates or the probes changed since the deploy.
 */
function generateScripts(
  probes: Probe[],
  runnerId: string,
  { slotOf, slots }: ReturnType<typeof planSlots>,
): {
  build: string;
  host: string;
  restletHost: string;
  runner: string;
  scratch: string;
  shared: string;
} {
  const {
    "restlet-host": forwarded,
    runner: restlets,
    suitelet: suitelets,
  } = probesByHost(probes);
  const { restletHost: restletNames, suitelet: host } = hostNames(runnerId);
  const slugList = (list: Probe[]) =>
    list
      .map((probe) => probe.slug)
      .sort()
      .join(",");
  // The runner's own probes never run under an execution role: a permission of any level, VIEW included, or `@writes` sends a probe behind a slot.
  const runner = generateScript(restlets, template("runner.template.js"))
    .replace(
      "/*SUITELET_ENTRIES*/",
      hostedEntries([...suitelets, ...forwarded], slotOf, runnerId),
    )
    .replace("%%SUITELET_SCRIPT_ID%%", host.scriptId)
    // The self-check slot: the one running as no permissions.
    .replace("%%SUITELET_DEPLOY_ID%%", slots[0]?.deploymentId ?? "")
    // The slot of the scratch-only set: cleanup's emptying action runs through it.
    .replace(
      "%%SCRATCH_DEPLOY_ID%%",
      slots.find((slot) => slot.key === scratchSetKey(runnerId))
        ?.deploymentId ?? "",
    )
    .replace("%%PACKAGE_VERSION%%", packageVersion)
    .replace(
      "%%PERMISSIONS%%",
      runnerRolePermissions.map(({ permkey }) => permkey).join(","),
    )
    .replace("%%PROBES%%", slugList(probes));
  const scratch = template("scratch.template.js")
    .replace("%%MAX_AGE_SECONDS%%", String(scratchMaxAgeSeconds))
    .replace("%%SCRATCH_RECORD%%", scratchRecordId(runnerId))
    .replace("%%SCRATCH_MARKER%%", scratchMarkerPath(runnerId));
  // The run sequence the runner and both hosts load: no placeholders, deployed as its own file.
  const shared = template("hostshared.template.js");
  const hostScript = generateScript(
    suitelets,
    template("suitelet.template.js"),
    hostTableValues(runnerId),
  )
    .replace("/*RESTLET_ENTRIES*/", forwardedEntries(forwarded, runnerId))
    .replace("%%RESTLET_DEPLOY_ID%%", restletNames.deployId)
    .replace("%%RESTLET_SCRIPT_ID%%", restletNames.scriptId)
    .replace("/*SLOT_ENTRIES*/", slotEntries(slots))
    .replace("%%SCRATCH_SET%%", scratchSetKey(runnerId))
    .replace("%%PACKAGE_VERSION%%", packageVersion)
    .replace("%%PROBES%%", slugList(suitelets));
  const restletHostScript = generateScript(
    forwarded,
    template("restlethost.template.js"),
    hostTableValues(runnerId),
  ).replace("/*SLOT_ENTRIES*/", slotEntries(slots));
  const hash = createHash("sha256")
    .update(runner)
    .update(hostScript)
    .update(restletHostScript)
    .update(scratch)
    .update(shared);
  for (const { slug, source } of probes) {
    hash.update(`\0${slug}\0${source}`);
  }
  const build = hash.digest("hex").slice(0, 12);
  return {
    build,
    host: hostScript.replace(BUILD, build),
    restletHost: restletHostScript,
    runner: runner.replace(BUILD, build),
    scratch,
    shared,
  };
}

/** The build fingerprint a deploy from this project would bake into the runner and the host. */
export function buildFingerprint({
  extraTags,
  probesDir,
  runnerId,
}: Pick<Config, "extraTags" | "probesDir" | "runnerId">): string {
  const probes = listProbes(probesDir, extraTags).filter(isRunnable);
  return generateScripts(
    probes,
    runnerId,
    planSlots(runnerId, slotProbes(probes)),
  ).build;
}

/** A script's SDF object: its ids, file, name and role, and whether it is deployed. */
const scriptObject = (
  name: string,
  names: ReturnType<typeof scriptNames>,
  roleId: string,
  deployed: boolean,
) =>
  template(name)
    .replaceAll("%%SCRIPT_ID%%", names.scriptId)
    .replaceAll("%%DEPLOY_ID%%", names.deployId)
    .replaceAll("%%FOLDER%%", names.folder)
    .replaceAll("%%FILE%%", names.file)
    .replaceAll("%%TITLE%%", names.title)
    .replace("%%DEPLOYED%%", deployed ? "T" : "F")
    .replaceAll("%%ROLE_ID%%", roleId);

/**
 * The Suitelet host's SDF object: one deployment per slot, each running as its
 * slot's execution role (`runasrole`), for the runner's role only and never
 * online. A slot no probe uses is switched off, like every slot in cleanup.
 */
const suiteletObject = (
  names: ReturnType<typeof scriptNames>,
  runnerRoleId: string,
  slots: Slot[],
  deployed: boolean,
) =>
  template("sdf/suitelet.xml")
    .replaceAll("%%SCRIPT_ID%%", names.scriptId)
    .replaceAll("%%FOLDER%%", names.folder)
    .replaceAll("%%FILE%%", names.file)
    .replaceAll("%%TITLE%%", names.title)
    .replace("%%DEPLOYMENTS%%", () =>
      slots
        .map((slot) =>
          template("sdf/suitelet-deployment.xml")
            .replaceAll("%%DEPLOY_ID%%", slot.deploymentId)
            .replaceAll("%%TITLE%%", `${names.title} s${slotChar(slot.index)}`)
            .replace("%%DEPLOYED%%", deployed && slot.used ? "T" : "F")
            .replaceAll("%%ROLE_ID%%", runnerRoleId)
            // Cleanup runs every slot as the runner's role, so no deployment names an execution role.
            .replaceAll(
              "%%RUN_AS_ROLE%%",
              deployed ? slot.role.id : runnerRoleId,
            ),
        )
        .join(""),
    );

/**
 * The RESTlet host's SDF object. A RESTlet deployment cannot run as a role, so
 * it runs as its caller: its audience is the execution roles of the slots that
 * RESTlet probes go through (the runner's role only when none does, since an
 * audience cannot be empty, and then the deployment is off).
 */
const restletHostObject = (
  names: ReturnType<typeof scriptNames>,
  runnerRoleId: string,
  slots: Slot[],
  deployed: boolean,
) => {
  // Cleanup points the audience at the runner's role, so it names no execution role.
  const audience = deployed
    ? [...new Set(slots.filter((slot) => slot.restlet).map((s) => s.role.id))]
    : [];
  return template("sdf/restlet-host.xml")
    .replaceAll("%%SCRIPT_ID%%", names.scriptId)
    .replaceAll("%%DEPLOY_ID%%", names.deployId)
    .replaceAll("%%FOLDER%%", names.folder)
    .replaceAll("%%FILE%%", names.file)
    .replaceAll("%%TITLE%%", names.title)
    .replace("%%DEPLOYED%%", deployed && audience.length > 0 ? "T" : "F")
    .replace(
      "%%AUDIENCE%%",
      (audience.length > 0 ? audience : [runnerRoleId])
        .map((id) => `[${id}]`)
        .join("|"),
    );
};

/** The runners of another runner id, or of 1.x (`_runner`), whose objects the generated folder holds: they are not deployed again, but each may still be deployed in the sandbox. */
function otherRunners(objects: string, runnerId: string) {
  const replaced: { id: string; legacy: boolean }[] = [];
  for (const file of existsSync(objects) ? readdirSync(objects) : []) {
    const runner = runnerOfObjectFile(file);
    if (
      runner !== undefined &&
      (runner.legacy || runner.id !== runnerId) &&
      !replaced.some((r) => r.id === runner.id && r.legacy === runner.legacy)
    ) {
      replaced.push(runner);
    }
  }
  return replaced;
}

/**
 * An execution role no slot uses, written again: inactive, and without its
 * scratch permission (see `withoutScratch`). Its permissions are read back from
 * the object an earlier build wrote (`xml`), and it is generated again from them.
 */
const retiredRoleObject = (id: string, xml: string, runnerId: string) =>
  executionRoleObject(
    {
      id,
      name: /<name>([^<]*)<\/name>/.exec(xml)?.[1] ?? "",
      permissions: withoutScratch(
        [
          ...xml.matchAll(
            /<permkey>\[?([^\]<]*)\]?<\/permkey>\s*<permlevel>([A-Z]+)<\/permlevel>/g,
          ),
        ].map(([, permkey = "", level = ""]) => ({
          level: level as ProbePermission["level"],
          permkey,
        })),
        runnerId,
      ),
    },
    runnerId,
    true,
  );

/**
 * The record of the execution roles an approved deploy or cleanup applied to
 * the account, beside the generated `src/`: a role object in `Objects` may have
 * been written by a dry run or by a deploy that failed, and never reached it.
 */
const appliedRolesFile = (sdfDir: string) => join(sdfDir, "applied-roles.json");

/**
 * The execution role ids the record holds: `missing` with no record, and
 * `unreadable` (with a warning) when the file is not a record this package
 * wrote, which is then left as it is for the person to fix or delete.
 */
function readAppliedRoles(
  sdfDir: string,
): Set<string> | "missing" | "unreadable" {
  const file = appliedRolesFile(sdfDir);
  if (!existsSync(file)) return "missing";
  let ids: unknown;
  try {
    ids = JSON.parse(read(file))?.roles;
  } catch {
    ids = undefined;
  }
  if (!Array.isArray(ids)) {
    console.warn(
      `WARNING: ${file} is not a record of applied roles ({"roles": [...]}), so it is left unchanged and every execution role in Objects is taken as applied for now. Fix it, or delete it to start the record again from the roles in Objects.`,
    );
    return "unreadable";
  }
  return new Set(ids.filter((id): id is string => typeof id === "string"));
}

/** Writes the record of applied execution roles, sorted. */
const writeAppliedRoles = (sdfDir: string, ids: Iterable<string>) =>
  writeFileSync(
    appliedRolesFile(sdfDir),
    `${JSON.stringify({ roles: [...new Set(ids)].sort() }, null, 2)}\n`,
  );

/**
 * Adds the execution roles a deploy or cleanup just applied to the record.
 * Call it only after the SuiteCloud CLI reported success for a real deploy.
 */
export function recordAppliedRoles(sdfDir: string, ids: Iterable<string>) {
  const known = readAppliedRoles(sdfDir);
  if (known === "unreadable") return;
  writeAppliedRoles(sdfDir, [...(known === "missing" ? [] : known), ...ids]);
}

/** Where a build keeps the applied and current role objects, outside the SDF project, until the whole project is written: a later deploy finds them again if a build is interrupted or step 2 never runs. */
const stashDir = (sdfDir: string) => join(sdfDir, "retired-roles");

/** The execution role objects the generated folder holds, the ones an unfinished deploy left in the stash included: each id with its XML. */
const executionRoleObjects = (sdfDir: string, roleId: string) =>
  new Map(
    [join(sdfDir, "src", "Objects"), stashDir(sdfDir)].flatMap((dir) =>
      (existsSync(dir) ? readdirSync(dir) : [])
        .filter(
          (file) =>
            /^customrole_.*\.xml$/.test(file) && file !== `${roleId}.xml`,
        )
        .map((file): [string, string] => [
          file.replace(/\.xml$/, ""),
          read(join(dir, file)),
        ])
        .filter(([, xml]) => xml.includes(`<name>${executionRoleNamePrefix}`)),
    ),
  );

/**
 * The execution roles in the generated folder that are known to be in the
 * account. One that never reached it (a dry run or a failed deploy wrote it) is
 * left out, since retiring it would create it. A folder with no record yet was
 * generated by a version that kept none: every execution role object in it is
 * taken as applied, the first build starts the record from them, and from then
 * on only a successful approved deploy or cleanup adds to it.
 */
function appliedRoleObjects(sdfDir: string, roleId: string) {
  const known = readAppliedRoles(sdfDir);
  const roles = executionRoleObjects(sdfDir, roleId);
  return known instanceof Set
    ? new Map([...roles].filter(([id]) => known.has(id)))
    : roles;
}

/**
 * Deletes a folder and everything in it, a link without touching what it points
 * to. A folder that cannot be deleted once it is empty stays: Windows refuses
 * while a process has it as its working directory, and it uploads nothing.
 */
function removeFolder(path: string) {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) {
    rmSync(path, { force: true, recursive: true });
    return;
  }
  for (const name of readdirSync(path)) removeFolder(join(path, name));
  try {
    rmdirSync(path);
  } catch {
    // Left empty.
  }
}

/** Everything the SDF project of a deploy or cleanup is generated from, read once. */
export interface DeploySnapshot {
  /** The applied execution roles' objects, by role id: one no slot uses any more is retired. */
  appliedRoles: Map<string, string>;
  probes: Probe[];
  replacedRunners: { id: string; legacy: boolean }[];
}

/**
 * Reads what a deploy or cleanup is generated from. Read it before the person
 * is asked, and generate every step from it: a file that changes after that is
 * then in neither what they approved nor what is uploaded.
 */
export const readDeploySnapshot = ({
  extraTags,
  probesDir,
  roleId,
  runnerId,
  sdfDir,
}: Pick<
  Config,
  "extraTags" | "probesDir" | "roleId" | "runnerId" | "sdfDir"
>): DeploySnapshot => ({
  appliedRoles: appliedRoleObjects(sdfDir, roleId),
  probes: listProbes(probesDir, extraTags),
  replacedRunners: otherRunners(join(sdfDir, "src", "Objects"), runnerId),
});

/** The files every SDF project of the runner has: package, config, manifest and the runner's role object. */
function writeProjectBasics(sdfDir: string, roleId: string, runnerId: string) {
  const src = join(sdfDir, "src");
  writeFileSync(join(sdfDir, "package.json"), template("sdf/package.json"));
  writeFileSync(
    join(sdfDir, "suitecloud.config.js"),
    template("sdf/suitecloud.config.js"),
  );
  writeFileSync(join(src, "manifest.xml"), template("sdf/manifest.xml"));
  writeFileSync(
    join(src, "Objects", `${roleId}.xml`),
    runnerRoleObject(roleId, runnerId),
  );
}

/**
 * The first of the two SDF deploys behind `deploy --approved`: only the
 * runner's role and the current execution roles, active and without the
 * scratch permission. Nothing in it names anything else, so no order inside
 * it matters, and the second deploy (the whole project) then finds every role
 * the record type names already active. Retired roles, the scripts, the record
 * type and the File Cabinet are left out.
 */
function writeRolesOnlyProject(
  sdfDir: string,
  roleId: string,
  runnerId: string,
  current: Map<string, ExecutionRole>,
) {
  const src = join(sdfDir, "src");
  const objects = join(src, "Objects");
  writeProjectBasics(sdfDir, roleId, runnerId);
  for (const role of current.values()) {
    writeFileSync(
      join(objects, `${role.id}.xml`),
      executionRoleObject(
        {
          ...role,
          permissions: withoutScratch(role.permissions, runnerId),
        },
        runnerId,
        false,
      ),
    );
  }
  writeFileSync(join(src, "deploy.xml"), template("sdf/deploy-roles.xml"));
}

/** Writes the project's SDF files: package, config, manifest, deploy and every object (roles, scratch record type, the three scripts). */
function writeSdfObjects(
  sdfDir: string,
  roleId: string,
  runnerId: string,
  plan: ReturnType<typeof planSlots>,
  current: Map<string, ExecutionRole>,
  deployed: boolean,
) {
  const src = join(sdfDir, "src");
  const objects = join(src, "Objects");
  const { restletHost, runner, suitelet } = hostNames(runnerId);
  writeProjectBasics(sdfDir, roleId, runnerId);
  for (const role of current.values()) {
    writeFileSync(
      join(objects, `${role.id}.xml`),
      // Cleanup writes every execution role inactive and without its scratch permission (the record type is left out, so nothing names it); the next deploy makes the current ones active again.
      executionRoleObject(
        deployed
          ? role
          : {
              ...role,
              permissions: withoutScratch(role.permissions, runnerId),
            },
        runnerId,
        !deployed,
      ),
    );
  }
  // Cleanup leaves the record type out: a record type naming a role that cleanup writes inactive would fail.
  if (deployed) {
    writeFileSync(
      join(objects, `${scratchRecordId(runnerId)}.xml`),
      scratchRecordObject(
        runnerId,
        scratchRecordRoleIds(current.values(), runnerId),
      ),
    );
  }
  writeFileSync(
    join(src, "deploy.xml"),
    template("sdf/deploy.xml").replaceAll("%%FOLDER%%", runner.folder),
  );
  writeFileSync(
    join(objects, `${runner.scriptId}.xml`),
    scriptObject("sdf/runner.xml", runner, roleId, deployed),
  );
  writeFileSync(
    join(objects, `${suitelet.scriptId}.xml`),
    suiteletObject(suitelet, roleId, plan.slots, deployed),
  );
  writeFileSync(
    join(objects, `${restletHost.scriptId}.xml`),
    restletHostObject(restletHost, roleId, plan.slots, deployed),
  );
}

/** Writes the generated scripts, the scratch folder's marker and the probe copies into the runner's File Cabinet folder. Returns the files written, relative to it. */
function writeFileCabinet(
  folder: string,
  probes: Probe[],
  runnerId: string,
  plan: ReturnType<typeof planSlots>,
): string[] {
  const { restletHost, runner, suitelet } = hostNames(runnerId);
  const scripts = generateScripts(probes, runnerId, plan);
  const files: string[] = [
    runner.file,
    suitelet.file,
    restletHost.file,
    "scratch.js",
    "hostshared.js",
  ];
  writeFileSync(join(folder, runner.file), scripts.runner);
  writeFileSync(join(folder, suitelet.file), scripts.host);
  writeFileSync(join(folder, restletHost.file), scripts.restletHost);
  writeFileSync(join(folder, "scratch.js"), scripts.scratch);
  writeFileSync(join(folder, "hostshared.js"), scripts.shared);
  mkdirSync(join(folder, scratchFolderName), { recursive: true });
  writeFileSync(
    join(folder, scratchFolderName, scratchMarkerFile),
    "suitescript-verify's scratch folder: writing probes keep what they create here, and the host deletes it. Do not keep anything here.",
  );
  for (const { slug, source } of probes) {
    writeFileSync(join(folder, "probes", `${slug}.js`), source);
    files.push(`probes/${slug}.js`);
  }
  return files;
}

/**
 * Writes the generated runner, the probe copies and the SDF project files into
 * the SDF folder, from the snapshot alone. `Objects` and `FileCabinet`, the two
 * folders `deploy.xml` names, are deleted first, so nothing left or put there by
 * anyone else is deployed. RESTlet probes go in the runner and Suitelet probes in the
 * Suitelet host beside it, which is generated even with no Suitelet probes. With
 * `deployed: false` the runner's and every slot's deployment are switched off
 * (cleanup). The runner's role is written too, the same in deploy and cleanup
 * (cleanup leaves it alone). Each current execution role is written active, or inactive by cleanup. An
 * applied one that no slot uses is written again inactive, since SDF can
 * neither delete a role nor take permissions off it.
 */
export function buildSdfProject(
  { roleId, runnerId, sdfDir }: Pick<Config, "roleId" | "runnerId" | "sdfDir">,
  snapshot: DeploySnapshot,
  { deployed, rolesOnly = false }: { deployed: boolean; rolesOnly?: boolean },
): {
  /** The current execution roles' ids: what a successful real deploy or cleanup of this project applies. */
  executionRoleIds: string[];
  files: string[];
  slugs: string[];
  restletHostSlugs: string[];
  suiteletSlugs: string[];
} {
  const probes = snapshot.probes.filter(isRunnable);
  // A tag in the wrong case (`@ScriptType`) may be why a probe is not runnable, so every probe is checked for it. Cleanup, which uploads nothing new, is not stopped by one.
  const bad = snapshot.probes.flatMap((probe) =>
    [
      ...(deployed ? probe.caseProblems : []),
      ...(isRunnable(probe) ? tagProblems(probe) : []),
    ].map((problem) => `- ${probe.slug}: ${problem}`),
  );
  if (bad.length > 0) {
    throw new UsageError(
      `Fix the probe tags before deploying:\n${bad.join("\n")}`,
    );
  }
  const plan = planSlots(runnerId, slotProbes(probes));
  const current = new Map<string, ExecutionRole>(
    plan.slots.map(({ role }) => [role.id, role]),
  );
  const src = join(sdfDir, "src");
  const objects = join(src, "Objects");
  const folder = join(
    src,
    "FileCabinet",
    "SuiteScripts",
    hostNames(runnerId).runner.folder,
  );
  const stash = stashDir(sdfDir);
  const retired = [...snapshot.appliedRoles]
    .filter(([id]) => !current.has(id))
    .map(([id, xml]) => ({
      file: `${id}.xml`,
      xml: retiredRoleObject(id, xml, runnerId),
    }));
  mkdirSync(stash, { recursive: true });
  if (!existsSync(appliedRolesFile(sdfDir))) {
    writeAppliedRoles(sdfDir, snapshot.appliedRoles.keys());
  }
  // The current roles too: step 1 may have just applied them, after the snapshot was read.
  for (const [id, role] of current) {
    writeFileSync(
      join(stash, `${id}.xml`),
      executionRoleObject(role, runnerId, false),
    );
  }
  for (const [id, xml] of snapshot.appliedRoles) {
    writeFileSync(join(stash, `${id}.xml`), xml);
  }
  removeFolder(objects);
  removeFolder(join(src, "FileCabinet"));
  mkdirSync(objects, { recursive: true });
  const byHost = probesByHost(probes);
  const facts = {
    executionRoleIds: [...current.keys()],
    files: [] as string[],
    restletHostSlugs: byHost["restlet-host"].map((probe) => probe.slug),
    slugs: byHost.runner.map((probe) => probe.slug),
    suiteletSlugs: byHost.suitelet.map((probe) => probe.slug),
  };
  if (rolesOnly) {
    writeRolesOnlyProject(sdfDir, roleId, runnerId, current);
    return facts;
  }
  writeSdfObjects(sdfDir, roleId, runnerId, plan, current, deployed);
  for (const { file, xml } of retired) writeFileSync(join(objects, file), xml);
  removeFolder(stash);
  mkdirSync(join(folder, "probes"), { recursive: true });
  facts.files = writeFileCabinet(folder, probes, runnerId, plan);
  return facts;
}
