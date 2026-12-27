import { join } from "node:path";
import {
  MessageChannel,
  receiveMessageOnPort,
  Worker,
} from "node:worker_threads";
import type { RunOptions, RunResult } from "./bin.ts";

/**
 * Runs a program in a thread of this process, to save the start of a process.
 *
 * Every run gets a new thread, so it has its own modules, globals, timers,
 * `process.exitCode` and copy of the environment, and like a process it ends
 * only once nothing is left running in it. The working folder and the home
 * folder belong to the whole process, and only its main thread can set them.
 * That thread, where the tests are, does so and then sleeps until the run has
 * ended, so nothing else runs while they differ.
 */

/** What the starter asks of the sleeping thread: another working folder, or to wake up with the result. */
export type Request = { cwd: string } | { result: RunResult };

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

/** Where `os.homedir()` looks, in the environment of the process and not of the thread. */
const homeNames = ["HOME", "USERPROFILE"];
const setHome = (env: NodeJS.ProcessEnv) => {
  for (const name of homeNames) {
    if (env[name] === undefined) delete process.env[name];
    else process.env[name] = env[name];
  }
};

export function runInThread(
  entry: string,
  args: string[],
  { cwd, env }: RunOptions,
  limitMs = defaultLimitMs,
): RunResult {
  started ??= start();
  const { port, thread } = started;
  const before = { cwd: process.cwd(), env: { ...process.env } };
  const until = performance.now() + limitMs;
  try {
    process.chdir(cwd);
    setHome(env);
    port.postMessage({ args, cwd, entry, env: { ...env } });
    for (;;) {
      const request = nextRequest(started, until);
      if (!request) {
        // Ends the run too. The next one gets a new starter.
        void thread.terminate();
        started = undefined;
        throw new Error(`still running after ${limitMs} ms: ${args.join(" ")}`);
      }
      if ("result" in request) return request.result;
      process.chdir(request.cwd);
      port.postMessage("moved");
    }
  } finally {
    process.chdir(before.cwd);
    setHome(before.env);
  }
}
