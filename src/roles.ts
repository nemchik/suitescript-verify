import { createHash } from "node:crypto";
import {
  isWriting,
  type Probe,
  type ProbePermission,
  permissionLevels,
} from "./probes.ts";
import { scratchPermissions, scratchRecordId } from "./scratch.ts";
import { UsageError } from "./shared.ts";

/**
 * The runner's role and the execution roles (ADR 0005): which permission sets
 * probes declare, the role each set runs under and the Suitelet host slot that
 * role is reached through. `permissionSet` is a probe's declared permissions
 * plus the scratch area's for a writing probe, `planSlots` gives each distinct
 * set a slot (a RESTlet probe with a permission goes through its set's slot
 * too), and `slotCount` is the only limit on how many sets one deploy can hold.
 */

/** What the runner's role holds: logging in with a token and calling a RESTlet. Never a probe's permissions. */
export const runnerRolePermissions: readonly ProbePermission[] = [
  { level: "FULL", permkey: "ADMI_LOGIN_OAUTH2" },
  { level: "FULL", permkey: "ADMI_RESTWEBSERVICES" },
];

/**
 * The Suitelet host's deployment slots, `_s0` to `_sz`: a slot suffix is as
 * long as `_sl`, so a slot's id fits the platform's 40 characters with a runner
 * id of up to 24, which allows one character, a digit or a lowercase letter.
 */
export const slotCount = 36;

/** The one character that names slot `index` in its deployment id: `0` to `9`, then `a` to `z`. */
export const slotChar = (index: number) => index.toString(36);

/** The id of the host's deployment in slot `index`. */
export const slotDeploymentId = (runnerId: string, index: number) =>
  `customdeploy_${runnerId}_s${slotChar(index)}`;

/** The first 20 characters of a runner id: what an execution role's id and a scratch name carry, so each fits the platform's 40. */
export const runnerPrefix = (runnerId: string) => runnerId.slice(0, 20);

const byKey = (a: ProbePermission, b: ProbePermission) =>
  a.permkey < b.permkey ? -1 : a.permkey > b.permkey ? 1 : 0;

/**
 * The permissions a probe runs with: what it declares plus, for a writing
 * probe, FULL on the scratch area (which wins over a lower level it declares
 * for the same key), sorted by key. Every set a role is written for or a host checks
 * comes from here, so the scratch permissions are added in this one place.
 */
export function permissionSet(
  probe: Pick<Probe, "permissions" | "writes">,
  runnerId: string,
): ProbePermission[] {
  const held = new Map(probe.permissions.map((p) => [p.permkey, p]));
  if (isWriting(probe)) {
    for (const p of scratchPermissions(runnerId)) held.set(p.permkey, p);
  }
  return [...held.values()].sort(byKey);
}

/**
 * The set a probe was deployed with, whatever a deploy refuses it for now;
 * undefined when its `@permission` tags cannot be read. A User Event probe
 * writes.
 */
export const deployedSet = (
  probe: Probe,
  runnerId: string,
): ProbePermission[] | undefined =>
  probe.permissionProblems.length > 0
    ? undefined
    : permissionSet(
        { ...probe, writes: probe.writes || probe.hasEvent },
        runnerId,
      );

/** What a role can hold of a permission when read back: no level, or one of NetSuite's. */
export const heldLevels: readonly string[] = ["NONE", ...permissionLevels];

/**
 * The levels the runner reports for a probe, keeping only what the role could
 * have been asked: a key the probe's set holds, with a level name or an
 * `UNREADABLE: ...` or `NOT CHECKED: ...` reason. Anything else is dropped, so nothing unexpected is
 * ever printed or written into a results page. Undefined when no entry is left.
 */
export function readLevels(
  value: unknown,
  allowed: readonly string[],
): Record<string, string> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const levels: Record<string, string> = {};
  for (const [key, level] of Object.entries(value)) {
    if (!allowed.includes(key) || typeof level !== "string") continue;
    if (heldLevels.includes(level)) levels[key] = level;
    else if (
      level.startsWith("UNREADABLE: ") ||
      level.startsWith("NOT CHECKED: ")
    )
      levels[key] = level.slice(0, 200);
  }
  return Object.keys(levels).length > 0 ? levels : undefined;
}

/** A set as one string, `KEY:LEVEL` per permission, sorted: the same set always gives the same text, and no set gives `""`. */
export const permissionSetKey = (set: ProbePermission[]) =>
  [...set]
    .sort(byKey)
    .map(({ level, permkey }) => `${permkey}:${level}`)
    .join(",");

/** The text of the set that holds only the scratch permissions: the slot with this set is the one cleanup empties the scratch area through. */
export const scratchSetKey = (runnerId: string) =>
  permissionSetKey(scratchPermissions(runnerId));

