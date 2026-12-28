import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { nodePath } from "./node.ts";

/** The command as `npm run build` made it. */
export const bin = join(
  import.meta.dirname,
  "../../dist/bin/suitescript-verify.js",
);

/** Ends a run that prints more, with no exit code. */
export const maxBuffer = 64 * 1024 * 1024;

export interface RunOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** The path to start Node by, for a run that is its own process. */
  node?: string;
  /** Ends the run after this many milliseconds, with no exit code. */
  timeout?: number;
}

export interface RunResult {
  status: number | null;
  stderr: string;
  stdout: string;
}

/** Runs a program as its own process, with an empty input. */
export const runInProcess = (
  entry: string,
  args: string[],
  { cwd, env, node = nodePath, timeout }: RunOptions,
): RunResult => {
  const { status, stderr, stdout } = spawnSync(node, [entry, ...args], {
    cwd,
    encoding: "utf8",
    env,
    input: "",
    maxBuffer,
    timeout,
  });
  return { status, stderr, stdout };
};

let run = runInProcess;
/** Runs the command another way from now on: `npm run test:local` does (see `local.ts`). */
export const runWith = (other: typeof runInProcess) => {
  run = other;
};

/**
 * Runs the built command (or the copy of it at `entry`) with an empty input,
 * and waits for it to end. `npm test`, and so CI, starts it as a person does,
 * as its own process.
 */
export const runBin = (args: string[], options: RunOptions, entry = bin) =>
  run(entry, args, options);
