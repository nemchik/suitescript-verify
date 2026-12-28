import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after } from "node:test";
import { pathToFileURL } from "node:url";
import { runBin } from "./bin.ts";
import { scratchFolder } from "./fake-account.ts";
import {
  type Account,
  accountId,
  type Hop,
  readAccount,
  readHops,
  writeAccount,
} from "./sandbox.ts";
import { installSuitecloud } from "./suitecloud.ts";
import { fakeTerminal } from "./terminal.ts";

/**
 * A temporary project in front of the fake sandbox: the built CLI runs in it as
 * a person runs it, its SuiteCloud CLI deploys to the sandbox, and its calls to
 * NetSuite reach the scripts that deploy put there.
 */
const fixture = (name: string) =>
  pathToFileURL(join(import.meta.dirname, name)).href;

const temps: string[] = [];
after(() => {
  for (const dir of temps) rmSync(dir, { force: true, recursive: true });
});

/** A new temporary folder, removed when the test file ends. */
export const tempFolder = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "suitescript-verify-"));
  temps.push(dir);
  return dir;
};

/** The account and client id every project is configured for; neither is a real one. */
export const account = accountId;
export const clientId = "client-id-value";

const privateKey = generateKeyPairSync("ec", {
  namedCurve: "prime256v1",
}).privateKey.export({ format: "pem", type: "pkcs8" });

/** A typed answer, for what no deployed script gives (a refused login, an older version, a malformed answer) or how the CLI alone handles one. */
export interface Answer {
  body: unknown;
  /** How long the fake takes to answer, in milliseconds. */
  delayMs?: number;
  /** Sends the runner's answer to a probe as it is typed, without the probe hash a deployed runner adds. */
  exact?: true;
  status: number;
}

export interface Project {
  /** The sandbox's state now. */
  account: () => Account;
  /** Changes the sandbox by hand, as an administrator would. */
  change: (edit: (account: Account) => void) => void;
  dir: string;
  env: Record<string, string>;
  /** Every call the deployed scripts got, from the CLI or from each other, in the order they answered. */
  hops: () => Hop[];
  requests: () => { body: string; url: string }[];
  /** The names of what is in the scratch area, in order: its marker file, and anything that is not a deployed file. */
  scratch: () => string[];
  /** Types the token endpoint's, the runner's and SuiteQL's answers from now on. One left out comes from the sandbox. */
  script: (
    token?: Answer,
    restlet?: Answer,
    suiteql?: { answer: Answer; contains: string }[],
  ) => void;
}

/** The request for a probe, or the runner's answer to it, without its hash, which deployed-copy.test.ts checks; fails when there is none. */
export const withoutHash = <T extends object>(whole: T): T => {
  const { probeHash, ...answer } = whole as T & { probeHash?: unknown };
  assert.match(String(probeHash), /^[0-9a-f]{12}$/);
  return answer as T;
};

/** Writes a file, making its folders. */
export const write = (dir: string, file: string, text: string) => {
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), text);
};

/** A probe's source: its tags (a list, or lines as they are written), then the modules it takes (by the last part of their name) and its `run`. */
export const probeSource = (
  tags: string | string[],
  run = "return { ok: true };",
  modules: string[] = [],
) => {
  const lines =
    typeof tags === "string" ? tags : tags.map((tag) => ` * ${tag}`).join("\n");
  const names = modules.map((name) => name.split("/").at(-1));
  return `/**\n * A probe.\n *\n * @NApiVersion 2.1\n${lines}\n */\ndefine(${JSON.stringify(modules)}, (${names.join(", ")}) => ({ run(params, context) { ${run} } }));\n`;
};

