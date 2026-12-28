import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { createInterface } from "node:readline/promises";
import { deployApproval } from "./approval.ts";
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
  type Check,
  formatChecks,
  inVerificationFolder,
  names,
  runChecks,
} from "./doctor.ts";
import { envNames } from "./envfile.ts";
import {
  footprintChecks,
  formatFootprint,
  isExecutionRoleId,
  readFootprint,
  scriptsToSwitchOff,
} from "./footprint.ts";
import { guide, guideSection, guideUsage } from "./guide.ts";
import { hostKeys, hosts } from "./hosts.ts";
import { init } from "./init.ts";
import { cutShown, scrub } from "./netsuite.ts";
import { eventHowTo, isHandRunEvent } from "./probes.ts";
import { cutEarly } from "./response.ts";
import { executionRoleNamePrefix } from "./roles.ts";
import { callRunner, knownIds, runProbe } from "./run.ts";
import { readReport } from "./scratch.ts";
import {
  buildSdfProject,
  type DeploySnapshot,
  readDeploySnapshot,
  recordAppliedRoles,
  recordSentScripts,
} from "./sdf.ts";
import { selfCheckStep } from "./selfcheck.ts";
import { setup } from "./setup.ts";
import {
  ask,
  confirmWrite,
  flagValue,
  phase,
  positionals,
  requireSandbox,
  saveEnv,
  suitecloud,
  UsageError,
} from "./shared.ts";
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
  deploy [--approved]                  Dry-run the runner deployment; --approved deploys, from your own terminal
  run <probe> [--param name=value ...] [--draft]              Run one RESTlet, Suitelet or User Event probe through the runner; --draft writes a results page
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
    const login = await sdfLoginStep(config);
    checks.push(login);
    const selfCheck = await phase("Asking the runner for its self-check", () =>
      selfCheckStep(config),
    );
    checks.push(selfCheck);
    checks.push(
      ...(await phase("Reading what is in the sandbox", () =>
        footprintChecks(config, login.ok),
      )),
    );
  }
  console.log(formatChecks(checks));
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
    approval: async (config) => {
      const snapshot = readSnapshot(config);
      await requireSdfLogin(config);
      return {
        ...deployApproval(snapshot.probes, config.runnerId),
        deploy: async () => {
          await prepareDeploy(config, snapshot);
          return deploySteps(config, snapshot);
        },
      };
    },
    configure: () => configure(args, true),
    doctor: () => doctor(args),
    setupCi: () => setupCi(args),
  });
}

