import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { certificate } from "./certificate.ts";
import type { Config } from "./config.ts";
import {
  type Check,
  type CheckId,
  formatChecks,
  isSandboxAccount,
  names,
  runChecks,
} from "./doctor.ts";
import { guideCommand } from "./guide.ts";
import { selfCheckStep } from "./selfcheck.ts";
import {
  ask,
  askHidden,
  flagValue,
  phase,
  saveEnv,
  UsageError,
} from "./shared.ts";

/** What `setup` composes from the other commands, which live in the CLI. */
export interface SetupCommands {
  /** Loads the configuration again, refusing on a problem: each step can change it. */
  configure(): Config;
  /** Refuses unless the SDF login is for the configured account, then gives the writing-probe table to show, the word the person types to approve the deploy (the highest level among the writing probes, `VIEW` when none writes) and the real deploy of exactly that, for once they have. */
  approval(config: Config): Promise<{
    deploy(): Promise<number>;
    included: boolean;
    table: string;
    word: string;
  }>;
  setupCi(): Promise<number>;
  doctor(): Promise<number>;
}

/** The steps in order, each a key and its title. */
const steps = [
  ["tools", "SuiteCloud CLI and Java"],
  ["certificates", "Certificate pairs"],
  ["checklist", "Sandbox checklist"],
  ["ids", "Account, client id and certificate ids"],
  ["passkey", "Passkey"],
  ["login", "Register the SDF login (setup-ci)"],
  ["deploy", "First deploy"],
  ["doctor", "doctor"],
] as const;
type Step = (typeof steps)[number][0];

const heading = (step: Step) => {
  const index = steps.findIndex(([key]) => key === step);
  return `\nStep ${index + 1} of ${steps.length}: ${steps[index]?.[1]}`;
};
const skipped = (step: Step) =>
  console.log(`${heading(step)}: already passes, skipped.`);

const closed = () =>
  new UsageError(
    "The terminal closed, so setup stopped. Run suitescript-verify setup again to pick up where you stopped.",
  );

/** The public certificate beside a private key `certificate` generated. */
const publicCertificate = (privateKey: string | undefined) =>
  privateKey && /-private\.pem$/.test(privateKey)
    ? privateKey.replace(/-private\.pem$/, "-public.pem")
    : `the public certificate made with ${privateKey ?? "its private key"}`;

function checklist(config: Config): string {
  const v = config.values;
  return [
    "In the sandbox, in one visit (Setup > Integration):",
    "  1. Create an integration record. Check Token-based Authentication and TBA: issuetoken Endpoint (both were checked in a working setup; whether the second is needed is not settled), the Client Credentials (Machine To Machine) Grant, and the RESTlets and REST Web Services scopes. Copy its client id now; it is shown only once, at creation, and setup asks for it later.",
    `  2. Create the runner's role with its name, its id and only the permission Log in using OAuth 2.0 Access Tokens (Full): name "ssv runner role ${config.runnerId}", id ${config.roleId}; type ${config.roleId.slice("customrole".length)} in the ID field (NetSuite adds customrole). Then assign it to yourself on your employee record (Access > Roles). A role without the permission is not in the mapping's role list; the first deploy takes the role over and writes the rest.`,
    "  3. Map the certificates (Manage Authentication > OAuth 2.0 Client Credentials (M2M) Setup), each to that integration record:",
    `     runner certificate ${publicCertificate(v[names.privateKeyPath])} -> the role ${config.roleId}`,
    `     SDF certificate ${publicCertificate(v[names.sdfPrivateKeyPath])} -> a role that can deploy (Administrator in a sandbox), never the runner's role`,
    "     Keep each mapping's certificate id for the next step.",
    `  4. Once, log in to the sandbox in a browser through the SuiteCloud CLI: with SUITECLOUD_CI_PASSKEY unset, run npx suitecloud account:setup from ${config.sdfDir} and choose a role. This installs Oracle's SuiteCloud Development Integration in the account.`,
  ].join("\n");
}

/**
 * Asks for each value without echoing it. An existing value is kept when the
 * person just presses Enter, except a certificate id whose pair is `renewed`:
 * a new pair needs a new mapping, so the saved id is wrong. Returns only the
 * values the person typed.
 */
async function promptIds(
  config: Config,
  renewed: string[],
): Promise<Record<string, string>> {
  const typed: Record<string, string> = {};
  for (const [name, label] of [
    [names.account, "Sandbox account id (digits_SBn)"],
    [names.clientId, "Integration record client id"],
    [names.certificateId, "Runner certificate id"],
    [names.sdfCertificateId, "SDF certificate id"],
  ] as const) {
    const fresh = renewed.includes(name);
    const existing = fresh ? "" : (config.values[name] ?? "");
    for (;;) {
      const answer = await askHidden(
        existing
          ? `${label} (${name} is set; press Enter to keep it, or type a new value, hidden): `
          : fresh
            ? `${label} (${name}, new pair: the id of its new mapping, hidden): `
            : `${label} (${name}, hidden): `,
      );
      if (answer === null) throw closed();
      const value = answer.trim();
      if (value === "" && existing) {
        console.log(`Kept the existing ${name}.`);
        break;
      }
      if (value === "") {
        console.log(`${name} is needed.`);
        continue;
      }
      if (name === names.account && !isSandboxAccount(value)) {
        console.log(
          "That is not a sandbox account id (digits_SBn). Verification runs in a sandbox only.",
        );
        continue;
      }
      typed[name] = value;
      break;
    }
  }
  return typed;
}

