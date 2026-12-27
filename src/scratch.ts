import { maxTimeoutSeconds, type ProbePermission } from "./probes.ts";

/**
 * The scratch area (ADR 0005): a custom record type and a File Cabinet folder
 * for each runner id, where a writing probe keeps what it creates. The host
 * running a writing probe deletes a run's items when the probe finishes and
 * sweeps older ones at the start of each write run.
 */

/** The record type's script id, `customrecord_<runner id>_sc`: 40 characters at most for a runner id of up to 24. */
export const scratchRecordId = (runnerId: string) =>
  `customrecord_${runnerId}_sc`;

/** The folder's name inside the runner's own folder. */
export const scratchFolderName = "scratch";

/**
 * The file that makes the deploy create the scratch folder (SDF deploys a
 * folder through its files), also how the host finds the folder's id.
 */
export const scratchMarkerFile = "readme.txt";

/** The permission key a role needs for the File Cabinet folder: Documents and Files (no per-folder key was found in the permission list; unverified). */
export const scratchFolderPermissionKey = "LIST_FILECABINET";

/** The permissions every writing probe's set holds, whatever it declares: FULL on the scratch record type and the scratch folder. */
export const scratchPermissions = (runnerId: string): ProbePermission[] => [
  { level: "FULL", permkey: scratchRecordId(runnerId) },
  { level: "FULL", permkey: scratchFolderPermissionKey },
];

/** How much longer than the longest allowed timeout a scratch item must be before a write run sweeps it. */
export const scratchSweepMarginSeconds = 60;

/** A scratch item older than this is swept at the start of a write run: the longest `@timeout` a probe may declare, plus the margin. */
export const scratchMaxAgeSeconds =
  maxTimeoutSeconds + scratchSweepMarginSeconds;

/** One report of the scratch area, as the runner passes it on: counts of what a step deleted and, when it failed, how many items it could not delete and why. */
export type ScratchReport = {
  error?: string;
  failed?: number;
  files?: number;
  folders?: number;
  records?: number;
};

/** The scratch area's report on a run: what the sweep before it and the cleanup after it did. */
export type ScratchReports = { cleanup?: ScratchReport; sweep?: ScratchReport };

const count = (value: unknown) =>
  typeof value === "number" && Number.isInteger(value) && value >= 0
    ? value
    : undefined;

export const readReport = (value: unknown): ScratchReport | undefined => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const given = value as Record<string, unknown>;
  const report: ScratchReport = {};
  for (const key of ["failed", "files", "folders", "records"] as const) {
    const n = count(given[key]);
    if (n !== undefined) report[key] = n;
  }
  if (typeof given.error === "string") report.error = given.error.slice(0, 500);
  return report;
};

/**
 * The scratch report from the runner's answer, each report kept the way the
 * runner keeps it (the same rule as `hostScratch` in the runner template):
 * counts only as whole numbers, `error` as text cut short, anything else
 * dropped. Undefined when there is none.
 */
export function readScratch(value: unknown): ScratchReports | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const given = value as Record<string, unknown>;
  const reports: ScratchReports = {};
  for (const key of ["cleanup", "sweep"] as const) {
    const report = readReport(given[key]);
    if (report) reports[key] = report;
  }
  return reports.cleanup || reports.sweep ? reports : undefined;
}

/** The reports with each reason withheld, for one that does not pass the output checks: the counts alone are safe to show. */
export const withholdReasons = (
  reports: ScratchReports | undefined,
): ScratchReports | undefined =>
  reports &&
  Object.fromEntries(
    Object.entries(reports).map(([step, report]) => [
      step,
      report.error === undefined
        ? report
        : {
            ...report,
            error: "the reason is withheld: it did not pass the output checks",
          },
    ]),
  );

/** What a failed step left behind, in words: the count when the host gave one. */
const left = (report: ScratchReport) =>
  report.failed === undefined
    ? "some scratch items"
    : `${report.failed} scratch item(s)`;

/** The warnings for a run whose cleanup or sweep failed (a step that went fine says nothing). */
export function scratchWarnings(reports: ScratchReports | undefined) {
  const warnings: string[] = [];
  const next =
    "The next write run's sweep removes anything old enough, and `cleanup` removes the rest.";
  const { cleanup, sweep } = reports ?? {};
  if (cleanup?.error !== undefined) {
    warnings.push(
      `WARNING: the scratch cleanup after this run failed, so ${left(cleanup)} may still be in the sandbox${cleanup.error ? ` (${cleanup.error})` : ""}. ${next}`,
    );
  }
  if (sweep?.error !== undefined) {
    warnings.push(
      `WARNING: the scratch sweep before this run failed, so ${left(sweep)} from earlier runs may still be in the sandbox${sweep.error ? ` (${sweep.error})` : ""}. ${next}`,
    );
  }
  return warnings;
}
