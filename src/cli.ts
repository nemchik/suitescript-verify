import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { createInterface } from "node:readline/promises";
import {
  type ApprovalLevel,
  approvalLevels,
  deployApproval,
} from "./approval.ts";
import { certificate } from "./certificate.ts";
import { installCliSteps } from "./cli-install.ts";
import {
  type Config,
  loadConfig,
  resultsDirGuidance,
  resultsDirKey,
  runnerIdKey,
  suggestedResultsDir,
} from "./config.ts";
import {
  formatChecks,
  inVerificationFolder,
  names,
  runChecks,
} from "./doctor.ts";
import { envNames } from "./envfile.ts";
import {
  footprintChecks,
  formatFootprint,
  readFootprint,
} from "./footprint.ts";
import { guide, guideSection, guideUsage } from "./guide.ts";
import { init } from "./init.ts";
import { scrub } from "./netsuite.ts";
import { callRunner, knownIds, runProbe } from "./run.ts";
import { readReport } from "./scratch.ts";
import {
  buildFingerprint,
  buildSdfProject,
  recordAppliedRoles,
} from "./sdf.ts";
import { selfCheckStep } from "./selfcheck.ts";
import { setup } from "./setup.ts";
import {
  ask,
  confirmWrite,
  flagValue,
  needsTerminal,
  positionals,
  requireSandbox,
  saveEnv,
  suitecloud,
  UsageError,
} from "./shared.ts";
import {
  approvalEnd,
  deleteGrant,
  explainApproval,
  gitProblems,
  logDeploy,
  maxApprovalDays,
  readStanding,
  type Standing,
  saveGrant,
} from "./standing.ts";
import { packageVersion } from "./version.ts";

export const USAGE = `Usage: suitescript-verify <command> [options]

Commands:
  init [--results-dir <path>]          Scaffold the folders and .env, and print a to-do list; the results folder is yours to choose (suggested: docs/verification/results). At a terminal it offers to continue into setup
  setup [--keys-dir <path>]            Walk through the whole setup at your own terminal, skipping each step doctor already passes
  doctor                               Check the setup, then the deployed runner's self-check (reads only); each failing step says who does it
  certificate [--only runner|sdf] [--keys-dir <path>] [--overwrite | --keep]
                                       Generate the key pairs outside the project
  passkey [--overwrite | --keep]       Generate the SuiteCloud passkey into .env.local
  env set NAME=value [--overwrite | --keep]
                                       Save a setting in .env.local
  setup-ci                             Register the SDF login (account:setup:ci)
  deploy [--approved]                  Dry-run the runner deployment; --approved deploys, from your own terminal or under a standing approval
  approve --level <${approvalLevels.join("|")}> --days <1-${maxApprovalDays}>
                                       Let deploys up to that level run with no one at a terminal, until the end date (you type the level at your own terminal); with no options, show the current approval
  revoke                               End the standing approval now; needs no terminal
  run <probe> [--param name=value ...] [--draft]              Run one RESTlet or Suitelet probe through the runner; --draft writes a results page
  cleanup [--approved]                 List what the runner id left in the sandbox; --approved empties the scratch area, switches the deployments off and the execution roles inactive (dry run without it)
  ${guideUsage.padEnd(37)}Print the installed guide: the README, or the guide file of that name (for example guide troubleshooting); needs no setup
  version, --version                   Print the package version
  help                                 Show this help

Every command takes --dir <path> to move the verification folder (default verification).

Probes run in a NetSuite sandbox only. The package never accepts Oracle's SuiteCloud license.
Install the SuiteCloud CLI in your project and accept the license yourself:
${installCliSteps}`;

const dirFlag = (args: string[]) => flagValue(args, "--dir");

/** Loads the layered configuration; a problem stops every command except the reporting ones. */
function configure(args: string[], refuse: boolean): Config {
  const config = loadConfig(process.cwd(), dirFlag(args));
  if (refuse && config.problems.length > 0) {
    throw new UsageError(
      `Refusing to run:\n${config.problems.map((p) => `- ${p.message}`).join("\n")}`,
    );
  }
  return config;
}

