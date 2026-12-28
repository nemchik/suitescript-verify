import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { installCliSteps } from "./cli-install.ts";
import { type Config, resultsDirGuidance, resultsDirKey } from "./config.ts";
import { isSandboxAccount, names } from "./doctor.ts";
import { applyEnvUpdate, planEnvUpdate } from "./envfile.ts";

/** A refusal or mistake to report to the person; the message holds no secret. */
export class UsageError extends Error {}

const valueFlags = [
  "--dir",
  "--keys-dir",
  "--only",
  "--param",
  "--results-dir",
];

/** The value after a flag, when given. */
export function flagValue(args: string[], flag: string): string | undefined {
  const at = args.indexOf(flag);
  if (at < 0) return undefined;
  const value = args[at + 1];
  if (!value || value.startsWith("--")) {
    throw new UsageError(`${flag} needs a value.`);
  }
  return value;
}

/** Arguments that are neither flags nor a flag's value. */
export function positionals(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (valueFlags.includes(arg)) i++;
    else if (!arg.startsWith("--")) out.push(arg);
  }
  return out;
}

/** The project's own SuiteCloud CLI (a peer dependency), never a global one. */
function suitecloudEntry(project: string): string {
  const entry = join(
    project,
    "node_modules",
    "@oracle",
    "suitecloud-cli",
    "src",
    "suitecloud.js",
  );
  if (!existsSync(entry)) {
    throw new UsageError(
      `Install the SuiteCloud CLI in this project: ${installCliSteps} Accept Oracle's license yourself.`,
    );
  }
  return entry;
}

/**
 * Node's real path, read once at startup. On Windows `process.execPath` keeps
 * the link a version manager starts Node through, and starting the SuiteCloud
 * CLI by that path fails if another terminal switches Node meanwhile.
 */
const nodePath = (() => {
  try {
    return realpathSync(process.execPath);
  } catch {
    return process.execPath;
  }
})();

/**
 * The SuiteCloud CLI versions read to work without PowerShell: 4.1.1 starts it
 * only to name Windows in its User-Agent, and names it from the build number
 * when it cannot. Read a new version's code before adding it: one not listed
 * gets the whole PATH.
 */
export const worksWithoutPowerShell = ["4.1.1"];

/** The installed SuiteCloud CLI's version; undefined when its package.json cannot be read. */
function suitecloudVersion(project: string): string | undefined {
  try {
    return JSON.parse(
      readFileSync(
        join(
          project,
          "node_modules",
          "@oracle",
          "suitecloud-cli",
          "package.json",
        ),
        "utf8",
      ),
    ).version;
  } catch {
    return undefined;
  }
}

/**
 * The environment without Windows PowerShell's folder on the PATH (under
 * whatever case that variable has), when the project's SuiteCloud CLI is known
 * to work so: starting PowerShell took seconds on every start of the CLI.
 */
