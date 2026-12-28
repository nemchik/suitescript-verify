import { join } from "node:path";
import {
  MessageChannel,
  receiveMessageOnPort,
  Worker,
} from "node:worker_threads";
import { maxBuffer, type RunOptions, type RunResult } from "./bin.ts";
import type { Program } from "./thread-starter.ts";

/**
 * Runs a program in a thread of this process, to save the start of a process.
 *
 * Every run gets a new thread, so it has its own modules, globals, timers,
 * `process.exitCode` and copy of the environment, and like a process it ends
 * only once nothing is left running in it. The working folder, the home folder
 * and the time zone belong to the whole process, and only its main thread can
 * set them.
 * That thread, where the tests are, does so and then sleeps until the run has
 * ended, so nothing else runs while they differ. One difference stays: on
 * Windows the names in a thread's copy of the environment are case-sensitive.
 */

/** What the starter asks of the sleeping thread: another working folder, or to wake up with the result or with what went wrong. */
export type Request =
  { cwd: string } | { error: unknown } | { result: RunResult };

/** A run that never ends fails its own test instead of holding up the rest. */
const defaultLimitMs = 300_000;

const start = () => {
  const { port1: port, port2 } = new MessageChannel();
  /** Counts the requests, so that the sleeping thread wakes for each. */
  const sent = new Int32Array(new SharedArrayBuffer(4));
  const thread = new Worker(join(import.meta.dirname, "thread-starter.ts"), {
    // Not this process's own options: the starter must not preload `local.ts`.
    execArgv: [],
    transferList: [port2],
    workerData: { port: port2, sent },
  });
  thread.unref();
  return { port, sent, thread };
};
let started: ReturnType<typeof start> | undefined;

/** The next request, asleep until it comes. */
function nextRequest(
  { port, sent }: ReturnType<typeof start>,
  until: number,
): Request | undefined {
  for (;;) {
    const seen = Atomics.load(sent, 0);
    const received = receiveMessageOnPort(port);
    if (received) return received.message;
    const left = until - performance.now();
    if (left <= 0) return undefined;
    Atomics.wait(sent, 0, seen, left);
  }
}

/** What `os.homedir()` and dates read from the environment of the process and not of the thread. */
const processNames = ["HOME", "TZ", "USERPROFILE"];
const machineZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const setProcessEnv = (env: NodeJS.ProcessEnv) => {
  // Removing `TZ` alone would leave its time zone in use.
  if (process.env.TZ && !env.TZ) process.env.TZ = machineZone;
  for (const name of processNames) {
    if (env[name] === undefined) delete process.env[name];
    else process.env[name] = env[name];
  }
};

export function runInThread(
  entry: string,
  args: string[],
  { cwd, env, timeout }: RunOptions,
  limitMs = defaultLimitMs,
): RunResult {
  started ??= start();
  const { port, thread } = started;
  const before = { cwd: process.cwd(), env: { ...process.env } };
  const until = performance.now() + limitMs;
  try {
    process.chdir(cwd);
    setProcessEnv(env);
    const program: Program = { args, cwd, entry, env: { ...env } };
    port.postMessage({ ...program, maxBuffer, timeout });
    for (;;) {
      const request = nextRequest(started, until);
      if (!request) {
        throw new Error(`still running after ${limitMs} ms: ${args.join(" ")}`);
      }
      if ("result" in request) return request.result;
      if ("error" in request) throw request.error;
      process.chdir(request.cwd);
      port.postMessage("moved");
    }
  } catch (error) {
    // Ends the run too. The next one gets a new starter, so it cannot get this one's answers.
    void thread.terminate();
    started = undefined;
    throw error;
  } finally {
    process.chdir(before.cwd);
    setProcessEnv(before.env);
  }
}
