import { once } from "node:events";
import { type MessagePort, Worker, workerData } from "node:worker_threads";
import type { RunResult } from "./bin.ts";
import type { Request } from "./threads.ts";

/**
 * Starts the threads of `threads.ts`: one for each run of the command, and one
 * for each run of the SuiteCloud CLI the command asks for (`thread-spawn.mjs`).
 * It is a thread of its own because the one with the tests is asleep meanwhile.
 */
export interface Program {
  args: string[];
  cwd: string;
  entry: string;
  env: NodeJS.ProcessEnv;
}
interface Command extends Program {
  maxBuffer: number;
  timeout?: number;
}

const { port, sent } = workerData as { port: MessagePort; sent: Int32Array };
const preload = new URL("./thread-spawn.mjs", import.meta.url).href;

const ask = (request: Request) => {
  port.postMessage(request);
  Atomics.add(sent, 0, 1);
  Atomics.notify(sent, 0);
};
const moveTo = async (cwd: string) => {
  const moved = once(port, "message");
  ask({ cwd });
  await moved;
};

/** Runs a program to its end, giving its output as it comes. */
async function run(
  { args, entry, env }: Program,
  onOutput: (stream: "stderr" | "stdout", chunk: Buffer) => void,
  onStart: (thread: Worker) => void = () => {},
): Promise<number> {
  let uncaptured: string | undefined;
  const thread = new Worker(entry, {
    argv: args,
    env,
    execArgv: ["--import", preload],
    stderr: true,
    stdout: true,
  });
  onStart(thread);
  thread.on("message", (message) => {
    uncaptured ??= message.uncaptured;
  });
  const ended = (["stderr", "stdout"] as const).map((stream) =>
    once(
      thread[stream].on("data", (chunk) => onOutput(stream, chunk)),
      "end",
    ),
  );
  // What a process prints about an error nothing caught.
  thread.on("error", (error) =>
    onOutput("stderr", Buffer.from(String((error as Error)?.stack ?? error))),
  );
  const status = await new Promise<number>((done) => thread.on("exit", done));
  await Promise.all(ended);
  if (uncaptured) {
    throw new Error(
      `${uncaptured} writes to the output of the test file itself, which a run in a thread cannot capture`,
    );
  }
  return status;
}

/** Runs the command, and the SuiteCloud CLI each time the command asks for it. */
async function runCommand({
  maxBuffer,
  timeout,
  ...program
}: Command): Promise<RunResult> {
  const output = {
    stderr: { chunks: [] as Buffer[], size: 0 },
    stdout: { chunks: [] as Buffer[], size: 0 },
  };
  let suitecloudRuns = Promise.resolve();
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  // As `spawnSync` ends a process that takes too long or prints too much.
  let stop = () => {};
  const status = await run(
    program,
    (stream, chunk) => {
      output[stream].chunks.push(chunk);
      output[stream].size += chunk.length;
      if (output[stream].size > maxBuffer) stop();
    },
    (thread) => {
      stop = () => {
        stopped = true;
        void thread.terminate();
      };
      if (timeout) timer = setTimeout(stop, timeout);
      // The command waits for the SuiteCloud CLI and does nothing meanwhile, so the two can take turns with the working folder.
      thread.on("message", ({ suitecloud }: { suitecloud?: Program }) => {
        if (!suitecloud) return;
        suitecloudRuns = suitecloudRuns.then(async () => {
          await moveTo(suitecloud.cwd);
          const code = await run(suitecloud, (stream, chunk) =>
            thread.postMessage({ chunk, stream }),
          );
          await moveTo(program.cwd);
          thread.postMessage({ code });
        });
        // The command would wait for ever. The error itself is thrown below.
        suitecloudRuns.catch(stop);
      });
    },
  ).finally(() => clearTimeout(timer));
  // One the command did not wait for must not go on into the next run.
  await suitecloudRuns;
  const text = (stream: "stderr" | "stdout") =>
    Buffer.concat(output[stream].chunks).toString("utf8");
  return {
    status: stopped ? null : status,
    stderr: text("stderr"),
    stdout: text("stdout"),
  };
}

for (;;) {
  const [command] = (await once(port, "message")) as [Command];
  try {
    ask({ result: await runCommand(command) });
  } catch (error) {
    ask({ error });
  }
}
