import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
import { type ApprovalLevel, approvalLevels, isWithin } from "./approval.ts";
import { type Config, gitState } from "./config.ts";

/**
 * The standing approval (ADR 0007): a person's grant, kept in a gitignored
 * file in the verification folder, that lets `deploy --approved` run with no
 * terminal while every bound in it holds. It stops mistakes. Whoever can write
 * the file can forge one, so nothing here is a security boundary.
 */

/** The longest a person may approve deploys for. */
export const maxApprovalDays = 30;

const dayMs = 86_400_000;

/** The grant and the log of what it was used for: one `.gitignore` pattern covers both. */
const grantFile = (config: Config) =>
  join(config.root, "standing-approval.json");
const logFile = (config: Config) => join(config.root, "standing-approval.log");

/** What the grant file holds. The account and the folder are kept as hashes, so neither shows in a transcript. */
interface Grant {
  account: string;
  expires: string;
  folder: string;
  granted: string;
  level: ApprovalLevel;
  roleId: string;
  runnerId: string;
}

const hash = (text: string) =>
  createHash("sha256").update(text).digest("hex").slice(0, 16);

/** What a grant made for this project now would be bound to. */
const bindings = (config: Config, account: string) => ({
  account: hash(account.toUpperCase()),
  folder: hash(realpathSync.native(config.root)),
  roleId: config.roleId,
  runnerId: config.runnerId,
});

/**
 * A plain hash of the grant: it catches a field changed by hand (a later end
 * date, a higher level). It has no secret, so it does not stop a forgery.
 */
const checksum = (g: Grant) =>
  hash(
    JSON.stringify([
      g.account,
      g.expires,
      g.folder,
      g.granted,
      g.level,
      g.roleId,
      g.runnerId,
    ]),
  );

/** A moment as a person reads it: `2027-01-05 15:03 UTC`. */
const shownTime = (iso: string) => `${iso.slice(0, 16).replace("T", " ")} UTC`;

/** The grant in the file; undefined when there is none, null when it is not one `approve` wrote. */
function readGrant(config: Config): Grant | null | undefined {
  const file = grantFile(config);
  if (!existsSync(file)) return undefined;
  try {
    const { check, ...grant } = JSON.parse(
      readFileSync(file, "utf8"),
    ) as Grant & {
      check: string;
    };
    return check === checksum(grant) ? grant : null;
  } catch {
    return null;
  }
}

/** Why git would let the grant into a commit, or out of one; empty when it would not, or outside a repository. */
export function gitProblems(project: string, config: Config): string[] {
  const files = [grantFile(config), logFile(config)].map((path) =>
    relative(project, path).replaceAll("\\", "/"),
  );
  return files.flatMap((file) => {
    const { ignored, tracked } = gitState(project, file);
    if (tracked)
      return [`${file} is tracked by git: run git rm --cached ${file}.`];
    return ignored
      ? []
      : [
          `${file} is not gitignored: add ${file.replace(/\.[a-z]+$/, ".*")} to .gitignore.`,
        ];
  });
}

/** The end of an approval made now for `days` days. */
export const approvalEnd = (days: number) => {
  const granted = Date.now();
  return {
    expires: new Date(granted + days * dayMs).toISOString(),
    granted: new Date(granted).toISOString(),
  };
};

/** Saves the grant, replacing any earlier one. The caller has a person's typed confirmation. */
export function saveGrant(
  config: Config,
  account: string,
  level: ApprovalLevel,
  times: { expires: string; granted: string },
) {
  const grant: Grant = { ...bindings(config, account), ...times, level };
  writeFileSync(
    grantFile(config),
    `${JSON.stringify({ ...grant, check: checksum(grant) }, null, 2)}\n`,
  );
}

/** Deletes the grant; false when there was none. */
export function deleteGrant(config: Config): boolean {
  const file = grantFile(config);
  if (!existsSync(file)) return false;
  rmSync(file);
  return true;
}

/** A standing approval and why it does not hold here and now; empty problems when it does. */
export interface Standing {
  /** The approval in a few words, for a message. */
  text: string;
  level?: ApprovalLevel;
  problems: string[];
}