/** An execution role: a role the deploy writes for one permission set. */
export interface ExecutionRole {
  /** The role's script id, `customrole_<runner id, up to 20 characters>_<hash>`: at most 40 characters. */
  id: string;
  /** The name shown in the account, at most 40 characters. */
  name: string;
  permissions: ProbePermission[];
}

/** The name prefix that marks a role as an execution role, so a later deploy can tell it from the runner's. */
export const executionRoleNamePrefix = "ssv exec ";

/**
 * The role for a permission set. Its id and name carry the first 8 hex digits
 * of a sha256 of the runner id and the set, so a changed set gets a new role,
 * the same set gets the same role, and two runners in one account never share one.
 */
export function executionRole(
  runnerId: string,
  set: ProbePermission[],
): ExecutionRole {
  const hash = createHash("sha256")
    .update(`${runnerId}\0${permissionSetKey(set)}`)
    .digest("hex")
    .slice(0, 8);
  return {
    id: `customrole_${runnerPrefix(runnerId)}_${hash}`,
    name: `${executionRoleNamePrefix}${hash} ${runnerId.slice(0, 22)}`,
    permissions: [...set].sort(byKey),
  };
}

/**
 * The scratch record type names the roles that hold its permission, and a
 * role names it back (SDF refuses either side alone). This is the one place
 * that decides which roles those are: the current execution roles whose set
 * holds the scratch record type, in id order. A role no slot uses is written
 * inactive without it, so it is never named here (a deploy that names an
 * inactive role fails).
 */
export const scratchRecordRoleIds = (
  roles: Iterable<ExecutionRole>,
  runnerId: string,
): string[] =>
  [...roles]
    .filter(({ permissions }) =>
      permissions.some(({ permkey }) => permkey === scratchRecordId(runnerId)),
    )
    .map(({ id }) => id)
    .sort();

/** A Suitelet host deployment and what it runs as. */
export interface Slot {
  /** The deployment's script id. */
  deploymentId: string;
  /** Whether a User Event probe goes through this slot: its role must be in that host's audience. */
  event: boolean;
  /** The permission set text of the role the slot runs as (see `permissionSetKey`). */
  key: string;
  /** The slugs of the probes that go through this slot. */
  probes: string[];
  role: ExecutionRole;
  /** Whether a RESTlet probe goes through this slot to the RESTlet host: its role must be in that host's audience. */
  restlet: boolean;
  /** Whether a probe uses the slot: an unused one is switched off. */
  used: boolean;
}

/**
 * Assigns the probes' permission sets to the host's slots: each distinct set
 * once, in the order of its text, with the set of no permissions always first
 * (slot 0) so the host answers the self-check even with no probes. A set that
 * no probe declares leaves its slot unused, switched off and running as the
 * role of no permissions. The set of only the scratch permissions always has
 * a slot too (cleanup's emptying action runs through it), used or not. More sets than slots is an error.
 */
export function planSlots(
  runnerId: string,
  probes: (Pick<Probe, "permissions" | "slug" | "writes"> & {
    event?: boolean;
    restlet?: boolean;
  })[],
): { slots: Slot[]; slotOf: Map<string, Slot> } {
  const sets = new Map<
    string,
    {
      event: boolean;
      probes: string[];
      restlet: boolean;
      set: ProbePermission[];
    }
  >([
    ["", { event: false, probes: [], restlet: false, set: [] }],
    // The scratch-only set, always planned: cleanup empties the scratch area through it.
    [
      scratchSetKey(runnerId),
      {
        event: false,
        probes: [],
        restlet: false,
        set: scratchPermissions(runnerId),
      },
    ],
  ]);
  for (const probe of probes) {
    const set = permissionSet(probe, runnerId);
    const key = permissionSetKey(set);
    const known = sets.get(key) ?? {
      event: false,
      probes: [],
      restlet: false,
      set,
    };
    known.probes.push(probe.slug);
    known.event ||= probe.event === true;
    known.restlet ||= probe.restlet === true;
    sets.set(key, known);
  }
  const keys = [...sets.keys()].sort();
  if (keys.length > slotCount) {
    throw new UsageError(
      `The probes declare ${keys.length} different sets of permissions, and the Suitelet host has ${slotCount} slots. Share permissions between probes, or declare fewer sets.`,
    );
  }
  const empty = executionRole(runnerId, []);
  const slots: Slot[] = Array.from({ length: slotCount }, (_, index) => {
    const key = keys[index];
    const entry = key === undefined ? undefined : sets.get(key);
    return {
      deploymentId: slotDeploymentId(runnerId, index),
      event: entry?.event ?? false,
      key: key ?? "",
      probes: entry?.probes ?? [],
      restlet: entry?.restlet ?? false,
      role: entry ? executionRole(runnerId, entry.set) : empty,
      used: entry !== undefined,
    };
  });
  const slotOf = new Map<string, Slot>();
  for (const slot of slots) {
    for (const slug of slot.probes) slotOf.set(slug, slot);
  }
  return { slotOf, slots };
}