/** Two or more items as text: `a`, `b` and `c`. */
const listed = (items: string[]) =>
  `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;

/** The generated SDF Objects folder, relative to where the CLI runs. */
const objectsDir = (config: Config) =>
  relative(process.cwd(), join(config.sdfDir, "src", "Objects")) || ".";

/**
 * Reads what a deploy or cleanup is generated from: call it once, before the
 * person is asked. A runner generated here under another id may still be
 * deployed (the SuiteCloud CLI cannot delete a script), so say how to turn it off.
 */
function readSnapshot(config: Config) {
  requireSandbox(config);
  const snapshot = readDeploySnapshot(config);
  for (const { id, legacy } of snapshot.replacedRunners) {
    console.warn(
      legacy
        ? `This folder held a suitescript-verify 1.x runner for the id "${id}" (customscript_${id}_runner), which may still be deployed in the sandbox. To turn it off, run cleanup --approved with suitescript-verify 1.x and ${runnerIdKey}=${id}, but first delete ${listed(["customrole_*.xml", ...hostKeys.map((key) => `customscript_*_${hosts[key].suffix}.xml`)])} from ${objectsDir(config)}, or 1.x cannot build the folder. ${guideSection("setup", `Upgrading from 1.x`)}`
        : `This folder held a runner for the id "${id}", which may still be deployed in the sandbox. To turn it off, run cleanup with ${runnerIdKey}=${id}, then switch back.`,
    );
  }
  return snapshot;
}

/** Generates the runner with its deployments on and says what a deploy uploads. Sends nothing. */
async function prepareDeploy(config: Config, snapshot: DeploySnapshot) {
  const { files, slugs } = await phase("Generating the SDF project", () =>
    buildSdfProject(config, snapshot, { deployed: true }),
  );
  for (const key of hostKeys) {
    console.log(
      `Probes in the ${hosts[key].name}: ${slugs[key].join(", ") || "(none)"}`,
    );
  }
  const byHand = snapshot.probes.filter(isHandRunEvent);
  if (byHand.length > 0) {
    console.log(
      `User Event probes left out, to run by hand: ${byHand.map(({ slug }) => slug).join(", ")}. To run one here, ${eventHowTo}, then deploy again.`,
    );
  }
  console.log(`Files to upload: ${files.join(", ")}`);
}

async function deploy(args: string[]): Promise<number> {
  const config = configure(args, true);
  const snapshot = readSnapshot(config);
  await prepareDeploy(config, snapshot);
  await requireSdfLogin(config);
  const approved = args.includes("--approved");
  const { included, table, word } = deployApproval(
    snapshot.probes,
    config.runnerId,
  );
  console.log(`\n${table}`);
  if (approved) {
    await confirmWrite(
      word,
      included
        ? "This deploys to the sandbox, including the writing probes above"
        : "This deploys to the sandbox, with no writing probes",
    );
  } else {
    console.log(
      `\nDry run only. Deploying writes to the sandbox, so ask the user for approval, then rerun with --approved. The user types ${word} to approve it (${
        included
          ? "the highest level among the writing probes included"
          : "no writing probes are included"
      }).`,
    );
    return deployDryRun(config, snapshot);
  }
  return deploySteps(config, snapshot);
}

/**
 * The dry run behind `deploy`: only the whole project, step 2 of an approved
 * deploy. It writes nothing, so it leaves out step 1, whose roles it holds too,
 * and the login checks after the first (ADR 0005).
 */
async function deployDryRun(config: Config, snapshot: DeploySnapshot) {
  console.log(`
This dry-runs the whole project in one SDF deploy. The approved deploy runs two SDF deploys behind the one typed word: step 1, the execution roles, active, then step 2, the whole project.`);
  buildSdfProject(config, snapshot, { deployed: true });
  const status = await upload(
    config,
    false,
    "SDF dry run of the whole project",
  );
  if (status !== 0) {
    console.error(
      "The dry run failed. Nothing was deployed: fix the cause, then run deploy again.",
    );
  }
  return status;
}

/**
 * One of the two SDF deploys behind `deploy --approved`. Step 1 (`rolesOnly`) writes only
 * the runner's role and the current execution roles, active and without the
 * scratch permission, so the whole project's record type (step 2) finds every
 * role it names active. Returns the SuiteCloud CLI's status.
 */
async function deployStep(
  config: Config,
  snapshot: DeploySnapshot,
  { label, rolesOnly }: { label: string; rolesOnly: boolean },
) {
  console.log(`
