import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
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

const templates = new URL("../templates/", import.meta.url);
const template = (name: string) =>
  readFileSync(new URL(name, templates), "utf8").replace(/\r\n/g, "\n");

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
 * The generated runner and Suitelet host, and their build fingerprint: the
 * first 12 hex digits of a sha256 of both scripts (with the placeholder still
 * in place) and every probe's source. The package version stays the same
 * between builds, so the fingerprint is what tells the self-check that the
 * templates or the probes changed since the deploy.
 */
function generateScripts(
  probes: Probe[],
  { probesDir, runnerId }: Pick<Config, "probesDir" | "runnerId">,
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
  // The helpers both hosts share: no placeholders, deployed as their own file.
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
  for (const { slug } of probes) {
    hash.update(`\0${slug}\0${read(join(probesDir, `${slug}.js`))}`);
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
    { probesDir, runnerId },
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

/** The generated `Objects` files that match `pattern`, with their paths. */
const objectFiles = (objects: string, pattern: RegExp) =>
  readdirSync(objects)
    .filter((file) => pattern.test(file))
    .map((file) => ({ file, path: join(objects, file) }));

/** Removes the objects of every other runner id, and of 1.x (`_runner`): they are not deployed again. Returns each runner removed, since it may still be deployed in the sandbox. */
function removeOtherRunners(objects: string, runnerId: string) {
  const replaced: { id: string; legacy: boolean }[] = [];
  for (const file of readdirSync(objects)) {
    const runner = runnerOfObjectFile(file);
    if (runner === undefined || !(runner.legacy || runner.id !== runnerId)) {
      continue;
    }
    rmSync(join(objects, file));
    if (
      !replaced.some((r) => r.id === runner.id && r.legacy === runner.legacy)
    ) {
      replaced.push(runner);
    }
  }
  return replaced;
}

/** Removes the scratch record type of another runner id: it is not deployed again. */
function removeOtherScratchRecords(objects: string, runnerId: string) {
  for (const { file, path } of objectFiles(objects, /^customrecord_.*\.xml$/)) {
    if (
      file !== `${scratchRecordId(runnerId)}.xml` &&
      read(path).includes("<recordname>ssv scratch ")
    ) {
      rmSync(path);
    }
  }
}

/**
 * An execution role no slot uses, written again: inactive, and without its
 * scratch permission (see `withoutScratch`). Its permissions are read back from
 * the object on disk, and the object is generated again from them.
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

/** The role objects in `Objects` other than the runner's: each one's id, path, XML and whether it is an execution role. */
const roleObjects = (objects: string, roleId: string) =>
  objectFiles(objects, /^customrole_.*\.xml$/)
    .filter(({ file }) => file !== `${roleId}.xml`)
    .map(({ file, path }) => {
      const xml = read(path);
      return {
        execution: xml.includes(`<name>${executionRoleNamePrefix}`),
        id: file.replace(/\.xml$/, ""),
        path,
        xml,
      };
    });

/**
 * The execution roles known to be in the account. A folder with no record yet
 * was generated by a version that kept none: every execution role object in it
 * is taken as applied, the record is started from them, and from then on only
 * a successful approved deploy or cleanup adds to it.
 */
function appliedRoles(sdfDir: string, objects: string, roleId: string) {
  const known = readAppliedRoles(sdfDir);
  if (known instanceof Set) return known;
  const ids = roleObjects(objects, roleId)
    .filter(({ execution }) => execution)
    .map(({ id }) => id);
  if (known === "missing") writeAppliedRoles(sdfDir, ids);
  return new Set(ids);
}

/**
 * Removes a role object that is not an execution role (and not the runner's),
 * and writes an execution role no slot uses again inactive, since SDF can
 * neither delete a role nor take permissions off it. One no slot uses that
 * never reached the account (`applied` lacks it: a dry run or a failed deploy
 * wrote it) is removed instead, since retiring it would create it.
 */
function retireExecutionRoles(
  objects: string,
  roleId: string,
  runnerId: string,
  current: Map<string, ExecutionRole>,
  applied: Set<string>,
) {
  for (const { execution, id, path, xml } of roleObjects(objects, roleId)) {
    if (!execution || (!current.has(id) && !applied.has(id))) {
      rmSync(path);
    } else if (!current.has(id)) {
      writeFileSync(path, retiredRoleObject(id, xml, runnerId));
    }
  }
}

/** Where the roles-only step sets retired role objects aside, outside the SDF project, so the whole project finds them again. */
const stashDir = (sdfDir: string) => join(sdfDir, "retired-roles");

/** Puts back the retired role objects a roles-only step set aside. */
function restoreStashedRoles(sdfDir: string, objects: string) {
  const stash = stashDir(sdfDir);
  if (!existsSync(stash)) return;
  for (const file of readdirSync(stash)) {
    renameSync(join(stash, file), join(objects, file));
  }
  rmSync(stash, { force: true, recursive: true });
}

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
 * the record type names already active. Retired roles are set aside (see
 * `restoreStashedRoles`), and the scripts, the record type and the File
 * Cabinet are left out.
 */
function writeRolesOnlyProject(
  sdfDir: string,
  roleId: string,
  runnerId: string,
  current: Map<string, ExecutionRole>,
) {
  const src = join(sdfDir, "src");
  const objects = join(src, "Objects");
  const keep = new Set([roleId, ...current.keys()].map((id) => `${id}.xml`));
  for (const { file, path } of objectFiles(objects, /\.xml$/)) {
    if (keep.has(file)) continue;
    if (/^customrole_/.test(file)) {
      mkdirSync(stashDir(sdfDir), { recursive: true });
      renameSync(path, join(stashDir(sdfDir), file));
    } else {
      rmSync(path);
    }
  }
  rmSync(join(src, "FileCabinet"), { force: true, recursive: true });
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
  const recordFile = join(objects, `${scratchRecordId(runnerId)}.xml`);
  if (deployed) {
    writeFileSync(
      recordFile,
      scratchRecordObject(
        runnerId,
        scratchRecordRoleIds(current.values(), runnerId),
      ),
    );
  } else {
    // Cleanup leaves the record type out: a record type naming a role that cleanup writes inactive would fail.
    rmSync(recordFile, { force: true });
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
  config: Pick<Config, "probesDir" | "runnerId">,
  plan: ReturnType<typeof planSlots>,
): string[] {
  const { restletHost, runner, suitelet } = hostNames(config.runnerId);
  const scripts = generateScripts(probes, config, plan);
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
  for (const { slug } of probes) {
    writeFileSync(
      join(folder, "probes", `${slug}.js`),
      read(join(config.probesDir, `${slug}.js`)),
    );
    files.push(`probes/${slug}.js`);
  }
  return files;
}

/**
 * Writes the generated runner, the probe copies and the SDF project files into
 * the SDF folder. RESTlet probes go in the runner and Suitelet probes in the
 * Suitelet host beside it, which is generated even with no Suitelet probes. With
 * `deployed: false` the runner's and every slot's deployment are switched off
 * (cleanup). A runner generated here under another id, or by 1.x (`_runner`)
 * under any id, is removed so it is not deployed again; `replacedRunners` names
 * them, since each may still be deployed in the sandbox. The runner's role is
 * written too, the same in deploy and cleanup (cleanup leaves it alone); a role
 * object written here under another id is removed so it is not deployed again.
 * Each current execution role is written active. One left in the folder by an
 * earlier deploy that no slot uses is written again inactive, since SDF can
 * neither delete a role nor take permissions off it, but only if the record of
 * applied roles holds it (see `recordAppliedRoles`); otherwise it is removed.
 */
export function buildSdfProject(
  {
    extraTags,
    probesDir,
    roleId,
    runnerId,
    sdfDir,
  }: Pick<Config, "extraTags" | "probesDir" | "roleId" | "runnerId" | "sdfDir">,
  { deployed, rolesOnly = false }: { deployed: boolean; rolesOnly?: boolean },
): {
  /** The current execution roles' ids: what a successful real deploy or cleanup of this project applies. */
  executionRoleIds: string[];
  files: string[];
  replacedRunners: { id: string; legacy: boolean }[];
  slugs: string[];
  restletHostSlugs: string[];
  suiteletSlugs: string[];
} {
  const probes = listProbes(probesDir, extraTags).filter(isRunnable);
  const bad = probes.filter((probe) => tagProblems(probe).length > 0);
  if (bad.length > 0) {
    throw new UsageError(
      `Fix the probe tags before deploying:\n${bad
        .flatMap((p) => tagProblems(p).map((m) => `- ${p.slug}: ${m}`))
        .join("\n")}`,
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
  rmSync(join(src, "FileCabinet"), { force: true, recursive: true });
  mkdirSync(join(folder, "probes"), { recursive: true });
  mkdirSync(objects, { recursive: true });
  restoreStashedRoles(sdfDir, objects);
  const replacedRunners = removeOtherRunners(objects, runnerId);
  removeOtherScratchRecords(objects, runnerId);
  retireExecutionRoles(
    objects,
    roleId,
    runnerId,
    current,
    appliedRoles(sdfDir, objects, roleId),
  );
  const byHost = probesByHost(probes);
  const facts = {
    executionRoleIds: [...current.keys()],
    files: [] as string[],
    replacedRunners,
    restletHostSlugs: byHost["restlet-host"].map((probe) => probe.slug),
    slugs: byHost.runner.map((probe) => probe.slug),
    suiteletSlugs: byHost.suitelet.map((probe) => probe.slug),
  };
  if (rolesOnly) {
    writeRolesOnlyProject(sdfDir, roleId, runnerId, current);
    return facts;
  }
  writeSdfObjects(sdfDir, roleId, runnerId, plan, current, deployed);
  facts.files = writeFileCabinet(folder, probes, { probesDir, runnerId }, plan);
  return facts;
}
