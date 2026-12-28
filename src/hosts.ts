import type { Probe } from "./probes.ts";
import type { Slot } from "./roles.ts";

/**
 * Every script a deploy writes and probes run in, the runner included: the one
 * list of them, in the order they are deployed and named to the person. Each
 * has its entry in `hosts`. Two hosts can have the same script type.
 */
export const hostKeys = [
  "runner",
  "suitelet",
  "restlet-host",
  "user-event",
] as const;

/** The script a probe runs in. */
export type ProbeHost = (typeof hostKeys)[number];

/** The parts of a probe that decide where it runs; `parseTimeout` needs them before the probe exists. */
export type Placement = Pick<
  Probe,
  "hasEvent" | "permissions" | "scriptType" | "writes"
>;

/** What a deploy or cleanup decided, as the deployments of a script depend on it. */
export interface DeploymentPlan {
  /** False in cleanup, which switches every deployment off and names no execution role. */
  deployed: boolean;
  /** The runner's role. */
  roleId: string;
  runnerId: string;
  /** The scratch record type's script id, which a User Event deployment is on. */
  scratchRecord: string;
  slots: Slot[];
}

/** One deployment of a script, as its SDF object writes it. */
export interface Deployment {
  /** The roles that may call it. With none, the build stops. */
  audience: string[];
  id: string;
  /** Whether the host asks for it to be on. It never is in cleanup, whatever this says. */
  on: boolean;
  /** The record type it is on. Needed for a script type that has one, and the build stops without it. */
  recordType?: string;
  /** The role it runs as. Needed for a script type that can run as another than its caller's, and the build stops without it. */
  runAsRole?: string;
  title: string;
}

interface Host {
  /** The most seconds a probe's `@timeout` may declare: NetSuite cuts the probe off there. */
  ceiling: number;
  /** Why the ceiling is what it is, as a `@timeout` problem says it, when it is below the usual one. */
  ceilingWhy: string;
  /** Its deployments. Their ids must not depend on the probes: cleanup's inventory lists them too. */
  deployments: (plan: DeploymentPlan) => Deployment[];
  /** What its script record says it does, written into the SDF object as it is. */
  description: string;
  /** Its script file, in the runner's folder. */
  file: string;
  /** How a results page names it as the method. */
  method: string;
  /** Its name in a sentence, after "the". */
  name: string;
  /** Its SDF object type: the object's element, what `object:list` calls it, and its deployment's template (`sdf/<type>-deployment.xml`). */
  objectType: string;
  /** Deployed only when a probe runs in it. Once it is in the account it stays in the project, switched off, since SDF cannot delete it. */
  optional?: true;
  /** The kind of probe it runs, as a timeout message names it. */
  probeKind: string;
  /** Whether a probe runs in it. At most one host takes a probe, and a probe none takes is not runnable. */
  runs: (probe: Placement) => boolean;
  /** The end of its script id (`_rl`), at most two characters: with a runner id of up to 24 the id fits the platform's 40. */
  suffix: string;
  /** The start of its name in the account, which the runner id ends. */
  title: string;
}

/** The most a RESTlet probe's `@timeout` may declare: NetSuite's per-execution limit for RESTlets (unverified). */
export const maxTimeoutSeconds = 300;

/**
 * The most a probe behind a Suitelet host slot may declare: the runner reaches
 * the slot through `requestSuitelet`, which gave up with
 * SSS_REQUEST_TIME_EXCEEDED at about 45 seconds in a sandbox at NetSuite
 * 2026.2. A RESTlet probe that declares a permission runs behind the same call
 * (runner, then slot, then RESTlet host), and `requestRestlet` gave up at about
 * 46 seconds, so it has the same maximum.
 */
const slotMaxTimeoutSeconds = 45;

/** Whether a probe that declares these permissions and `@writes` runs under an execution role: it declares a permission or writes (every writing probe holds the scratch permissions). */
export const needsExecutionRole = (
  probe: Pick<Probe, "permissions" | "writes">,
) => probe.permissions.length > 0 || probe.writes;

/** Whether a probe declares this `@scriptType`, in any case. */
export const isType = (probe: Pick<Probe, "scriptType">, scriptType: string) =>
  probe.scriptType.toLowerCase() === scriptType;

const source =
  "Source: the project's verification folder, through suitescript-verify.";