/** Loads the configuration for `doctor` and `init`, which report problems instead of refusing. */
function reporting(args: string[]): Config {
  const config = configure(args, false);
  if (config.problems.length > 0) {
    console.log("Configuration problems:");
    for (const problem of config.problems) console.log(`- ${problem.message}`);
    console.log("");
  }
  return config;
}

async function doctor(args: string[]): Promise<number> {
  const config = reporting(args);
  const project = process.cwd();
  const checks = runChecks(project, config);
  // Every other step would read the wrong folder: report only the real problem.
  if (!inVerificationFolder(project, config)) {
    const selfCheck = await selfCheckStep(config);
    checks.push(selfCheck);
    checks.push(...(await footprintChecks(config)));
  }
  console.log(formatChecks(checks));
  const standing = readStanding(
    project,
    config,
    config.values[names.account] ?? "",
  );
  if (standing) console.log(`\n${standingLines(standing)}`);
  return config.problems.length === 0 && checks.every((c) => c.ok) ? 0 : 1;
}

/** The results folder `init` was told to use: the flag, or a prompt at a terminal when the key is not set. Never a silent default. */
async function chooseResultsDir(
  config: Config,
  args: string[],
): Promise<string | undefined> {
  const flagged = flagValue(args, "--results-dir");
  // Already configured: the flag is passed on only so `init` can say it was ignored.
  if (config.resultsDir !== undefined || flagged !== undefined) return flagged;
  if (!process.stdin.isTTY) {
    throw new UsageError(
      `${resultsDirKey} is not set. ${resultsDirGuidance} Nothing was created.`,
    );
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(
    `Where should results pages live in this project? [${suggestedResultsDir}] `,
  );
  rl.close();
  return answer.trim() || suggestedResultsDir;
}

async function initCommand(args: string[]): Promise<number> {
  const config = reporting(args);
  console.log(
    init(process.cwd(), config, await chooseResultsDir(config, args)),
  );
  if (!process.stdin.isTTY) return 0;
  const answer = await ask(
    "\nContinue into guided setup now (suitescript-verify setup)? [y/N] ",
  );
  return /^y(es)?$/i.test(answer?.trim() ?? "") ? setupCommand(args) : 0;
}

function setupCommand(args: string[]): Promise<number> {
  return setup(process.cwd(), args, {
    approval: (config) =>
      deployApproval(config.probesDir, config.extraTags, config.runnerId),
    configure: () => configure(args, true),
    deploy: async (config) => {
      prepareDeploy(config);
      return deploySteps(config, true);
    },
    doctor: () => doctor(args),
    setupCi: () => setupCi(args),
  });
}

/** The generated SDF Objects folder, relative to where the CLI runs. */
const objectsDir = (config: Config) =>
  relative(process.cwd(), join(config.sdfDir, "src", "Objects")) || ".";

/**
 * Generates the runner and its SDF project. A runner generated here under
 * another id may still be deployed (the SuiteCloud CLI cannot delete a script),
 * so say how to turn it off.
 */
function buildRunner(config: Config, deployed: boolean, rolesOnly = false) {
  const built = buildSdfProject(config, { deployed, rolesOnly });
  for (const { id, legacy } of built.replacedRunners) {
    console.warn(
      legacy
        ? `This folder held a suitescript-verify 1.x runner for the id "${id}" (customscript_${id}_runner), which may still be deployed in the sandbox. To turn it off, run cleanup --approved with suitescript-verify 1.x and ${runnerIdKey}=${id}, but first delete customrole_*.xml, customscript_*_rl.xml, customscript_*_sl.xml and customscript_*_rh.xml from ${objectsDir(config)}, or 1.x cannot build the folder. ${guideSection("setup", `Upgrading from 1.x`)}`
        : `This folder held a runner for the id "${id}", which may still be deployed in the sandbox. To turn it off, run cleanup with ${runnerIdKey}=${id}, then switch back.`,
    );
  }
  return built;
}

/** Generates the runner with its deployments on and says what a deploy uploads. Sends nothing. */
function prepareDeploy(config: Config) {
  requireSandbox(config);
  const { files, restletHostSlugs, slugs, suiteletSlugs } = buildRunner(
    config,
    true,
  );
  console.log(`Probes in the runner: ${slugs.join(", ") || "(none)"}`);
  console.log(
    `Probes in the Suitelet host: ${suiteletSlugs.join(", ") || "(none)"}`,
  );
  console.log(
    `Probes in the RESTlet host: ${restletHostSlugs.join(", ") || "(none)"}`,
  );
  console.log(`Files to upload: ${files.join(", ")}`);
}

/** A standing approval as `approve` and `doctor` show it, with each bound that fails. */
const standingLines = ({ problems, text }: Standing) =>
  [
    `Standing approval for deploys: ${text}.${problems.length > 0 ? " It covers no deploy now:" : " End it with suitescript-verify revoke."}`,
    ...problems.map((problem) => `- ${problem}`),
  ].join("\n");

/**
 * Why the SDF login a deploy uses is not for this project's account; undefined
 * when it is. Nothing else checks it: the SuiteCloud CLI deploys wherever the
 * login in `project.json` points, so with no person watching it must be checked.
 */
async function sdfLoginProblem(
  config: Config,
  account: string,
): Promise<string | undefined> {
  const authId = readSdfProject(
    join(config.sdfDir, "project.json"),
  )?.defaultAuthId;
  if (typeof authId !== "string" || authId === "") {
    return "The SDF project names no SDF login. Run suitescript-verify setup-ci.";
  }
  const stored = await storedSdfLogin(config, authId);
  if (!stored.login) {
    // Its output can name the account, so only a hint it matches is printed.
    printHints(stored.output);
    return "The SuiteCloud CLI could not read which account the SDF login is for. Run suitescript-verify doctor.";
  }
  return stored.login.account.toUpperCase() === account.toUpperCase()
    ? undefined
    : `The SDF login this project deploys with is for a different account than ${names.account}.`;
}

/** The standing approval's command: shows it, or grants one once a person types the level. */
async function approve(args: string[]): Promise<number> {
  const config = configure(args, true);
  const { account } = requireSandbox(config);
  const project = process.cwd();
  const wanted = flagValue(args, "--level");
  const daysText = flagValue(args, "--days");
  if (wanted === undefined && daysText === undefined) {
    const standing = readStanding(project, config, account);
    console.log(
      standing
        ? standingLines(standing)
        : "No standing approval: every real deploy needs a person at a terminal.",
    );
    return 0;
  }
  const level = approvalLevels.find((l) => l === wanted);
  if (!level) {
    throw new UsageError(
      `--level needs the highest level to approve: ${approvalLevels.join(", ")}.`,
    );
  }
  const days = /^\d+$/.test(daysText ?? "") ? Number(daysText) : 0;
  if (days < 1 || days > maxApprovalDays) {
    throw new UsageError(
      `--days needs a whole number of days, 1 to ${maxApprovalDays}.`,
    );
  }
  if (!process.stdin.isTTY) {
    throw new UsageError(
      "Only a person at a terminal can give a standing approval. Ask the user to run this same command in their own terminal.",
    );
  }
  const problems = gitProblems(project, config);
  const loginProblem = await sdfLoginProblem(config, account);
  if (loginProblem) problems.push(loginProblem);
  if (problems.length > 0) {
    throw new UsageError(
      `Fix this first. Nothing was approved:\n${problems.map((p) => `- ${p}`).join("\n")}`,
    );
  }
  const times = approvalEnd(days);
  console.log(explainApproval(config, level, times.expires));
  await confirmWrite(level, `This approves deploys up to ${level} in advance`);
  saveGrant(config, account, level, times);
  console.log(
    `Approved. End it at any time with suitescript-verify revoke. An agent's own permission rules should refuse the approve command. ${guideSection("deploy", `Standing approval`)}`,
  );
  return 0;
}

/** Ends the standing approval. Never refused: not for a broken configuration, nor for want of a terminal. */
function revoke(args: string[]): number {
  console.log(
    deleteGrant(configure(args, false))
      ? "Revoked the standing approval. Every real deploy needs a person at a terminal again."
      : "No standing approval to revoke in this folder.",
  );
  return 0;
}

/** Lets a deploy with no terminal go on when a standing approval covers it, and leaves a trace; refuses otherwise. */
async function useStandingApproval(
  config: Config,
  what: string,
  build: string,
  { probes, word, writing }: ReturnType<typeof deployApproval>,
) {
  const { account } = requireSandbox(config);
  const standing = readStanding(process.cwd(), config, account, word);
  if (!standing) throw new UsageError(needsTerminal(what));
  const { level, problems, text } = standing;
  if (problems.length === 0) {
    const problem = await sdfLoginProblem(config, account);
    if (problem) problems.push(problem);
  }
  if (problems.length > 0) {
    throw new UsageError(`${needsTerminal(what)}\n${uncovered(problems)}`);
  }
  logDeploy(config, {
    approvedUpTo: level,
    build,
    level: word,
    probes,
    writing,
  });
  console.log(
    `\nUsing the standing approval: ${text}. This deploy is ${word}.`,
  );
}

const uncovered = (problems: string[]) =>
  `The standing approval does not cover this deploy:\n${problems.map((p) => `- ${p}`).join("\n")}`;

/** What the dry run adds when there is a standing approval. */
function standingHint(config: Config, word: ApprovalLevel): string {
  const standing = readStanding(
    process.cwd(),
    config,
    requireSandbox(config).account,
    word,
  );
  if (!standing) return "";
  return standing.problems.length > 0
    ? `\n${uncovered(standing.problems)}`
    : `\nA standing approval covers this deploy (${standing.text}), so an agent may rerun with --approved without asking. That run also checks which account the SDF login is for.`;
}

async function deploy(args: string[]): Promise<number> {
  const config = configure(args, true);
  prepareDeploy(config);
  const approved = args.includes("--approved");
  const unattended = approved && !process.stdin.isTTY;
  // Read before the probes are judged, so a probe changed at any later moment differs from it.
  const build = unattended ? buildFingerprint(config) : undefined;
  const approval = deployApproval(
    config.probesDir,
    config.extraTags,
    config.runnerId,
  );
  const { included, table, word } = approval;
  console.log(`\n${table}`);
  if (approved) {
    const what = included
      ? "This deploys to the sandbox, including the writing probes above"
      : "This deploys to the sandbox, with no writing probes";
    if (build === undefined) await confirmWrite(word, what);
    else await useStandingApproval(config, what, build, approval);
  } else {
    console.log(
      `\nDry run only. Deploying writes to the sandbox, so ask the user for approval, then rerun with --approved. The user types ${word} to approve it (${
        included
          ? "the highest level among the writing probes included"
          : "no writing probes are included"
      }).${standingHint(config, word)}`,
    );
  }
  return deploySteps(config, approved, build);
}

/**
 * One of the two SDF deploys behind `deploy`. Step 1 (`rolesOnly`) writes only
 * the runner's role and the current execution roles, active and without the
 * scratch permission, so the whole project's record type (step 2) finds every
 * role it names active. With `build` (a standing approval), refuses when the
 * probes are no longer the ones approved. Returns the SuiteCloud CLI's status.
 */
async function deployStep(
  config: Config,
  approved: boolean,
  {
    build,
    label,
    rolesOnly,
  }: { build: string | undefined; label: string; rolesOnly: boolean },
) {
  console.log(`
Deploy ${label}`);
  const { executionRoleIds } = buildRunner(config, true, rolesOnly);
  if (build !== undefined && buildFingerprint(config) !== build) {
    throw new UsageError(
      `A probe changed after the standing approval was checked, so ${rolesOnly ? "nothing was deployed" : "step 2 did not run (step 1, the roles, is applied)"}. Run deploy again.`,
    );
  }
  const status = await runSuitecloud(config, [
    "project:deploy",
    ...(approved ? [] : ["--dryrun"]),
  ]);
  // Only a real deploy that succeeded put the roles in the account: a later deploy may retire only those (#140).
  if (approved && status === 0) {
    recordAppliedRoles(config.sdfDir, executionRoleIds);
  }
  return status;
}

/** The two SDF deploys behind `deploy`; a failure in step 1 stops before step 2. */
async function deploySteps(config: Config, approved: boolean, build?: string) {
  const first = await deployStep(config, approved, {
    build,
    label: "step 1 of 2: the execution roles, active.",
    rolesOnly: true,
  });
  if (first !== 0) {
    console.error(
      `Deploy step 1 of 2 (the execution roles) failed, so step 2 (the whole project) did not run. Nothing is lost: run deploy ${approved ? "--approved " : ""}again to put it right.`,
    );
    return first;
  }
  const second = await deployStep(config, approved, {
    build,
    label: "step 2 of 2: the whole project.",
    rolesOnly: false,
  });
  if (second !== 0) {
    console.error(
      `Deploy step 2 of 2 (the whole project) failed. Step 1 is applied; run deploy ${approved ? "--approved " : ""}again to put it right.`,
    );
  }
  return second;
}

/**
 * The reserved emptying action: the runner has its scratch-only slot delete
 * every scratch record and file. Throws a UsageError when it cannot say it did
 * (`cleanup` warns and goes on to switch everything off).
 */
async function emptyScratch(config: Config) {
  const creds = requireSandbox(config);
  const failure = (why: string) =>
    new UsageError(
      `Could not empty the scratch area (${why}). The deployed runner may predate this cleanup or may already be off.`,
    );
  let text: string;
  try {
    text = await callRunner(creds, config.runnerId, { emptyScratch: true });
  } catch (error) {
    throw failure((error as Error).message.replace(/\s+/g, " ").trim());
  }
  const known = knownIds(creds);
  let answer: { emptyScratch?: unknown; error?: string };
  try {
    answer = JSON.parse(text);
  } catch {
    answer = {};
  }
  if (answer.error) throw failure(scrub(String(answer.error), known).text);
  const report = readReport(answer.emptyScratch);
  if (!report) throw failure("the runner has no emptying action");
  if (report.error) throw failure(scrub(report.error, known).text);
  console.log(
    `Emptied the scratch area: ${report.records ?? 0} record(s), ${report.files ?? 0} file(s) and ${report.folders ?? 0} folder(s) deleted.`,
  );
}

async function cleanup(args: string[]): Promise<number> {
  const config = configure(args, true);
  requireSandbox(config);
  const approved = args.includes("--approved");
  if (approved) {
    await confirmWrite(
      "CLEANUP",
      "This empties the scratch area, then turns the runner's, the Suitelet host's and the RESTlet host's deployments off and the execution roles inactive",
    );
  } else {
    console.log(
      "Dry run only. This empties the scratch area, then turns the runner's, the Suitelet host's and the RESTlet host's deployments off and the execution roles inactive in the sandbox, so ask the user for approval, then rerun with --approved.",
    );
  }
  const found = await readFootprint(config);
  console.log(
    found
      ? `\n${formatFootprint(config, found)}\n`
      : "\nCould not read the runner's footprint with object:list and file:list (check the SDF login with doctor).\n",
  );
  if (approved) {
    try {
      await emptyScratch(config);
    } catch (error) {
      if (!(error instanceof UsageError)) throw error;
      // A runner that cannot empty the area must still be switched off.
      console.log(
        `WARNING: ${error.message} Scratch items may remain (the inventory above lists what it could read); delete them yourself. Switching the deployments off anyway.\n`,
      );
    }
  }
  const { executionRoleIds } = buildRunner(config, false);
  const status = await runSuitecloud(config, [
    "project:deploy",
    ...(approved ? [] : ["--dryrun"]),
  ]);
  if (approved && status === 0) {
    recordAppliedRoles(config.sdfDir, executionRoleIds);
  }
  return status;
}

/** The auth id `setup-ci` registers the SDF login under. */
const AUTH_ID = "suitescript-verify";

/** What `account:setup:ci` says when it already holds an auth id by that name. */
const AUTH_ID_IN_USE = /authentication ID is already in use/i;

/** How a person runs a SuiteCloud CLI command against the machine's SDF login. */
const WITH_PASSKEY =
  "with SUITECLOUD_CI_PASSKEY set to this project's passkey (SUITESCRIPT_VERIFY_PASSKEY)";

/** How to replace the stored SDF login, and what that costs the other projects. */
const REPLACE_SDF_LOGIN = `Every project on this machine deploys with that login, so removing it affects them all: they deploy with whatever this project registers next. To replace it, run npx suitecloud account:manageauth --remove ${AUTH_ID} ${WITH_PASSKEY}, then run suitescript-verify setup-ci (or setup) again. ${guideSection("troubleshooting", `\`setup-ci\` fails with "This authentication ID is already in use"`)}`;

/** What the SuiteCloud CLI says when this project's passkey cannot decrypt the machine's SDF login. */
const CANNOT_DECRYPT = /passkey cannot decrypt the credentials file/i;

/** A fix to print when the SuiteCloud CLI's output shows a failure with a known cause. */
const SUITECLOUD_HINTS: [RegExp, string][] = [
  [
    CANNOT_DECRYPT,
    `The SuiteCloud CLI keeps this machine's SDF login in one file under one passkey (seen with setup-ci; for deploy this is unverified), and this project's passkey cannot decrypt it: it was most likely registered with another passkey, usually another project's on this machine, and every project here must use the same one. Copy SUITESCRIPT_VERIFY_PASSKEY from that project's .env.local into this project's .env.local (edit the file by hand: env set does not set the passkey), then run the command again. Do not delete the credentials file, as the CLI suggests: that removes the SDF login every other project on this machine deploys with. ${guideSection("troubleshooting", `\`setup-ci\` or \`deploy\` fails with "The current passkey cannot decrypt the credentials file"`)}`,
  ],
  [
    /'Bulk Manage Roles' permission/i,
    `The SDF login's role needs Bulk Manage Roles (or Administrator) to deploy the runner's role, and setup-ci must have registered that role: the deploy runs as the role of the SDF login setup-ci registered. ${guideSection("troubleshooting", `\`deploy\` fails with "You need the 'Bulk Manage Roles' permission"`)}`,
  ],
];

/** Says how to fix a SuiteCloud CLI failure whose output shows a known cause. */
function printHints(output: string) {
  for (const [cause, hint] of SUITECLOUD_HINTS) {
    if (cause.test(output))
      console.log(`