/**
 * Reads the grant and checks its bounds against this project and, when given,
 * the level a deploy needs. Undefined when nobody granted one. Everything it
 * cannot confirm is a problem.
 */
export function readStanding(
  project: string,
  config: Config,
  account: string,
  needed?: ApprovalLevel,
): Standing | undefined {
  const grant = readGrant(config);
  if (grant === undefined) return undefined;
  if (grant === null) {
    return {
      problems: [
        "The grant was edited or damaged after a person made it, so it counts for nothing.",
      ],
      text: "unreadable",
    };
  }
  const now = Date.now();
  const from = Date.parse(grant.granted);
  const until = Date.parse(grant.expires);
  const here = bindings(config, account);
  const checks: [boolean, string][] = [
    [now < until, `It ended on ${shownTime(grant.expires)}.`],
    [now >= from, "It starts in the future: check this machine's clock."],
    [
      until - from <= maxApprovalDays * dayMs,
      `It lasts longer than ${maxApprovalDays} days.`,
    ],
    [
      grant.account === here.account,
      "It was made for another sandbox account.",
    ],
    [
      grant.runnerId === here.runnerId,
      `It was made for the runner id ${grant.runnerId}, not ${here.runnerId}.`,
    ],
    [
      grant.roleId === here.roleId,
      `It was made for the runner's role ${grant.roleId}, not ${here.roleId}.`,
    ],
    [
      grant.folder === here.folder,
      "It was made in another folder: a copied grant does not count.",
    ],
    [
      needed === undefined || isWithin(needed, grant.level),
      `This deploy needs ${needed}, above the approved ${grant.level}.`,
    ],
  ];
  return {
    level: grant.level,
    problems: [
      ...checks.filter(([holds]) => !holds).map(([, problem]) => problem),
      ...gitProblems(project, config),
    ],
    text: `up to ${grant.level}, runner id ${grant.runnerId}, made ${shownTime(grant.granted)}, ends ${shownTime(grant.expires)}`,
  };
}

/** Adds a line to the log before an unattended deploy sends anything; it holds no account identifier. */
export const logDeploy = (
  config: Config,
  entry: {
    approvedUpTo: ApprovalLevel | undefined;
    build: string;
    level: ApprovalLevel;
    probes: string[];
    writing: string[];
  },
) =>
  appendFileSync(
    logFile(config),
    `${JSON.stringify({ time: new Date().toISOString(), ...entry })}\n`,
  );

/** What each level adds to the ones below it, for the person about to approve one. */
const levelMeaning: Record<ApprovalLevel, string> = {
  CREATE: "probes that create records",
  EDIT: "probes that change records",
  FULL: "probes that delete records, or hold any other permission at its highest level",
  VIEW: "probes that do not declare a write",
  WRITES:
    "probes that declare @writes: writes no permission shows, such as sending email or calling other systems",
};

/** What a person approves, in plain words, before they type the level. */
export function explainApproval(
  config: Config,
  level: ApprovalLevel,
  expires: string,
): string {
  const covered = approvalLevels.filter((l) => isWithin(l, level));
  return [
    `Standing approval for deploys, up to ${level}, until ${shownTime(expires)}.`,
    "",
    "Until then, or until you revoke it, anyone who can run commands in this folder, an agent included, can deploy probes to this sandbox without asking you. It covers:",
    ...covered.map((l) => `- ${l}: ${levelMeaning[l]}`),
    "",
    "Before you approve:",
    "- An agent writes the probes and runs them. Nobody has to read them first.",
    "- The level limits how much a probe may do to a record, not which records: it covers every record type and setup permission a probe can declare.",
    ...(level === "VIEW"
      ? [
          "- Even at VIEW, a deploy rewrites the runner and its roles, and a probe can read records, save a search and change addresses.",
        ]
      : [
          `- From WRITES up, every writing probe can also read, change and delete any file in the File Cabinet, whatever it declares. WRITES is not a small step below CREATE.`,
        ]),
    "- It stops mistakes, not an agent set on getting around it: one with a shell can write this file itself.",
    "",
    `Good only for this sandbox account, the runner id ${config.runnerId}, the role ${config.roleId} and this folder.`,
    "Never covered: cleanup, setup, production, Oracle's license and credentials.",
    "",
  ].join("\n");
}
