import assert from "node:assert/strict";
import { afterEach } from "node:test";
import { runWith } from "./bin.ts";
import { runInThread } from "./threads.ts";

/**
 * Preloaded into each test file by `npm run test:local`: the file and every run
 * of the command in it share one process. A test that leaves the environment or
 * the working folder changed fails here, and both are put back for the next one.
 * A test that ends with more timers running than it began with fails too, and
 * only that test. The timer is not stopped.
 */
runWith(runInThread);

const state = () => ({ cwd: process.cwd(), env: { ...process.env } });
const before = state();
/** Timers left by earlier tests, which have failed for them already. */
let known = 0;

afterEach(() => {
  const left = state();
  process.chdir(before.cwd);
  for (const name of Object.keys(left.env)) delete process.env[name];
  Object.assign(process.env, before.env);
  const timers = process
    .getActiveResourcesInfo()
    .filter((name) => name === "Timeout" || name === "Immediate").length;
  const newTimers = Math.max(0, timers - known);
  known = timers;
  // The names only: the values can be the credentials of the person running the tests.
  const changedEnv = [
    ...new Set([...Object.keys(before.env), ...Object.keys(left.env)]),
  ].filter((name) => left.env[name] !== before.env[name]);
  assert.deepEqual(
    { changedEnv, cwd: left.cwd, newTimers },
    { changedEnv: [], cwd: before.cwd, newTimers: 0 },
    "the test left the process changed",
  );
});
