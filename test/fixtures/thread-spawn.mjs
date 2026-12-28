// Preloaded into every program that runs in a thread (see threads.ts), so that
// it starts fewer processes. The project's fake SuiteCloud CLI runs in a thread
// too, since a deploy calls it five times. And where no folder upwards holds a
// `.git`, "is this a git repository?", which the command asks every time, gets
// git's exit code without starting git. Anything else is a real process, and so
// is a start of the SuiteCloud CLI that differs from the one a thread stands in
// for: this Node, with its output piped, in a folder that exists.
//
// A run that writes past `process.stdout` and `process.stderr` fails: file
// descriptors 1 and 2 are the whole process's, so nothing captures them.
import child_process from "node:child_process";
import { EventEmitter } from "node:events";
import fs, { existsSync, realpathSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { delimiter, dirname, join } from "node:path";
import { parentPort } from "node:worker_threads";

/** Reports the calls of a function that go to descriptor 1 or 2. */
const report = (owner, name, goesPast) => {
  const original = owner[name];
  owner[name] = function (...args) {
    if (goesPast(args)) parentPort.postMessage({ uncaptured: name });
    return original.apply(this, args);
  };
};
for (const name of ["appendFile", "write", "writeFile", "writev"]) {
  for (const either of [name, `${name}Sync`]) {
    report(fs, either, ([to]) => to === 1 || to === 2);
  }
}
const inherits = (args) => {
  const stdio = args.find((arg) => arg?.stdio)?.stdio;
  const to = Array.isArray(stdio) ? stdio.slice(1) : [stdio];
  return to.some((one) => ["inherit", 1, 2].includes(one));
};
for (const name of ["execFileSync", "execSync", "spawnSync"]) {
  report(child_process, name, inherits);
}
// Where `spawn`, `fork`, `exec` and `execFile` all end up.
report(child_process.ChildProcess.prototype, "spawn", inherits);

const { spawn, spawnSync } = child_process;

/** What the command starts the SuiteCloud CLI with (`src/shared.ts`). */
const nodePath = realpathSync(process.execPath);

const inRepository = (folder) =>
  existsSync(join(folder, ".git")) ||
  (dirname(folder) !== folder && inRepository(dirname(folder)));

/** Without git the real call says so. */
const hasGit = () => {
  const name = Object.keys(process.env).find((key) => /^path$/i.test(key));
  const git = process.platform === "win32" ? "git.exe" : "git";
  return (process.env[name] ?? "")
    .split(delimiter)
    .some((folder) => existsSync(join(folder, git)));
};

child_process.spawnSync = (command, args, options) =>
  command === "git" &&
  args.join(" ") === "rev-parse --is-inside-work-tree" &&
  !process.env.GIT_DIR &&
  !inRepository(options.cwd) &&
  hasGit()
    ? { status: 128, stderr: "", stdout: "" }
    : spawnSync(command, args, options);

child_process.spawn = (command, args, options) => {
  if (
    command !== nodePath ||
    !args[0]?.endsWith("suitecloud.js") ||
    String(options.stdio) !== "inherit,pipe,pipe" ||
    !existsSync(options.cwd)
  ) {
    return spawn(command, args, options);
  }
  const [entry, ...rest] = args;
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
  parentPort.postMessage({
    suitecloud: { args: rest, cwd: options.cwd, entry, env: options.env },
  });
  return child;
};
syncBuiltinESMExports();
