import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { bin, maxBuffer, runBin, runInProcess } from "./fixtures/bin.ts";
import { nodePath } from "./fixtures/node.ts";
import { project, tempFolder, write } from "./fixtures/project.ts";
import { runInThread } from "./fixtures/threads.ts";

/**
 * `npm run test:local` runs the command in a thread. That is only worth having
 * if a thread gives what a process gives, above all where an experiment that
 * called the command's code directly did not: a lost exit code, and a timer
 * left running.
 */
const program = (text: string, dir = tempFolder()) => {
  write(dir, "program.mjs", text);
  return { entry: join(dir, "program.mjs"), options: { cwd: dir, env: {} } };
};

/** What the command starts the SuiteCloud CLI with, as a program's source. */
const node = JSON.stringify(nodePath);

/** Runs the program both ways, checks that they agree, and gives the answer. */
const both = (text: string, dir?: string, env: NodeJS.ProcessEnv = {}) => {
  const { entry, options } = program(text, dir);
  const all = { ...options, env: { ...process.env, ...env } };
  const inProcess = runInProcess(entry, ["one", "--two"], all);
  assert.deepEqual(runInThread(entry, ["one", "--two"], all), inProcess);
  return inProcess;
};

describe("a run in a thread", () => {
  it("gives its exit code, however it ends", () => {
    assert.equal(both("process.exitCode = 3;").status, 3);
    assert.equal(both('console.log("x"); process.exit(4);').status, 4);
    assert.equal(both('console.error("x");').status, 0);
  });

  it("fails on an error nothing caught, and on an await that never settles", () => {
    for (const [text, status] of [
      ['throw new Error("went wrong");', 1],
      ['Promise.reject(new Error("went wrong"));', 1],
      ["await new Promise(() => {});", 13],
    ] as const) {
      const { entry, options } = program(text);
      const thread = runInThread(entry, [], options);
      assert.equal(thread.status, status, text);
      assert.equal(runInProcess(entry, [], options).status, status, text);
      if (status === 1) assert.match(thread.stderr, /Error: went wrong/);
    }
  });

  it("does not end while a timer is left running", () => {
    const { stdout } = both('setTimeout(() => console.log("late"), 300);');
    assert.equal(stdout, "late\n");
  });

  it("is stopped when it never ends, and the next run is not affected", () => {
    const endless = program("setInterval(() => {}, 1000);");
    assert.throws(
      () => runInThread(endless.entry, [], endless.options, 2000),
      /still running after 2000 ms/,
    );
    assert.equal(both("process.exitCode = 5;").status, 5);
  });

  it("has the arguments, folders, environment and empty input it was given", () => {
    const dir = tempFolder();
    const { stdout } = both(
      `import { homedir } from "node:os";
      let input = "";
      for await (const chunk of process.stdin) input += chunk;
      console.log(JSON.stringify([process.argv.slice(2), process.cwd(), homedir(), process.env.GIVEN, input, Boolean(process.stdin.isTTY)]));`,
      dir,
      { GIVEN: "yes", HOME: dir, USERPROFILE: dir },
    );
    assert.deepEqual(JSON.parse(stdout), [
      ["one", "--two"],
      dir,
      dir,
      "yes",
      "",
      false,
    ]);
  });

  it("has its own time zone, and gives the test's back", () => {
    const offset = () => new Date(0).getTimezoneOffset();
    const before = offset();
    const text = "console.log(new Date(0).getTimezoneOffset());";
    for (const [TZ, minutes] of [
      ["Etc/GMT-14", -840],
      ["Etc/GMT+12", 720],
    ] as const) {
      assert.equal(both(text, undefined, { TZ }).stdout, `${minutes}\n`);
      assert.equal(offset(), before);
    }
    assert.equal(both(text).stdout, `${before}\n`);
  });

  it("changes nothing for the test or for the next run", () => {
    const state = () => ({
      cwd: process.cwd(),
      env: { ...process.env },
      home: homedir(),
    });
    const before = state();
    const text = `console.log(process.env.LEFT, globalThis.left, typeof fetch);
      process.env.LEFT = globalThis.left = "behind";
      globalThis.fetch = undefined;`;
    for (const _ of [1, 2]) {
      assert.equal(both(text).stdout, "undefined undefined function\n");
    }
    assert.deepEqual(state(), before);
  });

  it("runs the SuiteCloud CLI in its own folder, and brings back its output and exit code", () => {
    const dir = tempFolder();
    write(
      dir,
      "suitecloud.js",
      `console.log(process.cwd(), process.argv.slice(2), process.env.GIVEN);
      console.error("wrong");
      process.exit(6);`,
    );
    mkdirSync(join(dir, "sdf"));
    const { stdout } = both(
      `import { spawn } from "node:child_process";
      for (const given of ["1", "2"]) {
        const child = spawn(${node}, [process.cwd() + "/suitecloud.js", "deploy"], {
          cwd: "sdf", env: { ...process.env, GIVEN: given }, stdio: ["inherit", "pipe", "pipe"],
        });
        const said = { stderr: "", stdout: "" };
        for (const name of ["stderr", "stdout"]) child[name].on("data", (chunk) => { said[name] += chunk.toString("utf8"); });
        const code = await new Promise((done) => child.on("close", done));
        console.log(JSON.stringify({ code, cwd: process.cwd(), ...said }));
      }`,
      dir,
    );
    const answers = stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      answers,
      ["1", "2"].map((given) => ({
        code: 6,
        cwd: dir,
        stderr: "wrong\n",
        stdout: `${join(dir, "sdf")} [ 'deploy' ] ${given}\n`,
      })),
    );
  });

  it("runs the SuiteCloud CLI of a real deploy in threads", () => {
    const p = project();
    const entry = join(
      p.dir,
      "node_modules/@oracle/suitecloud-cli/src/suitecloud.js",
    );
    const log = join(p.dir, "threads.log");
    writeFileSync(
      entry,
      `require("node:fs").appendFileSync(${JSON.stringify(log)}, require("node:worker_threads").isMainThread + "\\n");\n${readFileSync(entry, "utf8")}`,
    );
    const env = { ...process.env, ...p.env };
    const result = runInThread(bin, ["deploy"], { cwd: p.dir, env });
    assert.equal(result.status, 0, result.stderr);
    // A process gives the same answers, only slower, so nothing else would tell.
    assert.match(readFileSync(log, "utf8"), /^(false\n)+$/);
  });

  it("fails as a process does when the SuiteCloud CLI cannot start, and the next run is not affected", () => {
    const text = `import { spawn } from "node:child_process";
      const child = spawn(${node}, [process.cwd() + "/suitecloud.js"], { cwd: "missing", stdio: ["inherit", "pipe", "pipe"] });
      child.on("error", (error) => console.log(error.code));`;
    assert.equal(both(text).stdout, "ENOENT\n");
    assert.equal(both('console.log("next");').stdout, "next\n");
  });

  it("reports a run that cannot start, and the next run is not affected", () => {
    const { entry, options } = program("");
    const env = { NODE_OPTIONS: "--no-such-option" };
    assert.throws(
      () => runInThread(entry, [], { ...options, env }),
      /no-such-option/,
    );
    assert.equal(both('console.log("next");').stdout, "next\n");
  });

  it("waits for a SuiteCloud CLI the command left running, which cannot reach the next run", () => {
    const dir = tempFolder();
    write(dir, "suitecloud.js", "setTimeout(() => {}, 300);");
    const { entry, options } = program(
      `import { spawn } from "node:child_process";
      spawn(${node}, [process.cwd() + "/suitecloud.js"], { cwd: process.cwd(), env: {}, stdio: ["inherit", "pipe", "pipe"] });
      setTimeout(() => process.exit(7), 50);`,
      dir,
    );
    assert.equal(runInThread(entry, [], options).status, 7);
    assert.equal(both('console.log("next");').stdout, "next\n");
  });

  it("fails when it writes past process.stdout, where nothing captures it", () => {
    for (const [name, call] of [
      ["writeSync", 'writeSync(1, "");'],
      ["writeFileSync", 'writeFileSync(2, "");'],
      ["spawnSync", 'spawnSync("git", ["-v"], { stdio: ["ignore", 1, 2] });'],
      ["execSync", 'execSync("git -v", { stdio: "inherit" });'],
      ["spawn", 'fork("none.mjs", { stdio: ["ignore", "ignore", 2, "ipc"] });'],
    ] as const) {
      // Even when the program carries on.
      const { entry, options } = program(
        `import { execSync, fork, spawnSync } from "node:child_process";
        import { writeFileSync, writeSync } from "node:fs";
        try { ${call} } catch {}`,
      );
      assert.throws(
        () => runInThread(entry, [], { ...options, env: process.env }),
        new RegExp(`^Error: ${name} writes to the output of the test file`),
      );
    }
  });

  it("fails at once when the SuiteCloud CLI cannot start or writes past process.stdout", () => {
    for (const [cli, nodeOptions, error] of [
      ["", "--no-such-option", /NODE_OPTIONS/],
      ['require("node:fs").writeSync(1, "");', "", /writeSync writes to/],
    ] as const) {
      const { entry, options } = program(
        `import { spawn } from "node:child_process";
        const child = spawn(${node}, [process.cwd() + "/suitecloud.js"], {
          cwd: process.cwd(), env: { NODE_OPTIONS: ${JSON.stringify(nodeOptions)} }, stdio: ["inherit", "pipe", "pipe"],
        });
        await new Promise((done) => child.on("close", done));`,
      );
      write(options.cwd, "suitecloud.js", cli);
      assert.throws(() => runInThread(entry, [], options, 60_000), error);
    }
  });

  it("is ended by its timeout and by too much output, with no exit code", () => {
    const slow = program("for (;;);");
    // Left running, so that it cannot end by itself just before it is ended.
    const loud = program(
      `process.stdout.write("x".repeat(${maxBuffer + 1})); setInterval(() => {}, 1000);`,
    );
    for (const run of [runInProcess, runInThread]) {
      const options = { ...slow.options, timeout: 1000 };
      assert.equal(run(slow.entry, [], options).status, null, run.name);
      const { status, stdout } = run(loud.entry, [], loud.options);
      assert.equal(status, null, run.name);
      assert.ok(stdout.length > maxBuffer, run.name);
    }
  });

  it("knows a git repository from any other folder", () => {
    const ask = `import { spawnSync } from "node:child_process";
      console.log(spawnSync("git", ["rev-parse", "--is-inside-work-tree"], { cwd: process.cwd(), encoding: "utf8" }).status);`;
    const dir = tempFolder();
    assert.equal(both(ask, dir).stdout, "128\n");
    const noPath = Object.keys(process.env)
      .filter((name) => /^path$/i.test(name))
      .map((name) => [name, ""]);
    const withoutGit = both(ask, dir, Object.fromEntries(noPath));
    assert.equal(withoutGit.stdout, "null\n");
    assert.equal(spawnSync("git", ["init"], { cwd: dir }).status, 0);
    mkdirSync(join(dir, "sub"));
    assert.equal(both(ask, join(dir, "sub")).stdout, "0\n");
  });
});

describe("runBin", () => {
  it("starts a process, except in test:local", () => {
    const { entry, options } = program(
      'import { isMainThread } from "node:worker_threads"; console.log(isMainThread);',
    );
    const local = process.execArgv.join(" ").includes("fixtures/local.ts");
    assert.equal(runBin([], options, entry).stdout, `${!local}\n`);
    assert.match(bin, /dist.bin.suitescript-verify\.js$/);
  });
});
