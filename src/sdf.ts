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
import {
  byHost,
  type Deployment,
  type DeploymentPlan,
  hostKeys,
  hosts,
  type ProbeHost,
  runnerFolder,
  runnerOfObjectFile,
  scriptNames,
} from "./hosts.ts";
import {
  fingerprint,
  isEventProbe,
  isRestletHosted,
  isRunnable,
  isWriting,
  listProbes,
  needsSlot,
  type Probe,
  type ProbePermission,
  probeHash,
  probesByHost,
  read,
  tagProblems,
  withTagCase,
} from "./probes.ts";
import {
  deployedSet,
  type ExecutionRole,
  executionRole,
  executionRoleNamePrefix,
  permissionSet,
  permissionSetKey,
  planSlots,
  runnerRolePermissions,
  type Slot,
  scratchRecordRoleIds,
  scratchSetKey,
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
    event: isEventProbe(probe),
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
  `/SuiteScripts/${runnerFolder(runnerId)}/${scratchFolderName}/${scratchMarkerFile}`;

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
        `{ slug: ${q(probe.slug)}, params: ${JSON.stringify(probe.params)}, slot: ${q(slotOf.get(probe.slug)?.deploymentId ?? "")}, restlet: ${isRestletHosted(probe)}, event: ${isEventProbe(probe)}, allowed: ${JSON.stringify(probe.permissions.map(({ permkey }) => permkey))}, setKeys: ${JSON.stringify(permissionSet(probe, runnerId).map(({ permkey }) => permkey))} },`,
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

/** The User Event host's list of its probes: their event and what the shared sequence checks. It loads their code by name. */
const loadedEventEntries = (events: Probe[], runnerId: string) =>
  events
    .map((probe) =>
      JSON.stringify([
        probe.slug,
        [probe.event, probe.params, ...hostTableValues(runnerId)(probe)],
      ]),
    )
    .join(", ");

/** The Suitelet host's list of the User Event probes it saves a scratch record for: their parameters, permission set and event, never their code. */
const eventEntries = (events: Probe[], runnerId: string) =>
  events
    .map((probe) => {
      const { permkeys, setKey } = hostedProbeFacts(probe, runnerId);
      return `[${q(probe.slug)}, ${JSON.stringify([probe.params, setKey, permkeys, probe.event])}],`;
    })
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

/** The placeholder the build fingerprint replaces, left in place while it is computed. */
const BUILD = "%%BUILD%%";

/**
 * The generated scripts and their build fingerprint: the fingerprint of every
 * one of them (with the placeholder still in place). The runner's text holds
 * the hash of every probe, so it covers those too. The package version stays
 * the same between builds, so the fingerprint is what tells the self-check
 * that the templates or the probes changed since the deploy.
 */
function generateScripts(
  probes: Probe[],
  runnerId: string,
  { slotOf, slots }: ReturnType<typeof planSlots>,
): {
  build: string;
  scratch: string;
  /** Each host's own script. */
  scripts: Record<ProbeHost, string>;
  shared: string;
} {
  const {
    "restlet-host": forwarded,
    runner: restlets,
    suitelet: suitelets,
    "user-event": events,
  } = probesByHost(probes);
  const restletNames = scriptNames(runnerId, "restlet-host");
  const host = scriptNames(runnerId, "suitelet");
  const slugList = (list: Probe[]) =>
    list
      .map((probe) => probe.slug)
      .sort()
      .join(",");
  // The runner's own probes never run under an execution role: a permission of any level, VIEW included, or `@writes` sends a probe behind a slot.
  const runner = generateScript(restlets, template("runner.template.js"))
    .replace(
      "/*SUITELET_ENTRIES*/",
      hostedEntries([...suitelets, ...forwarded, ...events], slotOf, runnerId),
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
    .replace("%%PROBES%%", slugList(probes))
    .replace(
      "/*PROBE_HASHES*/",
      probes
        .map((probe) => `${q(probe.slug)}: ${q(probeHash(probe))},`)
        .join(" "),
    );
  const scratch = template("scratch.template.js")
    .replace("%%MAX_AGE_SECONDS%%", String(scratchMaxAgeSeconds))
    .replace("%%SCRATCH_RECORD%%", scratchRecordId(runnerId))
    .replace("%%SCRATCH_MARKER%%", scratchMarkerPath(runnerId));
  // The run sequence every script loads: no placeholders, deployed as its own file.
  const shared = template("hostshared.template.js");
  const hostScript = generateScript(
    suitelets,
    template("suitelet.template.js"),
    hostTableValues(runnerId),
  )
    .replace("/*RESTLET_ENTRIES*/", forwardedEntries(forwarded, runnerId))
    .replace("/*EVENT_ENTRIES*/", () => eventEntries(events, runnerId))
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
  const scripts: Record<ProbeHost, string> = {
    "restlet-host": restletHostScript,
    runner,
    suitelet: hostScript,
    "user-event": template("userevent.template.js")
      .replace("/*EVENT_ENTRIES*/", () => loadedEventEntries(events, runnerId))
      .replace(
        "%%PROBES_FOLDER%%",
        `/SuiteScripts/${runnerFolder(runnerId)}/probes`,
      ),
  };
  const build = fingerprint(
    [...hostKeys.map((key) => scripts[key]), scratch, shared].join("\0"),
  );
  return {
    build,
    scratch,
    scripts: byHost((key) => scripts[key].replace(BUILD, build)),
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

/**
 * One deployment, called by its audience only: the one place that writes them,
 * so what must hold for every host is decided here and not in the table. It is
 * on only when the project is deployed (cleanup is not) and its host asks for
 * it. One with no audience, or with no role to run as where its type's template
 * takes one, is a mistake in the table, and nothing is deployed. So is one with
 * no record type where the template takes that.
 */
export const deploymentObject = (
  objectType: string,
  { audience, id, on, recordType, runAsRole, title }: Deployment,
  deployed: boolean,
) => {
  const xml = template(`sdf/${objectType}-deployment.xml`);
  if (audience.length === 0) throw new Error(`${id} has no audience`);
  if (xml.includes("%%RUN_AS_ROLE%%") && !runAsRole) {
    throw new Error(`${id} has no run-as role`);
  }
  if (xml.includes("%%RECORD_TYPE%%") && !recordType) {
    throw new Error(`${id} has no record type`);
  }
  return xml
    .replace("%%DEPLOY_ID%%", id)
    .replace("%%AUDIENCE%%", audience.map((role) => `[${role}]`).join("|"))
    .replace("%%DEPLOYED%%", deployed && on ? "T" : "F")
    .replace("%%RECORD_TYPE%%", recordType ?? "")
    .replace("%%RUN_AS_ROLE%%", runAsRole ?? "")
    .replace("%%TITLE%%", title);
};

/** A host's SDF object: its script and every deployment of it. */
const scriptObject = (key: ProbeHost, plan: DeploymentPlan) => {
  const { deployments, description, file, objectType } = hosts[key];
  const { scriptId, title } = scriptNames(plan.runnerId, key);
  return template("sdf/script.xml")
    .replaceAll("%%OBJECT_TYPE%%", objectType)
    .replace("%%DESCRIPTION%%", () => description)
    .replace("%%SCRIPT_ID%%", scriptId)
    .replace("%%FOLDER%%", runnerFolder(plan.runnerId))
    .replace("%%FILE%%", file)
    .replace("%%TITLE%%", title)
    .replace("%%DEPLOYMENTS%%", () =>
      deployments(plan)
        .map((deployment) =>
          deploymentObject(objectType, deployment, plan.deployed),
        )
        .join(""),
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

/** The script id of each host that is deployed only when a probe needs it. */
export const optionalScripts = (runnerId: string) =>
  hostKeys
    .filter((key) => hosts[key].optional)
    .map((key) => ({ id: scriptNames(runnerId, key).scriptId, key }));

/**
 * The record of the execution roles an approved deploy or cleanup applied to
 * the account, beside the generated `src/`: a role object in `Objects` may have
 * been written by a dry run or by a deploy that failed, and never reached it.
 * It also names the optional scripts an approved deploy or cleanup sent, which a
 * later deploy must switch off when no probe needs them.
 */
const appliedRolesFile = (sdfDir: string) => join(sdfDir, "applied-roles.json");

interface Applied {
  roles: Set<string>;
  scripts: Set<string>;
}

/**
 * The role and script ids the record holds: `missing` with no record, and
 * `unreadable` (with a warning) when the file is not a record this package
 * wrote, which is then left as it is for the person to fix or delete.
 */
function readApplied(sdfDir: string): Applied | "missing" | "unreadable" {
  const file = appliedRolesFile(sdfDir);
  if (!existsSync(file)) return "missing";
  let held: { roles?: unknown; scripts?: unknown } | null;
  try {
    held = JSON.parse(read(file));
  } catch {
    held = null;
  }
  const { roles, scripts } = held ?? {};
  if (!Array.isArray(roles)) {
    console.warn(
      `WARNING: ${file} is not a record of applied roles ({"roles": [...]}), so it is left unchanged and every execution role in Objects is taken as applied for now. Fix it, or delete it to start the record again from the roles in Objects.`,
    );
    return "unreadable";
  }
  const texts = (ids: unknown) =>
    new Set(
      (Array.isArray(ids) ? ids : []).filter(
        (id): id is string => typeof id === "string",
      ),
    );
  return { roles: texts(roles), scripts: texts(scripts) };
}

/** Writes the record, sorted. The scripts are named only when there are any. */
const writeApplied = (
  sdfDir: string,
  roles: Iterable<string>,
  scripts: Iterable<string>,
) => {
  const named = [...new Set(scripts)].sort();
  const record = {
    roles: [...new Set(roles)].sort(),
    ...(named.length > 0 ? { scripts: named } : {}),
  };
  writeFileSync(
    appliedRolesFile(sdfDir),
    `${JSON.stringify(record, null, 2)}\n`,
  );
};

/**
 * Adds the execution roles a deploy or cleanup just applied to the record.
 * Call it only after the SuiteCloud CLI reported success for a real deploy.
 */
export function recordAppliedRoles(sdfDir: string, ids: Iterable<string>) {
  const known = readApplied(sdfDir);
  if (known === "unreadable") return;
  const { roles, scripts } =
    known === "missing" ? { roles: [], scripts: [] } : known;
  writeApplied(sdfDir, [...roles, ...ids], scripts);
}

/**
 * Adds the optional scripts a deploy or cleanup is about to send to the record. Call it
 * before the SuiteCloud CLI: a deploy that fails halfway may still have applied
 * one, and one that is on but not recorded would stay on.
 */
export function recordSentScripts(sdfDir: string, ids: string[]) {
  const known = readApplied(sdfDir);
  if (ids.length === 0 || typeof known === "string") return;
  writeApplied(sdfDir, known.roles, [...known.scripts, ...ids]);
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
  const known = readApplied(sdfDir);
  const roles = executionRoleObjects(sdfDir, roleId);
  return typeof known === "string"
    ? roles
    : new Map([...roles].filter(([id]) => known.roles.has(id)));
}

/** The optional scripts that an approved deploy or cleanup from here sent, or without a readable record the ones the generated folder holds. */
export function sentScripts(sdfDir: string, runnerId: string) {
  const known = readApplied(sdfDir);
  const objects = join(sdfDir, "src", "Objects");
  return new Set(
    optionalScripts(runnerId)
      .map(({ id }) => id)
      .filter((id) =>
        typeof known === "string"
          ? existsSync(join(objects, `${id}.xml`))
          : known.scripts.has(id),
      ),
  );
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

/** What stops a probe from being deployed. A tag in the wrong case (`@ScriptType`) may be why it is not runnable, so every probe is checked for that. */
const deployProblems = (probe: Probe) => [
  ...probe.caseProblems,
  ...(isRunnable(probe) ? tagProblems(probe) : []),
];

/**
 * The probes a deploy or cleanup writes, with their slots. What is wrong with one
 * stops a deploy, but not cleanup, which has to switch everything off: it leaves
 * out each probe that a deploy refuses, and all of them when together they
 * declare too many sets of permissions. Their roles are written inactive all the
 * same, as retired ones or as `rolesLeftOut` finds them.
 */
function planProbes(runnerId: string, all: Probe[], deployed: boolean) {
  const planned = (probes: Probe[]) => ({
    plan: planSlots(runnerId, slotProbes(probes)),
    probes,
  });
  const runnable = all.filter(isRunnable);
  if (!deployed) {
    try {
      return planned(
        runnable.filter((probe) => deployProblems(probe).length === 0),
      );
    } catch (error) {
      if (!(error instanceof UsageError)) throw error;
      return planned([]);
    }
  }
  const bad = all.flatMap((probe) =>
    deployProblems(probe).map((problem) => `- ${probe.slug}: ${problem}`),
  );
  if (bad.length > 0) {
    throw new UsageError(
      `Fix the probe tags before deploying:\n${bad.join("\n")}`,
    );
  }
  return planned(runnable);
}

/**
 * The roles of the probes that cleanup leaves out, which no record here may
 * hold (a fresh checkout has none). Only one that is in the account is written,
 * inactive: any other was never deployed, and writing it would create it or
 * could make the deploy fail. `unsure` are the probes whose role is not known
 * to be covered, since their permissions cannot be read or the account could
 * not be listed.
 */
function rolesLeftOut(
  runnerId: string,
  { appliedRoles, asDeployed }: DeploySnapshot,
  current: Map<string, ExecutionRole>,
  inAccount: Set<string> | undefined,
) {
  const roles = new Map<string, ExecutionRole>();
  const unsure: string[] = [];
  for (const probe of asDeployed) {
    const set = deployedSet(probe, runnerId);
    const role = set && executionRole(runnerId, set);
    // An unknown tag may be a misspelled `@permission` or `@writes`.
    if (!role || probe.unknownTags.length > 0) unsure.push(probe.slug);
    if (!role || current.has(role.id) || appliedRoles.has(role.id)) continue;
    if (inAccount?.has(role.id)) roles.set(role.id, role);
    else if (!inAccount && !unsure.includes(probe.slug))
      unsure.push(probe.slug);
  }
  return { roles, unsure };
}

/** Everything the SDF project of a deploy or cleanup is generated from, read once. */
export interface DeploySnapshot {
  /** The applied execution roles' objects, by role id: one no slot uses any more is retired. */
  appliedRoles: Map<string, string>;
  /** The probes with their tags in the right case: what their roles are worked out from in cleanup. */
  asDeployed: Probe[];
  probes: Probe[];
  replacedRunners: { id: string; legacy: boolean }[];
  /** The optional scripts that may be in the account: one no probe needs is written again, switched off. */
  sentScripts: Set<string>;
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
>): DeploySnapshot => {
  const probes = listProbes(probesDir, extraTags);
  return {
    appliedRoles: appliedRoleObjects(sdfDir, roleId),
    asDeployed: probes.map((probe) => withTagCase(probe, extraTags)),
    probes,
    replacedRunners: otherRunners(join(sdfDir, "src", "Objects"), runnerId),
    sentScripts: sentScripts(sdfDir, runnerId),
  };
};

/**
 * The files every SDF project of the runner has: package, config, manifest and
 * the runner's role object. `needs` are the objects in the account that the
 * project names without holding them, which the manifest must list.
 */
function writeProjectBasics(
  sdfDir: string,
  roleId: string,
  runnerId: string,
  needs: string[] = [],
) {
  const src = join(sdfDir, "src");
  writeFileSync(join(sdfDir, "package.json"), template("sdf/package.json"));
  writeFileSync(
    join(sdfDir, "suitecloud.config.js"),
    template("sdf/suitecloud.config.js"),
  );
  writeFileSync(
    join(src, "manifest.xml"),
    template("sdf/manifest.xml").replace(
      "%%OBJECTS%%",
      needs.length === 0
        ? ""
        : `    <objects>
${needs.map((id) => `      <object>${id}</object>\n`).join("")}    </objects>
`,
    ),
  );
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

/** Writes the project's SDF files: package, config, manifest, deploy and every object (roles, scratch record type, the script of each host in `keys`). */
function writeSdfObjects(
  sdfDir: string,
  roleId: string,
  runnerId: string,
  slots: Slot[],
  current: Map<string, ExecutionRole>,
  deployed: boolean,
  keys: ProbeHost[],
) {
  const src = join(sdfDir, "src");
  const objects = join(src, "Objects");
  const scratchRecord = scratchRecordId(runnerId);
  const scripts = keys.map((key) => ({
    key,
    xml: scriptObject(key, {
      deployed,
      roleId,
      runnerId,
      scratchRecord,
      slots,
    }),
  }));
  // Cleanup leaves the record type out, but the User Event deployment still names it.
  const needs =
    !deployed && scripts.some(({ xml }) => xml.includes(`[${scratchRecord}]`))
      ? [scratchRecord]
      : [];
  writeProjectBasics(sdfDir, roleId, runnerId, needs);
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
      join(objects, `${scratchRecord}.xml`),
      scratchRecordObject(
        runnerId,
        scratchRecordRoleIds(current.values(), runnerId),
      ),
    );
  }
  writeFileSync(
    join(src, "deploy.xml"),
    template("sdf/deploy.xml").replaceAll("%%FOLDER%%", runnerFolder(runnerId)),
  );
  for (const { key, xml } of scripts) {
    writeFileSync(
      join(objects, `${scriptNames(runnerId, key).scriptId}.xml`),
      xml,
    );
  }
}

/** Writes the generated scripts, the scratch folder's marker and the probe copies into the runner's File Cabinet folder. Returns the files written, relative to it. */
function writeFileCabinet(
  folder: string,
  probes: Probe[],
  runnerId: string,
  plan: ReturnType<typeof planSlots>,
  keys: ProbeHost[],
): string[] {
  const { scratch, scripts, shared } = generateScripts(probes, runnerId, plan);
  const files: string[] = [];
  for (const [file, text] of [
    ...keys.map((key) => [hosts[key].file, scripts[key]] as const),
    ["scratch.js", scratch] as const,
    ["hostshared.js", shared] as const,
  ]) {
    writeFileSync(join(folder, file), text);
    files.push(file);
  }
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
 * Suitelet host beside it, which is generated even with no Suitelet probes. An
 * optional host is written for its probes, or switched off when it may be in the
 * account. With
 * `deployed: false` the runner's and every slot's deployment are switched off
 * (cleanup). The runner's role is written too, the same in deploy and cleanup
 * (cleanup leaves it alone). Each current execution role is written active, or inactive by cleanup. An
 * applied one that no slot uses is written again inactive, since SDF can
 * neither delete a role nor take permissions off it.
 */
export function buildSdfProject(
  { roleId, runnerId, sdfDir }: Pick<Config, "roleId" | "runnerId" | "sdfDir">,
  snapshot: DeploySnapshot,
  {
    deployed,
    inAccount,
    off = snapshot.sentScripts,
    rolesOnly = false,
  }: {
    deployed: boolean;
    /** The ids that are in the account, for cleanup; undefined when it could not be listed. */
    inAccount?: Set<string>;
    /** The optional scripts to write switched off when no probe needs them. Cleanup may know of more than were sent from here. */
    off?: Set<string>;
    rolesOnly?: boolean;
  },
): {
  /** The current execution roles' ids: what a successful real deploy or cleanup of this project applies. */
  executionRoleIds: string[];
  files: string[];
  /** The optional scripts this project holds. */
  optionalScripts: string[];
  /** The slugs of the probes that run in each host. */
  slugs: Record<ProbeHost, string[]>;
  /** In cleanup, the slugs of the probes whose role is not known to be written inactive. */
  unsure: string[];
} {
  const { plan, probes } = planProbes(runnerId, snapshot.probes, deployed);
  const current = new Map<string, ExecutionRole>(
    plan.slots.map(({ role }) => [role.id, role]),
  );
  const { roles, unsure } = deployed
    ? { roles: [], unsure: [] }
    : rolesLeftOut(runnerId, snapshot, current, inAccount);
  for (const [id, role] of roles) current.set(id, role);
  const src = join(sdfDir, "src");
  const objects = join(src, "Objects");
  const folder = join(
    src,
    "FileCabinet",
    "SuiteScripts",
    runnerFolder(runnerId),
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
    writeApplied(sdfDir, snapshot.appliedRoles.keys(), snapshot.sentScripts);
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
  const hosted = probesByHost(probes);
  const optional = optionalScripts(runnerId);
  // An optional host is written, and on, for its probes. Otherwise only one that may be in the account is, to switch it off.
  const left = optional.filter(
    ({ id, key }) => !(deployed && hosted[key].length > 0) && !off.has(id),
  );
  const keys = hostKeys.filter((key) => !left.some((one) => one.key === key));
  const facts = {
    executionRoleIds: [...current.keys()],
    files: [] as string[],
    optionalScripts: optional
      .filter((one) => !left.includes(one))
      .map(({ id }) => id),
    slugs: byHost((key) => hosted[key].map((probe) => probe.slug)),
    unsure,
  };
  if (rolesOnly) {
    writeRolesOnlyProject(sdfDir, roleId, runnerId, current);
    return facts;
  }
  writeSdfObjects(
    sdfDir,
    roleId,
    runnerId,
    plan.slots,
    current,
    deployed,
    keys,
  );
  for (const { file, xml } of retired) writeFileSync(join(objects, file), xml);
  removeFolder(stash);
  mkdirSync(join(folder, "probes"), { recursive: true });
  facts.files = writeFileCabinet(folder, probes, runnerId, plan, keys);
  return facts;
}
