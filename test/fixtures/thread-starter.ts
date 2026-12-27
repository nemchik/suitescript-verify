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

const { port, sent } = workerData as { port: MessagePort; sent: Int32Array };
const spawnInThread = new URL("./thread-spawn.mjs", import.meta.url).href;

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
  execArgv: string[],
  onOutput: (stream: "stderr" | "stdout", chunk: Buffer) => void,
  onStart: (thread: Worker) => void = () => {},
): Promise<number> {
  const thread = new Worker(entry, {
    argv: args,
    env,
    execArgv,
    stderr: true,
    stdout: true,
  });
  onStart(thread);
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
  return status;
}

/** Runs the command, and the SuiteCloud CLI each time the command asks for it. */
async function runCommand(program: Program): Promise<RunResult> {
  const output: Record<"stderr" | "stdout", Buffer[]> = {
    stderr: [],
    stdout: [],
  };
  let suitecloudRuns = Promise.resolve();
  const status = await run(
    program,
    ["--import", spawnInThread],
    (stream, chunk) => output[stream].push(chunk),
    (command) =>
      // The command waits for the SuiteCloud CLI and does nothing meanwhile, so the two can take turns with the working folder.
      command.on("message", (suitecloud: Program) => {
        suitecloudRuns = suitecloudRuns.then(async () => {
          await moveTo(suitecloud.cwd);
          const code = await run(suitecloud, [], (stream, chunk) =>
            command.postMessage({ chunk, stream }),
          );
          await moveTo(program.cwd);
          command.postMessage({ code });
        });
      }),
  );
  // One the command did not wait for must not go on into the next run.
  await suitecloudRuns;
  const text = (stream: "stderr" | "stdout") =>
    Buffer.concat(output[stream]).toString("utf8");
  return { status, stderr: text("stderr"), stdout: text("stdout") };
}

for (;;) {
  const [program] = (await once(port, "message")) as [Program];
  try {
    ask({ result: await runCommand(program) });
  } catch (error) {
    ask({ error });
  }
}