${hint}`);
  }
}

/** Runs the SuiteCloud CLI and, when it fails for a known cause, says how to fix it. */
async function runSuitecloud(config: Config, args: string[]) {
  const { output, status } = await suitecloud(process.cwd(), config, args);
  if (status !== 0) printHints(output);
  return status;
}

const CI_SETTINGS = [
  "ACCOUNT",
  "CLIENT_ID",
  "CERTIFICATE_ID",
  "PRIVATE_KEY_PATH",
  "SDF_CERTIFICATE_ID",
  "SDF_PRIVATE_KEY_PATH",
  "PASSKEY",
].map((name) => `  SUITESCRIPT_VERIFY_${name}`);

const CI_NOTES = [
  "To run probes from a pipeline, the pipeline supplies these settings as its own secrets and variables (names only; this command wrote none and holds no value):",
  ...CI_SETTINGS,
  "Accept Oracle's SuiteCloud license yourself in the pipeline; this package never does.",
].join("\n");

/** The SDF login the SuiteCloud CLI already holds under {@link AUTH_ID}, as `account:manageauth --info` shows it. */
interface SdfLogin {
  account: string;
  role: string;
}

/**
 * Terminal colour and style codes, which a CLI may wrap around its labels.
 * Built from the escape character's code, not a literal, because Biome's
 * noControlCharactersInRegex flags a literal one; the escape is the point here.
 */
const ANSI_CODES = new RegExp(
  String.raw`${String.fromCharCode(27)}\[[0-9;]*m`,
  "g",
);

/** Reads `account:manageauth --info`'s text; undefined unless it names both the account and the role. */
function parseSdfLogin(output: string): SdfLogin | undefined {
  const plain = output.replace(ANSI_CODES, "");
  const account = /^[ \t]*Account ID:[ \t]*(\S+)/m.exec(plain)?.[1];
  const role = /^[ \t]*Role:[ \t]*(.+?)\s*$/m.exec(plain)?.[1];
  return account && role ? { account, role } : undefined;
}

/** `sdf/project.json` as an object: empty when missing, undefined when it is not a JSON object (someone edited it). */
function readSdfProject(file: string): Record<string, unknown> | undefined {
  if (!existsSync(file)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** The SDF login the SuiteCloud CLI holds under an auth id, when it can be read, with the call's status and scrubbed output. */
async function storedSdfLogin(config: Config, authId: string) {
  // Its output names the account: keep it off the screen, but intact to compare.
  const { output, status, unscrubbed } = await suitecloud(
    process.cwd(),
    config,
    ["account:manageauth", "--info", authId],
    { keepUnscrubbed: true },
  );
  const login = status === 0 ? parseSdfLogin(unscrubbed ?? "") : undefined;
  return { login, output, status };
}

/** How each refusal names the login the SuiteCloud CLI already holds. */
const HOLDS_SDF_LOGIN = `The SuiteCloud CLI already holds an SDF login (auth id ${AUTH_ID})`;

/** How a person checks which account and role the stored SDF login is for. */
const CHECK_SDF_LOGIN = `Check with npx suitecloud account:manageauth --info ${AUTH_ID}, ${WITH_PASSKEY}.`;

/**
 * Points this project's SDF project at the stored SDF login, keeping the rest
 * of `project.json`. False, with the file left alone, when it is not a JSON object.
 */
function useStoredSdfLogin(file: string): boolean {
  const project = readSdfProject(file);
  if (!project) return false;
  writeFileSync(
    file,
    `${JSON.stringify({ ...project, defaultAuthId: AUTH_ID }, null, 2)}\n`,
  );
  return true;
}

/**
 * `account:setup:ci` refused {@link AUTH_ID} because it already holds an auth
 * id by that name. At NetSuite 2026.2 with SuiteCloud CLI 4.1.1 it refused on
 * the name alone, before logging in, for the same account, another role and
 * another account (the troubleshooting guide's section on "This authentication
 * ID is already in use").
 * Another project on this machine may have registered the SDF login: reuse it
 * when it is for this project's account, and otherwise refuse with what was found.
 */
async function reuseOrRefuseStoredSdfLogin(
  config: Config,
  account: string,
): Promise<number> {
  const info = await storedSdfLogin(config, AUTH_ID);
  const stored = info.login;
  if (stored && stored.account.toUpperCase() !== account.toUpperCase()) {
    // Never the other account's id: only that it differs.
    console.log(
      `\n${HOLDS_SDF_LOGIN} for a different account, role ${stored.role}. ${CHECK_SDF_LOGIN} ${REPLACE_SDF_LOGIN}`,
    );
    return 1;
  }
  const file = join(config.sdfDir, "project.json");
  const projectJsonPath = relative(process.cwd(), file) || file;
  if (!stored) {
    const cannotRead = `\n${HOLDS_SDF_LOGIN}, and setup-ci could not read which account and role it is for.`;
    if (info.status !== 0) {
      // Its output can name the account on any line, so none of it is printed: only a hint it matches.
      console.log(
        `\naccount:manageauth --info failed. setup-ci does not show its output, which can name the account; run the command below to see it.`,
      );
      printHints(info.output);
      if (CANNOT_DECRYPT.test(info.output)) {
        // A wrong passkey: replacing the login needs the right one anyway, and costs every other project.
        console.log(
          `${cannotRead} Leave the login in place: fix the passkey as above, then run setup-ci again.`,
        );
        return 1;
      }
    }
    console.log(
      `${cannotRead} ${CHECK_SDF_LOGIN} If it is for this project's account and the role this project's SDF certificate maps to, reuse it: write {"defaultAuthId": "${AUTH_ID}"} to ${projectJsonPath}. Otherwise: ${REPLACE_SDF_LOGIN}`,
    );
    return 1;
  }
  if (!useStoredSdfLogin(file)) {
    console.log(
      `\nThe SDF login under the auth id ${AUTH_ID} is for this account, but ${projectJsonPath} is not a JSON object, so setup-ci left it alone. Fix it, or delete it, then run setup-ci again.`,
    );
    return 1;
  }
  console.log(
    `\nReusing the SDF login (auth id ${AUTH_ID}) the SuiteCloud CLI already holds: same account, role ${stored.role}. If this project's SDF certificate maps to another role, replace the login. ${guideSection("troubleshooting", `\`setup-ci\` fails with "This authentication ID is already in use"`)}\n`,
  );
  console.log(CI_NOTES);
  return 0;
}