/** What deploy, cleanup, the inventory, the self-check and the results page know of each host. */
export const hosts: Record<ProbeHost, Host> = {
  "restlet-host": {
    ceiling: slotMaxTimeoutSeconds,
    ceilingWhy:
      " for a RESTlet probe that declares a permission or @writes, since it runs through requestSuitelet and requestRestlet, which gave up at about 45 and 46 seconds in a sandbox at 2026.2",
    // A RESTlet deployment cannot run as a role, so it runs as its caller: its audience is the execution roles of the slots that RESTlet probes go through. An audience cannot be empty, so with none it is the runner's role, and the deployment is off.
    deployments: ({ deployed, roleId, runnerId, slots }) => {
      const { deployId, title } = scriptNames(runnerId, "restlet-host");
      const callers = deployed
        ? slots.filter((slot) => slot.restlet).map((slot) => slot.role.id)
        : [];
      return [
        {
          audience: callers.length > 0 ? [...new Set(callers)] : [roleId],
          id: deployId,
          on: callers.length > 0,
          title,
        },
      ];
    },
    description: `Runs one version-controlled RESTlet probe that declares a permission, by name in a sandbox, when a suitescript-verify Suitelet host slot asks, under the execution role of that slot. ${source}`,
    file: "restlethost.js",
    method:
      "deployed RESTlet (the suitescript-verify RESTlet host, called by the runner through the Suitelet host)",
    name: "RESTlet host",
    objectType: "restlet",
    probeKind: "a RESTlet probe that declares a permission or @writes",
    runs: (probe) => isType(probe, "restlet") && needsExecutionRole(probe),
    suffix: "rh",
    title: "ssv restlet",
  },
  runner: {
    ceiling: maxTimeoutSeconds,
    ceilingWhy: "",
    deployments: ({ roleId, runnerId }) => {
      const { deployId, title } = scriptNames(runnerId, "runner");
      return [{ audience: [roleId], id: deployId, on: true, title }];
    },
    description: `Runs one version-controlled probe by name in a sandbox. ${source}`,
    file: "restlet.js",
    method: "deployed RESTlet (the suitescript-verify runner)",
    name: "runner",
    objectType: "restlet",
    probeKind: "a RESTlet probe",
    runs: (probe) => isType(probe, "restlet") && !needsExecutionRole(probe),
    suffix: "rl",
    title: "ssv runner",
  },
  suitelet: {
    ceiling: slotMaxTimeoutSeconds,
    ceilingWhy:
      " for a Suitelet probe, since requestSuitelet gave up at about 45 seconds in a sandbox at 2026.2",
    // One per slot, for the runner's role only, each running as its slot's execution role. A slot no probe uses is off. Cleanup runs every slot as the runner's role, so no deployment names an execution role.
    deployments: ({ deployed, roleId, runnerId, slots }) =>
      slots.map((slot) => ({
        audience: [roleId],
        id: slot.deploymentId,
        on: slot.used,
        runAsRole: deployed ? slot.role.id : roleId,
        // The slot's own suffix, `s0` to `sz`.
        title: `${scriptNames(runnerId, "suitelet").title} ${slot.deploymentId.slice(-2)}`,
      })),
    description: `Runs one version-controlled Suitelet probe by name in a sandbox, when the suitescript-verify runner asks, under the execution role of its deployment. Never available without login. ${source}`,
    file: "suitelet.js",
    method:
      "deployed Suitelet (the suitescript-verify Suitelet host, called by the runner)",
    name: "Suitelet host",
    objectType: "suitelet",
    probeKind: "a Suitelet probe",
    runs: (probe) => isType(probe, "suitelet"),
    suffix: "sl",
    title: "ssv suitelet",
  },
  "user-event": {
    ceiling: slotMaxTimeoutSeconds,
    ceilingWhy:
      " for a User Event probe, since the Suitelet host that saves the record is reached through requestSuitelet, which gave up at about 45 seconds in a sandbox at 2026.2",
    // One for every probe: NetSuite kept one deployment of a script per record type at 2026.2. It names no role to run as, so the event runs with the role of the slot that saves the record. Its audience is the execution roles of those slots, and the runner's role, which the slot is logged in with: no run showed which of the two NetSuite compares.
    deployments: ({ deployed, roleId, runnerId, scratchRecord, slots }) => {
      const { deployId, title } = scriptNames(runnerId, "user-event");
      const callers = deployed
        ? slots.filter((slot) => slot.event).map((slot) => slot.role.id)
        : [];
      return [
        {
          audience: [...new Set([roleId, ...callers])],
          id: deployId,
          on: callers.length > 0,
          recordType: scratchRecord,
          title,
        },
      ];
    },
    description: `Runs one version-controlled User Event probe by name in a sandbox, when a suitescript-verify Suitelet host slot saves a scratch record for it, with the role of that slot. Any other save runs no probe. ${source}`,
    file: "userevent.js",
    method:
      "deployed User Event script (the suitescript-verify User Event host, run by a scratch record that the Suitelet host saves)",
    name: "User Event host",
    objectType: "usereventscript",
    optional: true,
    probeKind: "a User Event probe",
    // One with no `@event` is run by hand, as every User Event probe was before this host.
    runs: (probe) => isType(probe, "userevent") && probe.hasEvent,
    suffix: "ue",
    title: "ssv event",
  },
};

/** One value for each host. */
export const byHost = <T>(value: (key: ProbeHost) => T) =>
  Object.fromEntries(hostKeys.map((key) => [key, value(key)])) as Record<
    ProbeHost,
    T
  >;

/** The File Cabinet folder the runner and its hosts share. */
export const runnerFolder = (runnerId: string) => runnerId.replaceAll("_", "-");

/**
 * The names a host's script takes from the runner id: the script id (ending in
 * the host's suffix), the deployment id of a host that has one deployment, and
 * the name shown in the account (at most 37 characters). Each fits the
 * platform's 40 characters with an id of up to 24.
 */
export const scriptNames = (runnerId: string, key: ProbeHost) => {
  const { suffix, title } = hosts[key];
  return {
    deployId: `customdeploy_${runnerId}_${suffix}`,
    scriptId: `customscript_${runnerId}_${suffix}`,
    title: `${title} ${runnerId}`,
  };
};

/**
 * The runner a generated object file belongs to, from its name: its id, and
 * whether 1.x wrote it (the `_runner` suffix). The runner's own object and
 * every host's belong to it. Undefined for any other file.
 */
export function runnerOfObjectFile(
  file: string,
): { id: string; legacy: boolean } | undefined {
  const suffixes = hostKeys.map((key) => hosts[key].suffix).join("|");
  const match = new RegExp(
    `^customscript_([a-z0-9_]+)_(${suffixes}|runner)\\.xml$`,
  ).exec(file);
  return match?.[1] === undefined
    ? undefined
    : { id: match[1], legacy: match[2] === "runner" };
}
