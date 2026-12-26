import {
  aboveView,
  isRunnable,
  isWriting,
  listProbes,
  type Probe,
} from "./probes.ts";
import { permissionSet } from "./roles.ts";
import { scratchFolderPermissionKey, scratchPermissions } from "./scratch.ts";

/**
 * The scratch area's standard permission keys, which a writing probe may hold
 * above VIEW without it counting as a standard-record write. The scratch
 * record type's own key is a custom record's (`customrecord_`).
 */
const scratchPermissionKeys: ReadonlySet<string> = new Set([
  scratchFolderPermissionKey,
]);

/** The flag on a row whose permission is a standard record's, written above VIEW. */
export const standardWriteFlag = "standard-record write";

/** The flag on a row for a write that no permission shows. */
export const noPermissionFlag = "write with no permission";

/** The flag on a row for a permission added for the scratch area, which every writing probe's role holds at FULL. */
export const scratchFlag = "scratch area";

/** A permission key that is a custom record's or the scratch area's, never a standard record's. */
const isOwnKey = (permkey: string) =>
  permkey.toLowerCase().startsWith("customrecord") ||
  scratchPermissionKeys.has(permkey);

/** One line of the writing-probe table. */
export interface WritingRow {
  flags: string[];
  /** The level, or `-` for a write no permission shows. */
  level: string;
  /** The permission key, or `-` for a write no permission shows. */
  permission: string;
  probe: string;
}

/** The probes a deploy would include that write (`@writes` or a level above VIEW). */
export const writingProbes = (probes: Probe[]) =>
  probes.filter(isRunnable).filter(isWriting);

/**
 * The table's rows: one per permission each writing probe's execution role
 * holds, at the level the role gets (the VIEW ones too), flagged when it is a
 * standard record's written above VIEW, and flagged as added for the scratch
 * area when it is one of the scratch area's (FULL on the scratch record type
 * and on Documents and Files, so the whole File Cabinet). One more row for each
 * `@writes` probe, flagged as a write no permission shows.
 */
export function writingRows(probes: Probe[], runnerId: string): WritingRow[] {
  const scratchKeys = new Set(
    scratchPermissions(runnerId).map(({ permkey }) => permkey),
  );
  return writingProbes(probes).flatMap((probe) => [
    ...permissionSet(probe, runnerId).map((p) => ({
      flags: scratchKeys.has(p.permkey)
        ? [scratchFlag]
        : aboveView(p.level) && !isOwnKey(p.permkey)
          ? [standardWriteFlag]
          : [],
      level: p.level,
      permission: p.permkey,
      probe: probe.slug,
    })),
    ...(probe.writes
      ? [
          {
            flags: [noPermissionFlag],
            level: "-",
            permission: "-",
            probe: probe.slug,
          },
        ]
      : []),
  ]);
}

/** The words that approve a deploy, lowest first. */
export const approvalLevels = [
  "VIEW",
  "WRITES",
  "CREATE",
  "EDIT",
  "FULL",
] as const;
export type ApprovalLevel = (typeof approvalLevels)[number];

/** Whether `level` is no higher than `limit`. */
export const isWithin = (level: ApprovalLevel, limit: ApprovalLevel) =>
  approvalLevels.indexOf(level) <= approvalLevels.indexOf(limit);

/**
 * The word the person types to approve a deploy: the highest level among the
 * writing probes, `FULL` > `EDIT` > `CREATE` > `WRITES` (only `@writes` probes
 * with nothing above VIEW) > `VIEW` (no writing probes). It counts the levels a
 * probe declares only: the scratch permissions every writing probe holds at
 * FULL do not raise it, or `WRITES` could never be asked for.
 */
export function approvalWord(probes: Probe[]): ApprovalLevel {
  const rank = (probe: Probe) =>
    Math.max(
      1,
      ...probe.permissions.map((p) =>
        aboveView(p.level) ? approvalLevels.indexOf(p.level) : 0,
      ),
    );
  const highest = Math.max(0, ...writingProbes(probes).map(rank));
  return approvalLevels[highest] ?? "VIEW";
}

/** The writing-probe table as plain text, or a line saying there are none. */
export function formatWritingTable(probes: Probe[], runnerId: string): string {
  const rows = writingRows(probes, runnerId);
  if (rows.length === 0) return "Writing probes: none.";
  const head = ["Probe", "Permission", "Level", "Flags"];
  const body = rows.map((r) => [
    r.probe,
    r.permission,
    r.level,
    r.flags.join("; "),
  ]);
  const widths = head.map((h, i) =>
    Math.max(h.length, ...body.map((row) => row[i]?.length ?? 0)),
  );
  const line = (cells: string[]) =>
    cells
      .map((cell, i) => cell.padEnd(widths[i] ?? 0))
      .join("  ")
      .trimEnd();
  return [
    "Writing probes this deploy includes:",
    line(head),
    ...body.map(line),
    "",
    `Every permission each probe's execution role holds is listed. Rows flagged "${scratchFlag}" are added for the scratch area to every writing probe, so each holds Documents and Files at FULL, the whole File Cabinet. They do not raise the word to type, which counts only the levels a probe declares.`,
  ].join("\n");
}

/** What a deploy's approval is for: the table, the word to type and what it covers. */
export function deployApproval(
  dir: string,
  extraTags: readonly string[],
  runnerId: string,
) {
  const probes = listProbes(dir, extraTags);
  const word = approvalWord(probes);
  return {
    included: writingProbes(probes).length > 0,
    probes: probes.filter(isRunnable).map(({ slug }) => slug),
    table: formatWritingTable(probes, runnerId),
    word,
    writing: writingProbes(probes).map(({ slug }) => slug),
  };
}
