import { randomBytes } from "node:crypto";
import { join, relative } from "node:path";
import { createInterface } from "node:readline/promises";
import { deployApproval } from "./approval.ts";
import { certificate } from "./certificate.ts";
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
import { init } from "./init.ts";
import { scrub } from "./netsuite.ts";
import { callRunner, knownIds, runProbe } from "./run.ts";
import { readReport } from "./scratch.ts";
import { buildSdfProject } from "./sdf.ts";
import { selfCheckStep } from "./selfcheck.ts";
import { setup } from "./setup.ts";
import {
  ask,
  confirmWrite,
  flagValue,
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
  setup-ci                             Register the SDF credentials (account:setup:ci)
  deploy [--approved]                  Dry-run the runner deployment; --approved deploys, from your own terminal
  run <probe> [--param name=value ...] [--draft]              Run one RESTlet or Suitelet probe through the runner; --draft writes a results page
  cleanup [--approved]                 List what the runner id left in the sandbox; --approved empties the scratch area, switches the deployments off and the execution roles inactive (dry run without it)
  version, --version                   Print the package version
  help                                 Show this help

Every command takes --dir <path> to move the verification folder (default verification).

Probes run in a NetSuite sandbox only. The package never accepts Oracle's SuiteCloud license:
install @oracle/suitecloud-cli in your project and accept the license yourself.`;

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
        ? `This folder held a suitescript-verify 1.x runner for the id "${id}" (customscript_${id}_runner), which may still be deployed in the sandbox. To turn it off, run cleanup --approved with suitescript-verify 1.x and ${runnerIdKey}=${id}, but first delete customrole_*.xml, customscript_*_rl.xml, customscript_*_sl.xml and customscript_*_rh.xml from ${objectsDir(config)}, or 1.x cannot build the folder. See the README's "Upgrading from 1.x".`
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

async function deploy(args: string[]): Promise<number> {
  const config = configure(args, true);
  prepareDeploy(config);
  const approved = args.includes("--approved");
  const { included, table, word } = deployApproval(
    config.probesDir,
    config.extraTags,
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
  }
  return deploySteps(config, approved);
}

/**
 * Step 1 of a deploy: only the runner's role and the current execution roles,
 * active and without the scratch permission, so the whole project's record
 * type finds every role it names active. Returns the SuiteCloud CLI's status.
 */
async function deployRolesStep(config: Config, approved: boolean) {
  console.log("\nDeploy step 1 of 2: the execution roles, active.");
  buildRunner(config, true, true);
  return runSuitecloud(config, [
    "project:deploy",
    ...(approved ? [] : ["--dryrun"]),
  ]);
}

/** Step 2 of a deploy: the whole project. */
async function deployProjectStep(config: Config, approved: boolean) {
  console.log("\nDeploy step 2 of 2: the whole project.");
  buildRunner(config, true);
  return runSuitecloud(config, [
    "project:deploy",
    ...(approved ? [] : ["--dryrun"]),
  ]);
}

/** The two SDF deploys behind `deploy`; a failure in step 1 stops before step 2. */
async function deploySteps(config: Config, approved: boolean) {
  const first = await deployRolesStep(config, approved);
  if (first !== 0) {
    console.error(
      `Deploy step 1 of 2 (the execution roles) failed, so step 2 (the whole project) did not run. Nothing is lost: run deploy ${approved ? "--approved " : ""}again to put it right.`,
    );
    return first;
  }
  const second = await deployProjectStep(config, approved);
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
  buildRunner(config, false);
  return runSuitecloud(config, [
    "project:deploy",
    ...(approved ? [] : ["--dryrun"]),
  ]);
}

/** The auth id `setup-ci` registers the SDF login under. */
const AUTH_ID = "suitescript-verify";

/** A fix to print when the SuiteCloud CLI's output shows a failure with a known cause. */
const SUITECLOUD_HINTS: [RegExp, string][] = [
  [
    /authentication ID is already in use/i,
    `The SuiteCloud CLI already holds the auth id ${AUTH_ID}, registered for another role (or account). Remove it yourself: run npx suitecloud account:manageauth --remove ${AUTH_ID} with SUITECLOUD_CI_PASSKEY set to this project's passkey (SUITESCRIPT_VERIFY_PASSKEY), then run suitescript-verify setup-ci (or setup) again. See "Troubleshooting" in the README.`,
  ],
  [
    /'Bulk Manage Roles' permission/i,
    "The SDF login's role needs Bulk Manage Roles (or Administrator) to deploy the runner's role, and setup-ci must have registered that role: the deploy runs as the role behind the auth id setup-ci saved. See \"Troubleshooting\" in the README.",
  ],
];

/** Runs the SuiteCloud CLI and, when it fails for a known cause, says how to fix it. */
async function runSuitecloud(config: Config, args: string[]) {
  const { output, status } = await suitecloud(process.cwd(), config, args);
  if (status !== 0) {
    for (const [cause, hint] of SUITECLOUD_HINTS) {
      if (cause.test(output))
        console.log(`
${hint}`);
    }
  }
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
  "",
  "Registered the SDF credentials with the SuiteCloud CLI. To run probes from a pipeline, the pipeline supplies these settings as its own secrets and variables (names only; this command wrote none and holds no value):",
  ...CI_SETTINGS,
  "Accept Oracle's SuiteCloud license yourself in the pipeline; this package never does.",
].join("\n");

async function setupCi(args: string[]): Promise<number> {
  const config = configure(args, true);
  const creds = requireSandbox(config);
  const status = await runSuitecloud(config, [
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
  if (status === 0) console.log(CI_NOTES);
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
    if (command === "setup-ci") return setupCi(rest);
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