async function setupCi(args: string[]): Promise<number> {
  const config = configure(args, true);
  const creds = requireSandbox(config);
  const { output, status } = await suitecloud(process.cwd(), config, [
    "account:setup:ci",
    "--account",
    creds.account,
    "--authid",
    AUTH_ID,
    "--certificateid",
    creds.sdfCertificateId,
    "--privatekeypath",
    creds.sdfPrivateKeyPath,
    ...(config.values.SUITESCRIPT_VERIFY_DOMAIN
      ? ["--domain", config.values.SUITESCRIPT_VERIFY_DOMAIN]
      : []),
  ]);
  if (status === 0) {
    console.log(
      `\nRegistered the SDF login with the SuiteCloud CLI.\n${CI_NOTES}`,
    );
    return 0;
  }
  if (AUTH_ID_IN_USE.test(output)) {
    return reuseOrRefuseStoredSdfLogin(config, creds.account);
  }
  printHints(output);
  return status;
}

async function envCommand(args: string[]): Promise<number> {
  const config = configure(args, true);
  const [action, assignment] = positionals(args);
  const match = /^([A-Z0-9_]+)=([\s\S]*)$/.exec(assignment ?? "");
  if (action !== "set" || !match) {
    throw new UsageError(
      "Usage: suitescript-verify env set NAME=value [--overwrite | --keep]",
    );
  }
  const name = match[1] ?? "";
  if (name === names.passkey) {
    throw new UsageError(
      "Generate the passkey with `suitescript-verify passkey`.",
    );
  }
  if (!(envNames as readonly string[]).includes(name)) {
    throw new UsageError(
      `Unknown variable ${name}. Known: ${envNames.join(", ")}`,
    );
  }
  await saveEnv(config, args, { [name]: match[2] ?? "" });
  return 0;
}