function withoutPowerShell(
  project: string,
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  if (
    process.platform !== "win32" ||
    !worksWithoutPowerShell.includes(suitecloudVersion(project) ?? "")
  ) {
    return env;
  }
  const kept = (path: string) =>
    path
      .split(";")
      .filter((dir) => !/[\\/]WindowsPowerShell[\\/]v1\.0[\\/]*"?$/i.test(dir))
      .join(";");
  return Object.fromEntries(
    Object.entries(env).map(([name, value]) => [
      name,
      value && /^path$/i.test(name) ? kept(value) : value,
    ]),
  );
}

/** How often a phase that is still running says so, in milliseconds. */
const STILL_RUNNING_EVERY = 15_000;

/**
 * Runs one phase of a command, saying when it starts, now and then that it is
 * still running, and how long it took. On stderr, so piped stdout stays as it
 * was. Never wrap a prompt in one.
 */
export async function phase<T>(
  name: string,
  work: () => Promise<T> | T,
): Promise<T> {
  const start = performance.now();
  const seconds = (digits: number) =>
    `${((performance.now() - start) / 1000).toFixed(digits)} s`;
  console.error(`${name} ...`);
  const timer = setInterval(
    () => console.error(`${name}: still running, ${seconds(0)}`),
    STILL_RUNNING_EVERY,
  );
  try {
    return await work();
  } finally {
    clearInterval(timer);
    console.error(`${name}: ${seconds(1)}`);
  }
}

/** What the SuiteCloud CLI said, for a hint the CLI can add: the last part of its output is enough. */
const OUTPUT_KEPT = 64 * 1024;

/**
 * The summary lines that name the account: the words of each label, which the
 * scrub allows any spacing between. A bare `Account` (the SuiteCloud CLI 4.1.1
 * company name line) counts only with a separator, so "Account center" and
 * "Accounting" are left alone.
 */
const summaryLabels = [
  { needsSeparator: false, words: ["company", "name"] },
  { needsSeparator: false, words: ["account", "id"] },
  { needsSeparator: true, words: ["account"] },
];
const labelPattern = summaryLabels
  .map(({ words, needsSeparator }) =>
    needsSeparator
      ? `${words.join(String.raw`\s*`)}${String.raw`(?=\s*[:=|])`}`
      : words.join(String.raw`\s*`),
  )
  .join("|");
/** A line's start before its text: indentation and an optional bullet. */
const linePrefix = String.raw`\s*(?:[-*•]\s*)?`;

/**
 * Blanks the account's company name and account ID in the SuiteCloud CLI's
 * `DEPLOY SUMMARY` and `PREVIEW SUMMARY`, so neither reaches a transcript.
 */
export const scrubSummaryLine = (line: string) =>
  line.replace(
    new RegExp(
      String.raw`^(${linePrefix}(?:${labelPattern}))\b[\s:=|]*\S.*$`,
      "i",
    ),
    "$1: (hidden)",
  );

/**
 * Whether an unfinished line may still become a line `scrubSummaryLine` blanks,
 * so it is held until its newline. Any other partial line (a prompt) shows at once.
 */
const canBecomeSummaryLine = (partial: string) => {
  const rest = partial.replace(new RegExp(`^${linePrefix}`), "");
  if (new RegExp(String.raw`^(?:${labelPattern})\b`, "i").test(rest))
    return true;
  const typed = rest.replace(/\s+/g, "").toLowerCase();
  return summaryLabels.some(({ words }) => words.join("").startsWith(typed));
};

/**
 * Runs the project's SuiteCloud CLI from the SDF project folder, showing its
 * output as it comes (unless `quiet`) and returning its status with the end of that output.
 * `keepUnscrubbed` implies `quiet` and also returns that output as `unscrubbed`,
 * account lines intact, for a caller that compares them and prints none of them.
 * The package never sets SUITECLOUD_CLI_ACCEPT_LICENSE (ADR 0001): the child
 * gets the parent's environment plus the passkey, nothing about the license,
 * and no PowerShell where the CLI does without it (`withoutPowerShell`).
 */
export function suitecloud(
  project: string,
  config: Config,
  args: string[],
  {
    quiet = false,
    keepUnscrubbed = false,
  }: { quiet?: boolean; keepUnscrubbed?: boolean } = {},
): Promise<{ output: string; unscrubbed?: string; status: number }> {
  const silent = quiet || keepUnscrubbed;
  const env: NodeJS.ProcessEnv = { ...process.env, ...config.values };
  // Hand the passkey to the CLI for this child process only.
  if (env.SUITESCRIPT_VERIFY_PASSKEY) {
    env.SUITECLOUD_CI_PASSKEY = env.SUITESCRIPT_VERIFY_PASSKEY;
  }
  if (env.SUITECLOUD_CI_PASSKEY) env.SUITECLOUD_CI = "1";
  return new Promise((done) => {
    let output = "";
    let unscrubbed = "";
    const child = spawn(nodePath, [suitecloudEntry(project), ...args], {
      cwd: config.sdfDir,
      env: withoutPowerShell(project, env),
      stdio: ["inherit", "pipe", "pipe"],
    });
    // Output is cleaned a line at a time: a chunk may end mid-line.
    const tee = (to: NodeJS.WriteStream) => {
      let held = "";
      const emit = (text: string, raw: string) => {
        if (!silent) to.write(text);
        output = (output + text).slice(-OUTPUT_KEPT);
        if (keepUnscrubbed) unscrubbed = (unscrubbed + raw).slice(-OUTPUT_KEPT);
      };
      return {
        end: () => {
          if (held) emit(scrubSummaryLine(held), held);
          held = "";
        },
        write: (chunk: Buffer) => {
          const lines = (held + chunk.toString("utf8")).split(/(?<=\n)/);
          held = lines.at(-1)?.endsWith("\n") ? "" : (lines.pop() ?? "");
          // A partial line that cannot be a summary line (a prompt) goes out now.
          if (held && !canBecomeSummaryLine(held)) {
            lines.push(held);
            held = "";
          }
          for (const line of lines) {
            const body = line.replace(/\r?\n$/, "");
            emit(scrubSummaryLine(body) + line.slice(body.length), line);
          }
        },
      };
    };
    const out = tee(process.stdout);
    const err = tee(process.stderr);
    child.stdout?.on("data", out.write);
    child.stderr?.on("data", err.write);
    const result = () => (keepUnscrubbed ? { output, unscrubbed } : { output });
    child.on("error", (error) => {
      // Not the CLI's own output, so it names no account: show it even when quiet.
      // The code only: the full message holds a path with the person's user name.
      // A missing folder to start in gives the same ENOENT as a missing Node.
      const reason = existsSync(config.sdfDir)
        ? `starting Node gave ${"code" in error ? error.code : error.name}.`
        : "the SDF folder is missing. Run suitescript-verify init to create it.";
      console.error(`Could not start the SuiteCloud CLI: ${reason}`);
      done({ ...result(), status: 1 });
    });
    child.on("close", (code) => {
      out.end();
      err.end();
      done({ ...result(), status: code ?? 1 });
    });
  });
}

/**
 * A write to the sandbox needs a person at a terminal, on top of --approved:
 * an agent's shell has none, so an agent cannot run it. The person types the
 * action name to confirm.
 */
export async function confirmWrite(action: string, what: string) {
  if (!process.stdin.isTTY) {
    throw new UsageError(
      `${what} needs the user at a terminal. Ask the user to run this same command, with --approved, in their own terminal.`,
    );
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(`${what}. Type ${action} to continue: `);
  rl.close();
  if (answer.trim() !== action) {
    throw new UsageError("Not confirmed. Nothing was changed.");
  }
}

/** True when the person (or --overwrite) allows replacing something that exists. */
export async function allowReplace(args: string[], description: string) {
  if (args.includes("--overwrite")) return true;
  if (args.includes("--keep") || !process.stdin.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(
    `${description} already exists. Overwrite it? [y/N] `,
  );
  rl.close();
  return /^y(es)?$/i.test(answer.trim());
}

/**
 * Saves values to `.env.local`. A name that already holds a different value is
 * a conflict: ask the person (overwrite or keep). Without a terminal, or with
 * --keep, keep it and say so; --overwrite replaces it. Values are never printed.
 */
export async function saveEnv(
  config: Config,
  args: string[],
  entries: Record<string, string>,
) {
  const file = join(config.root, ".env.local");
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  const plan = planEnvUpdate(text, entries);
  const overwrite = new Set<string>();
  const kept: string[] = [];
  for (const name of plan.conflicts) {
    if (await allowReplace(args, `${name} in .env.local`)) overwrite.add(name);
    else kept.push(name);
  }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, applyEnvUpdate(text, entries, overwrite));
  for (const name of [...plan.fresh, ...overwrite]) {
    console.log(`Saved ${name} to .env.local.`);
  }
  for (const name of plan.same) console.log(`${name} already has this value.`);
  for (const name of kept) {
    console.log(
      `Kept the existing ${name}. To replace it, ask the user, then rerun with --overwrite.`,
    );
  }
}

/** The results folder, or a refusal naming the key: the package imposes no layout for results. */
export function requireResultsDir(config: Config): string {
  if (config.resultsDir === undefined) {
    throw new UsageError(`${resultsDirKey} is not set. ${resultsDirGuidance}`);
  }
  return config.resultsDir;
}

/** The runner's and the SDF login's settings for a sandbox account. */
export interface Creds {
  account: string;
  certificateId: string;
  clientId: string;
  privateKeyPath: string;
  sdfCertificateId: string;
  sdfPrivateKeyPath: string;
}

/** The runner credentials, or a refusal: every command that reaches the sandbox needs a sandbox account. */
export function requireSandbox(config: Config): Creds {
  const v = config.values;
  const missing = Object.values(names).filter(
    (name) => name !== names.passkey && !v[name],
  );
  if (missing.length > 0) {
    throw new UsageError(
      `Missing ${missing.join(", ")}. Run suitescript-verify doctor.`,
    );
  }
  const account = v[names.account] ?? "";
  if (!isSandboxAccount(account)) {
    throw new UsageError(
      `${names.account} is not a sandbox account id (expected digits_SBn). Verification runs in a sandbox only.`,
    );
  }
  return {
    account,
    certificateId: v[names.certificateId] ?? "",
    clientId: v[names.clientId] ?? "",
    privateKeyPath: v[names.privateKeyPath] ?? "",
    sdfCertificateId: v[names.sdfCertificateId] ?? "",
    sdfPrivateKeyPath: v[names.sdfPrivateKeyPath] ?? "",
  };
}

/**
 * Asks one question at the terminal; null when the terminal closes first, so
 * a caller can stop instead of waiting forever.
 */
export async function ask(question: string): Promise<string | null> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await new Promise<string | null>((resolve) => {
      rl.once("close", () => resolve(null));
      rl.question(question).then(resolve, () => resolve(null));
    });
  } finally {
    rl.close();
  }
}

/**
 * Asks for a secret at the terminal without echoing it: raw mode, so nothing
 * typed appears on screen or in a terminal log. Null when the terminal closes
 * or the person presses Ctrl+C.
 */
export function askHidden(question: string): Promise<string | null> {
  const input = process.stdin;
  process.stdout.write(question);
  return new Promise((resolve) => {
    let value = "";
    const wasRaw = input.isRaw;
    const done = (result: string | null) => {
      input.off("data", onData);
      input.off("end", onEnd);
      input.setRawMode?.(wasRaw);
      input.pause();
      process.stdout.write("\n");
      resolve(result);
    };
    const onData = (chunk: Buffer | string) => {
      for (const char of String(chunk)) {
        if (char === "\r" || char === "\n") return done(value);
        if (char === "\u0003" || char === "\u0004") return done(null);
        if (char === "\u007f" || char === "\b") value = value.slice(0, -1);
        else if (char >= " ") value += char;
      }
    };
    const onEnd = () => done(null);
    input.setRawMode?.(true);
    input.on("data", onData);
    input.once("end", onEnd);
    input.resume();
  });
}
