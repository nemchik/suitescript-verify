// Preloaded into the command when it runs in a thread (see threads.ts), so that
// it starts fewer processes. The project's fake SuiteCloud CLI runs in a thread
// too, since a deploy calls it five times. And where no folder upwards holds a
// `.git`, "is this a git repository?", which the command asks every time, gets
// git's exit code without starting git. Anything else is a real process, and so
// is a start of the SuiteCloud CLI that differs from the one a thread stands in
// for: this Node, with its output piped, in a folder that exists.
import child_process from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { parentPort } from "node:worker_threads";

const { spawn, spawnSync } = child_process;

const inRepository = (folder) =>
  existsSync(join(folder, ".git")) ||
  (dirname(folder) !== folder && inRepository(dirname(folder)));

child_process.spawnSync = (command, args, options) =>
  command === "git" &&
  args.join(" ") === "rev-parse --is-inside-work-tree" &&
  !process.env.GIT_DIR &&
  !inRepository(options.cwd)
    ? { status: 128, stderr: "", stdout: "" }
    : spawnSync(command, args, options);

child_process.spawn = (command, [entry, ...args], options) => {
  if (
    command !== process.execPath ||
    !entry.endsWith("suitecloud.js") ||
    String(options.stdio) !== "inherit,pipe,pipe" ||
    !existsSync(options.cwd)
  ) {
    return spawn(command, [entry, ...args], options);
  }
  const child = Object.assign(new EventEmitter(), {
    stderr: new EventEmitter(),
    stdout: new EventEmitter(),
  });
  const onAnswer = ({ chunk, code, stream }) => {
    if (stream) {
      child[stream].emit("data", Buffer.from(chunk));
      return;
    }
    // Without a listener the port no longer keeps the command running.
    parentPort.off("message", onAnswer);
    child.emit("close", code);
  };
  parentPort.on("message", onAnswer);
  parentPort.postMessage({ args, cwd: options.cwd, entry, env: options.env });
  return child;
};
syncBuiltinESMExports();