export async function main(args: string[]): Promise<number> {
  const [command, ...rest] = args;
  try {
    if (command === undefined || command === "help" || command === "--help") {
      console.log(USAGE);
      return 0;
    }
    if (command === "version" || command === "--version") {
      console.log(packageVersion);
      return 0;
    }
    if (command === "guide") return guide(rest);
    if (command === "deploy") return await deploy(rest);
    if (command === "approve") return await approve(rest);
    if (command === "revoke") return revoke(rest);
    if (command === "cleanup") return await cleanup(rest);
    if (command === "run") {
      const config = configure(rest, true);
      return await runProbe(process.cwd(), config, rest);
    }
    if (command === "certificate") {
      await certificate(process.cwd(), configure(rest, true), rest);
      return 0;
    }
    if (command === "passkey") {
      await saveEnv(configure(rest, true), rest, {
        [names.passkey]: randomBytes(30).toString("hex"),
      });
      return 0;
    }
    if (command === "env") return await envCommand(rest);
    if (command === "setup-ci") return await setupCi(rest);
    if (command === "doctor") return await doctor(rest);
    if (command === "init") return await initCommand(rest);
    if (command === "setup") return await setupCommand(rest);
    throw new UsageError(`Unknown command "${command}".\n\n${USAGE}`);
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(error.message);
      return 1;
    }
    throw error;
  }
}