/**
 * Walks a person at a terminal through the whole setup in order. Each step
 * `doctor` already passes is skipped, so a rerun resumes. Installing the CLI
 * and accepting Oracle's license stay the person's: a failing CLI or Java
 * check stops setup with the fix. No prompted value is printed; values are
 * written to `.env.local` only.
 */
export async function setup(
  project: string,
  args: string[],
  commands: SetupCommands,
): Promise<number> {
  if (!process.stdin.isTTY) {
    throw new UsageError(
      "setup needs the user at a terminal: it asks for credentials and a typed confirmation. Ask the user to run suitescript-verify setup in their own terminal.",
    );
  }
  let config = commands.configure();
  if (
    config.resultsDir === undefined ||
    ![config.probesDir, config.resultsDir, config.sdfDir].every(existsSync)
  ) {
    throw new UsageError(
      "Run suitescript-verify init first: setup needs the folders it creates.",
    );
  }
  const checks = () => runChecks(project, config);
  /** Whether every check with each id is present and passes. */
  const passes = (list: Check[], ...ids: CheckId[]) =>
    ids.every((id) => {
      const matching = list.filter((c) => c.id === id);
      return matching.length > 0 && matching.every((c) => c.ok);
    });

  // 1. The CLI and Java are the person's to install; stop with the fix.
  const tools = checks().filter((c) => c.id === "cli" || c.id === "java");
  if (tools.every((c) => c.ok)) skipped("tools");
  else {
    console.log(`${heading("tools")}:`);
    console.log(formatChecks(tools.filter((c) => !c.ok)));
    console.log(
      "Fix these yourself, then run suitescript-verify setup again. This package never installs the CLI or accepts Oracle's license.",
    );
    return 1;
  }

  // 2. Certificate pairs, only the missing ones. A pair generated now needs
  // a new mapping, so its certificate id is asked for again below.
  const keys = checks();
  const runnerOk = passes(keys, "runner-key");
  const sdfOk = passes(keys, "sdf-key");
  const renewed: string[] = [];
  if (runnerOk && sdfOk) skipped("certificates");
  else {
    console.log(`${heading("certificates")}:`);
    const keysDir = flagValue(args, "--keys-dir");
    const generated = await certificate(project, config, [
      ...(runnerOk ? ["--only", "sdf"] : sdfOk ? ["--only", "runner"] : []),
      ...(keysDir === undefined ? [] : ["--keys-dir", keysDir]),
    ]);
    if (generated.includes("runner")) renewed.push(names.certificateId);
    if (generated.includes("sdf")) renewed.push(names.sdfCertificateId);
    config = commands.configure();
  }

  // 3. The one sandbox trip, also when new pairs need new mappings.
  if (renewed.length === 0 && passes(checks(), "ids", "sandbox", "login")) {
    skipped("checklist");
  } else {
    console.log(`${heading("checklist")}:`);
    console.log(checklist(config));
    if (
      (await ask("\nPress Enter when the sandbox steps are done. ")) === null
    ) {
      throw closed();
    }
  }

  // 4. The values from the sandbox, never echoed.
  if (renewed.length === 0 && passes(checks(), "ids", "sandbox")) {
    skipped("ids");
  } else {
    console.log(`${heading("ids")}:`);
    const typed = await promptIds(config, renewed);
    if (Object.keys(typed).length > 0) {
      await saveEnv(config, ["--overwrite"], typed);
    }
    config = commands.configure();
  }

  // 5. The passkey.
  if (passes(checks(), "passkey")) skipped("passkey");
  else {
    console.log(`${heading("passkey")}:`);
    await saveEnv(config, [], {
      [names.passkey]: randomBytes(30).toString("hex"),
    });
    config = commands.configure();
  }

  // 6. Register the SDF login.
  if (passes(checks(), "files", "login")) skipped("login");
  else {
    console.log(`${heading("login")}:`);
    const status = await commands.setupCi();
    if (status !== 0) {
      console.log(
        `\nsetup-ci failed; run ${guideCommand("troubleshooting")}, then run suitescript-verify setup again.`,
      );
      return status;
    }
  }

  // 7. The first deploy is the person's, behind the typed level word.
  const deployed = await phase("Asking the runner for its self-check", () =>
    selfCheckStep(config),
  );
  if (deployed.ok) skipped("deploy");
  else {
    console.log(`${heading("deploy")}:`);
    const { deploy, included, table, word } = await commands.approval(config);
    if (included) console.log(`\n${table}`);
    const answer = await ask(
      `\nThis deploys to the sandbox and takes over the runner's role${included ? ", including the writing probes above" : ""}. Type ${word} to deploy now, or press Enter to skip: `,
    );
    if (answer === null) throw closed();
    if (answer.trim() === word) {
      const status = await deploy();
      if (status !== 0) {
        console.log(
          "\nThe deploy failed; fix it, then run suitescript-verify setup again.",
        );
        return status;
      }
    } else {
      console.log(
        "Skipped the deploy. Deploy later with suitescript-verify deploy --approved from your own terminal.",
      );
    }
  }

  // 8. doctor, with the self-check.
  console.log(`${heading("doctor")}:`);
  return commands.doctor();
}
