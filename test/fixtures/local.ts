import assert from "node:assert/strict";
import { afterEach } from "node:test";
import { runWith } from "./bin.ts";
import { runInThread } from "./threads.ts";

/**
 * Preloaded into each test file by `npm run test:local`: the file and every run
 * of the command in it share one process. A test that leaves the environment or
 * the working folder changed, or a timer running, fails here instead of
 * changing what a later test sees.
 */
runWith((entry, args, options) => runInThread(entry, args, options));

const state = () => ({ cwd: process.cwd(), env: { ...process.env } });
const before = state();

afterEach(() => {
  const left = state();
  process.chdir(before.cwd);
  for (const name of Object.keys(left.env)) delete process.env[name];
  Object.assign(process.env, before.env);
  const timers = process
    .getActiveResourcesInfo()
    .filter((resource) => resource === "Timeout" || resource === "Immediate");
  assert.deepEqual(
    { ...left, timers },
    { ...before, timers: [] },
    "the test left the process changed",
  );
});