const linesOf = (file: string) =>
  existsSync(file)
    ? readFileSync(file, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
    : [];

export function project(): Project {
  const dir = tempFolder();
  installSuitecloud(
    dir,
    `const { dir, fake } = require("./fake.json");
import(fake).then(({ suitecloud }) => suitecloud(dir));`,
    account,
  );
  // Beside the script, so that no path is written into code.
  write(
    dir,
    "node_modules/@oracle/suitecloud-cli/src/fake.json",
    JSON.stringify({ dir, fake: fixture("fake-suitecloud.ts") }),
  );
  const keyPath = join(dir, "runner-private.pem");
  writeFileSync(keyPath, privateKey);
  const scriptFile = join(dir, "fake-netsuite.json");
  const logFile = join(dir, "requests.log");
  for (const sub of [
    "verification/sdf",
    "verification/probes",
    "docs/verification/results",
  ]) {
    mkdirSync(join(dir, sub), { recursive: true });
  }
  return {
    account: () => readAccount(dir),
    change: (edit) => {
      const state = readAccount(dir);
      edit(state);
      writeAccount(dir, state);
    },
    dir,
    env: {
      FAKE_NETSUITE_LOG: logFile,
      FAKE_NETSUITE_SCRIPT: scriptFile,
      FAKE_SANDBOX: dir,
      NODE_OPTIONS: `--import=${fixture("fake-netsuite.mjs")}`,
      SUITESCRIPT_VERIFY_ACCOUNT: account,
      SUITESCRIPT_VERIFY_CERTIFICATE_ID: "cert-runner-id",
      SUITESCRIPT_VERIFY_CLIENT_ID: clientId,
      SUITESCRIPT_VERIFY_PRIVATE_KEY_PATH: keyPath,
      SUITESCRIPT_VERIFY_RESULTS_DIR: "docs/verification/results",
      SUITESCRIPT_VERIFY_SDF_CERTIFICATE_ID: "cert-sdf-id",
      SUITESCRIPT_VERIFY_SDF_PRIVATE_KEY_PATH: join(dir, "sdf-private.pem"),
    },
    hops: () => readHops(dir),
    requests: () => linesOf(logFile),
    scratch: () =>
      readAccount(dir)
        .items.filter(
          ({ folder, text }) => text === undefined || folder === scratchFolder,
        )
        .map(({ name }) => name)
        .sort(),
    script: (token, restlet, suiteql) =>
      writeFileSync(scriptFile, JSON.stringify({ restlet, suiteql, token })),
  };
}

/** Runs the built CLI in the project, with no setting inherited from the machine. */
export function cli(
  p: Project,
  args: string[],
  env: Record<string, string> = {},
  cwd: string = p.dir,
  timeout?: number,
) {
  const base: NodeJS.ProcessEnv = { ...process.env };
  delete base.SUITECLOUD_CLI_ACCEPT_LICENSE;
  for (const name of Object.keys(base)) {
    if (name.startsWith("SUITESCRIPT_VERIFY_")) delete base[name];
  }
  const result = runBin(args, {
    cwd,
    env: { ...base, ...p.env, ...env },
    timeout,
  });
  return {
    all: `${result.stdout}${result.stderr}`,
    status: result.status,
    stderr: result.stderr,
    stdout: result.stdout,
  };
}

/** Runs `deploy --approved` or `cleanup --approved` as a person does, typing `word` at the prompt. */
export const approved = (
  p: Project,
  command: "cleanup" | "deploy",
  word: string,
  env: Record<string, string> = {},
) =>
  cli(p, [command, "--approved"], { ...fakeTerminal([word], p.env), ...env });

/** What the fake SuiteCloud CLI was asked to do, and the generated files it saw. */
export interface SuitecloudCall {
  args: string[];
  files: string[];
  license: string | null;
  objectFiles: string[];
  objects: string[];
  /** How many calls to NetSuite came before this one. */
  requestsBefore: number;
  restletHost: string[];
  runner: string[];
  scratch: string[];
  suitelet: string[];
}

/** Every call the fake SuiteCloud CLI got but the read-only listings, in order. */
export const allCalls = (p: Project): SuitecloudCall[] =>
  linesOf(join(p.dir, "calls.log"));

/** The last of them. `calls.json` is missing until there is one. */
export const calls = (p: Project): SuitecloudCall =>
  JSON.parse(readFileSync(join(p.dir, "calls.json"), "utf8"));