Deploy ${label}`);
  if (!(await sdfLoginPasses(config))) return 1;
  const { executionRoleIds, optionalScripts } = buildSdfProject(
    config,
    snapshot,
    { deployed: true, rolesOnly },
  );
  if (!rolesOnly) recordSentScripts(config.sdfDir, optionalScripts);
  const status = await upload(
    config,
    true,
    rolesOnly
      ? "SDF deploy of the execution roles"
      : "SDF deploy of the whole project",
  );
  // Only a real deploy that succeeded put the roles in the account: a later deploy may retire only those (#140).
  if (status === 0) {
    recordAppliedRoles(config.sdfDir, executionRoleIds);
  }
  return status;
}

/** The two SDF deploys behind `deploy --approved`; a failure in step 1 stops before step 2. */
async function deploySteps(config: Config, snapshot: DeploySnapshot) {
  const first = await deployStep(config, snapshot, {
    label: "step 1 of 2: the execution roles, active.",
    rolesOnly: true,
  });
  if (first !== 0) {
    console.error(
      `Deploy step 1 of 2 (the execution roles) failed, so step 2 (the whole project) did not run. Nothing is lost: run deploy --approved again to put it right.`,
    );
    return first;
  }
  const second = await deployStep(config, snapshot, {
    label: "step 2 of 2: the whole project.",
    rolesOnly: false,
  });
  if (second !== 0) {
    console.error(
      `Deploy step 2 of 2 (the whole project) failed. Step 1 is applied; run deploy --approved again to put it right.`,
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
    text = await phase("Emptying the scratch area", () =>
      callRunner(creds, config.runnerId, { emptyScratch: true }),
    );
  } catch (error) {
    throw failure((error as Error).message.replace(/\s+/g, " ").trim());
  }
  const cut = cutEarly(text);
  if (cut) throw failure(cut);
  const shown = (error: unknown) =>
    cutShown(scrub(String(error), knownIds(creds)).text);
  let answer: { emptyScratch?: unknown; error?: string };
  try {
    answer = JSON.parse(text);
  } catch {
    answer = {};
  }
  if (answer.error) throw failure(shown(answer.error));
  const report = readReport(answer.emptyScratch);
  if (!report) throw failure("the runner has no emptying action");
  if (report.error) throw failure(shown(report.error));
  console.log(
    `Emptied the scratch area: ${report.records ?? 0} record(s), ${report.files ?? 0} file(s) and ${report.folders ?? 0} folder(s) deleted.`,
  );
}

/** What an approved cleanup does, as its prompt and its dry run say it. */
const cleanupDoes = `empties the scratch area, then turns ${listed(hostKeys.map((key) => `the ${hosts[key].name}'s`))} deployments off and the execution roles inactive`;

/**
 * Warns of the execution roles that a cleanup did not write inactive, and what
 * to check in NetSuite: those the account lists beyond the `written` ones, or,
 * when it could not be listed (`listed` is undefined), any there may be.
 */
function warnRolesLeft(
  { runnerId }: Config,
  approved: boolean,
  listed: string[] | undefined,
  written: Set<string>,
  unsure: string[],
) {
  const left = listed?.filter((id) => !written.has(id));
  if (left?.length === 0) return;
  const which = left
    ? `cleanup does not know what ${left.join(", ")} ${left.length === 1 ? "holds" : "hold"}, so it ${approved ? "did" : "would"} not switch ${left.length === 1 ? "that role" : "those roles"} off, and ${left.length === 1 ? "it" : "each"} may still be active.`
    : "the execution roles in the sandbox could not be listed, so one that cleanup does not know of may still be active.";
  const from = left
    ? ` ${left.length === 1 ? "It" : "Each"} can be from a probe that was changed or deleted${runnerId.length < 20 ? "" : ", or from another runner id that starts with the same 20 characters"}.`
    : "";
  const probes =
    unsure.length > 0
      ? ` Probes whose roles it cannot be sure of: ${unsure.join(", ")}.`
      : "";
  // A role's name holds the first 22 characters of a runner id, which can be 24 long.
  const named = runnerId.slice(0, 22);
  const same =
    runnerId.length < 22
      ? ""
      : " The name cannot tell this runner from another runner id with the same 22 characters: if the sandbox has one, leave the role alone unless you know whose it is.";
  console.error(
    `WARNING: ${which}${from}${probes} In NetSuite, open Setup > Users/Roles > Manage Roles, and look for ${left ? (left.length === 1 ? "it" : "each of them") : "any that is still active"}. Tick Inactive only on a role named "${executionRoleNamePrefix}<8 characters> ${named}", and leave any other role alone.${same}`,
  );
}

async function cleanup(args: string[]): Promise<number> {
  const config = configure(args, true);
  const snapshot = readSnapshot(config);
  await requireSdfLogin(config);
  const approved = args.includes("--approved");
  if (approved) {
    await confirmWrite("CLEANUP", `This ${cleanupDoes}`);
    // The prompt may have waited: check again before the runner empties anything.
    await requireSdfLogin(config);
  } else {
    console.log(
      `Dry run only. This ${cleanupDoes} in the sandbox, so ask the user for approval, then rerun with --approved.`,
    );
  }
  const { footprint: found, ids } = await phase(
    "Listing what is in the sandbox",
    () => readFootprint(config),
  );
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
  // A dry run writes nothing: its first check is enough.
  if (approved && !(await sdfLoginPasses(config))) {
    console.error(
      "The deployments are still on: once this is fixed, run cleanup --approved again.",
    );
    return 1;
  }
  const { off, unknown } = scriptsToSwitchOff(config, snapshot, ids);
  const listed =
    ids && [...ids].filter((id) => isExecutionRoleId(config, id)).sort();
  const { executionRoleIds, optionalScripts, unsure } = buildSdfProject(
    config,
    snapshot,
    {
      deployed: false,
      inAccount: listed && new Set(listed),
      off,
    },
  );
  if (approved) recordSentScripts(config.sdfDir, optionalScripts);
  const status = await upload(
    config,
    approved,
    approved ? "SDF deploy switching everything off" : "SDF dry run",
  );
  if (approved && status === 0) {
    recordAppliedRoles(config.sdfDir, executionRoleIds);
  }
  warnRolesLeft(
    config,
    approved,
    listed,
    new Set([...executionRoleIds, ...snapshot.appliedRoles.keys()]),
    unsure,
  );
  if (unknown.length === 0) return status;
  console.error(
    `WARNING: ${unknown.join(" and ")} may still be on: object:list failed, so cleanup cannot tell whether another checkout deployed it, and ${approved ? "did not switch it off" : "an approved cleanup would not switch it off"}. Check the SDF login with doctor, then run cleanup again.`,
  );
  return approved ? status || 1 : status;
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

/**
 * The SDF login check before each approved SDF deploy: a prompt or an earlier step may
 * have taken a while. False, with the reason printed, so the caller can say
 * what is already applied. Call it before the build, since it takes seconds: a
 * file added to the generated folder meanwhile would be uploaded.
 */
async function sdfLoginPasses(config: Config): Promise<boolean> {
  try {
    await requireSdfLogin(config);
    return true;
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    console.error(error.message);
    return false;
  }
}

/**
 * One SDF deploy (or its dry run) of the generated project: call it right after
 * the build. When the SuiteCloud CLI fails for a known cause, says how to fix it.
 */
async function upload(config: Config, approved: boolean, name: string) {
  const { output, status } = await phase(name, () =>
    suitecloud(process.cwd(), config, [
      "project:deploy",
      ...(approved ? [] : ["--dryrun"]),
    ]),
  );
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

/** An SDF login the SuiteCloud CLI holds, as `account:manageauth --info` shows it. */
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

/** Reads the SDF login stored under `authId`: `stored` is undefined when it cannot be read. Print none of `info`, which names the account. */
async function readStoredSdfLogin(config: Config, authId: string) {
  // Its output names the account: keep it off the screen, but intact to compare.
  const info = await suitecloud(
    process.cwd(),
    config,
    ["account:manageauth", "--info", authId],
    { keepUnscrubbed: true },
  );
  const stored =
    info.status === 0 ? parseSdfLogin(info.unscrubbed ?? "") : undefined;
  return { info, stored };
}

const sameAccount = (a: string, b: string) =>
  a.toUpperCase() === b.toUpperCase();

const projectJsonFile = (config: Config) => join(config.sdfDir, "project.json");

/** `project.json`'s path as messages show it. */
const shownProjectJson = (config: Config) =>
  relative(process.cwd(), projectJsonFile(config));

/** The refusal to deploy with the SDF login `project.json` names. */
const stopped = (why: string) =>
  new UsageError(
    `Stopped: ${why} ${guideSection("troubleshooting", `\`deploy\` or \`cleanup\` stops on the SDF login`)}`,
  );

/**
 * The auth id the SuiteCloud CLI would deploy with, which it reads from
 * `project.json` itself: it takes none as an argument to `project:deploy`.
 * Only the characters the CLI lets a person type in one, and the dot that
 * `account:manageauth --rename` also takes: the CLI splits the value on spaces
 * into arguments of its own, a leading `-` reads as an option, and Java on
 * Windows expands `*` and `?` into file names, one argument each.
 */
function requireDefaultAuthId(config: Config): string {
  const project = readSdfProject(projectJsonFile(config));
  if (!project) {
    throw stopped(
      `${shownProjectJson(config)}, which names the SDF login to deploy with, is not a JSON object. Fix it, or delete it, then run suitescript-verify setup-ci.`,
    );
  }
  const authId = project.defaultAuthId;
  if (typeof authId !== "string" || !/^\w[\w.-]*$/.test(authId)) {
    throw stopped(
      `${shownProjectJson(config)} names no SDF login to deploy with (the file or its defaultAuthId is missing, or that id holds more than letters, digits, _, - and dots). Run suitescript-verify setup-ci, which writes it.`,
    );
  }
  return authId;
}

/**
 * Refuses unless the SDF login `project.json` names, which is the one the
 * SuiteCloud CLI uploads with, is for the configured sandbox account. Never
 * prints the login's account, nor its auth id, which a person may have named
 * after a company.
 */
async function requireSdfLogin(config: Config) {
  const { account } = requireSandbox(config);
  const authId = requireDefaultAuthId(config);
  const { info, stored } = await phase("Checking the SDF login", () =>
    readStoredSdfLogin(config, authId),
  );
  const login = `the SDF login that defaultAuthId in ${shownProjectJson(config)} names`;
  const check = `To see which account it is for, the user runs npx suitecloud account:manageauth --info <defaultAuthId> in their own terminal, ${WITH_PASSKEY}.`;
  if (!stored) {
    if (info.status !== 0) printHints(info.output);
    throw stopped(
      `could not read which account ${login} is for. The SuiteCloud CLI's answer is not shown, since it can name the account. ${check} If the CLI does not hold that login, run suitescript-verify setup-ci.`,
    );
  }
  if (!sameAccount(stored.account, account)) {
    throw stopped(
      `${login} is not for the account in ${names.account}. ${check} If the setting is right, run suitescript-verify setup-ci to use a login for it; setup-ci says what to do when the login it finds is the one for the other account.`,
    );
  }
  // The lookup takes seconds: the SuiteCloud CLI reads the file again when it deploys.
  if (requireDefaultAuthId(config) !== authId) {
    throw stopped(
      `${login} changed while it was checked. Run the command again.`,
    );
  }
}

/** `doctor`'s step for the SDF login's account. */
async function sdfLoginStep(config: Config): Promise<Check> {
  const name = "The SDF login is for the configured sandbox account";
  const fail = (next: string): Check => ({
    name,
    next,
    ok: false,
    owner: "maintainer",
  });
  try {
    requireSandbox(config);
  } catch {
    return fail("Fix the steps above first: this needs the account.");
  }
  try {
    await requireSdfLogin(config);
    return { name, ok: true };
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    return fail(error.message);
  }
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
  const { info, stored } = await readStoredSdfLogin(config, AUTH_ID);
  if (stored && !sameAccount(stored.account, account)) {
    // Never the other account's id: only that it differs.
    console.log(
      `\n${HOLDS_SDF_LOGIN} for a different account, role ${stored.role}. ${CHECK_SDF_LOGIN} ${REPLACE_SDF_LOGIN}`,
    );
    return 1;
  }
  const file = projectJsonFile(config);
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
