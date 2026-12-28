import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, it } from "node:test";
import {
  approved,
  cli,
  type Project,
  probeSource,
  project,
  write,
} from "./fixtures/project.ts";

/**
 * `run` against a deployed copy that may not be the probe file of the project:
 * the deploy bakes a hash of each probe into the runner, every answer carries
 * it, and `run` refuses an answer about another copy.
 */
const restlet = "@scriptType Restlet";
const suitelet = "@scriptType Suitelet";
const view = "@permission LIST_CUSTJOB VIEW";

const fileOf = (p: Project, slug: string) =>
  join(p.dir, "verification", "probes", `${slug}.js`);
const pageOf = (p: Project, slug: string) =>
  join(p.dir, "docs", "verification", "results", `${slug}.md`);
const put = (p: Project, slug: string, tags: string[], run?: string) =>
  write(p.dir, `verification/probes/${slug}.js`, probeSource(tags, run));
/** Changes a probe's file after the deploy, by a comment only unless told how. */
const edit = (
  p: Project,
  slug: string,
  change = (source: string) => `${source}// edited\n`,
) =>
  writeFileSync(fileOf(p, slug), change(readFileSync(fileOf(p, slug), "utf8")));

/** What the runner answered the CLI last, whole. */
const answered = (p: Project) =>
  JSON.parse(
    p.hops().findLast(({ via }) => via === "https")?.answer.body ?? "null",
  );

const outdated = (slug: string) =>
  new RegExp(
    `Refusing to print or record the output: the deployed copy of ${slug} is not the ${slug}\\.js here.*Run suitescript-verify deploy`,
  );

describe("run compares the deployed copy with the probe file", () => {
  const p = project();
  const promise = "return { later: Promise.resolve(1) };";
  /** A probe for each way the runner, the Suitelet host and the RESTlet host answer, and the exit code of `run`. */
  const probes: [string, string[], string, number][] = [
    ["plain", [restlet], "return 'secret';", 0],
    ["throws", [restlet], "throw new Error('secret');", 0],
    ["rejects", [restlet], "return Promise.reject(new Error('secret'));", 0],
    ["waits", [restlet], "return Promise.resolve('secret');", 0],
    ["drops", [restlet], promise, 1],
    ["page", [suitelet], "return 'secret';", 0],
    ["own", [suitelet], "context.response.write({ output: 'secret' });", 0],
    ["pagedrops", [suitelet], promise, 1],
    ["hosted", [restlet, view], "return 'secret';", 0],
    ["hosteddrops", [restlet, view], promise, 1],
    ["claims", [restlet], "return { probeHash: 'ffffffffffff' };", 0],
    [
      "claimspage",
      [suitelet],
      "context.response.setHeader({ name: 'probeHash', value: 'ffffffffffff' }); context.response.write({ output: JSON.stringify({ probeHash: 'ffffffffffff' }) });",
      0,
    ],
  ];
  for (const [slug, tags, run] of probes) put(p, slug, tags, run);
  // Replaces what a script could read the hash with, or add it with, before its result is read.
  put(
    p,
    "patches",
    [restlet],
    `const { get } = Map.prototype;
     Map.prototype.get = function (key) {
       const found = get.call(this, key);
       return typeof found === "string" ? "ffffffffffff" : found;
     };
     Object.assign = () => ({ probeHash: "ffffffffffff" });
     Object.defineProperty(Object.prototype, "probeHash", { get: () => "ffffffffffff", set() {} });
     return "patched";`,
  );
  const sources = [...probes.map(([slug]) => slug), "patches"].map(
    (slug) => [slug, readFileSync(fileOf(p, slug), "utf8")] as const,
  );
  const deployed = approved(p, "deploy", "VIEW");
  beforeEach(() => {
    for (const [slug, source] of sources) {
      writeFileSync(fileOf(p, slug), source);
    }
  });

  it("deploys", () => {
    assert.equal(deployed.status, 0, deployed.all);
  });

  for (const [slug, , , status] of probes) {
    it(`takes the answer of ${slug} as deployed, and refuses it after an edit`, () => {
      const same = cli(p, ["run", slug]);
      assert.equal(same.status, status, same.all);
      assert.doesNotMatch(same.stderr, /deployed copy/);
      edit(p, slug);
      const changed = cli(p, ["run", slug]);
      assert.equal(changed.status, 1, changed.all);
      assert.match(changed.stderr, outdated(slug));
      assert.equal(changed.stdout, "");
      assert.doesNotMatch(changed.all, /secret|not awaited/);
    });
  }

  it("does not let a probe that patches the built-in objects change the hash", () => {
    const same = cli(p, ["run", "patches"]);
    assert.equal(same.status, 0, same.all);
    edit(p, "patches");
    assert.match(cli(p, ["run", "patches"]).stderr, outdated("patches"));
  });

  it("shows the runner's own refusal and a failed host call, and refuses them too after an edit", () => {
    const asDeployed = p.account();
    p.change((account) => {
      account.envType = "PRODUCTION";
    });
    const refused = cli(p, ["run", "page"]);
    p.change((account) => {
      account.envType = "SANDBOX";
      delete account.scripts.customscript_suitescript_verify_sl;
    });
    const failed = cli(p, ["run", "page"]);
    edit(p, "page");
    const changed = cli(p, ["run", "page"]);
    p.change((account) => Object.assign(account, asDeployed));
    assert.match(refused.stderr, /refused: the runner only runs in a sandbox/);
    assert.match(failed.stderr, /the Suitelet host call failed/);
    assert.match(changed.stderr, outdated("page"));
  });

  it("keeps the hash out of what it prints", () => {
    const result = cli(p, ["run", "plain"]);
    assert.deepEqual(Object.keys(JSON.parse(result.stdout)), [
      "probe",
      "result",
      "scriptType",
      "usage",
      "version",
    ]);
    // Taken with sha256sum from the file, not with the package.
    assert.equal(answered(p).probeHash, "085a2e0d75bf");
  });

  it("does not count line endings as a change", () => {
    edit(p, "plain", (source) => source.replaceAll("\n", "\r\n"));
    const result = cli(p, ["run", "plain"]);
    assert.equal(result.status, 0, result.all);
  });

  it("does not refuse a probe because another one was edited", () => {
    edit(p, "page");
    assert.equal(cli(p, ["run", "plain"]).status, 0);
  });

  it("compares nothing with the expected output and writes no draft page for another copy", () => {
    write(p.dir, "verification/probes/plain.expect.json", '"secret"');
    edit(p, "plain");
    const result = cli(p, ["run", "plain", "--draft"]);
    assert.equal(result.status, 1, result.all);
    assert.match(result.stderr, outdated("plain"));
    assert.doesNotMatch(result.all, /Matches|DRIFT|Wrote/);
    assert.equal(existsSync(pageOf(p, "plain")), false);
  });

  it("says to deploy a probe the runner does not have yet", () => {
    put(p, "added", [restlet]);
    const result = cli(p, ["run", "added"]);
    assert.equal(result.status, 1, result.all);
    assert.match(
      result.stderr,
      /the deployed runner does not have added \(unknown probe\).*Run suitescript-verify deploy/,
    );
  });
});

describe("run and a runner deployed by an older version", () => {
  const older = (body: unknown) => {
    const p = project();
    put(p, "one", [restlet]);
    p.script(undefined, { body, exact: true, status: 200 });
    return { p, result: cli(p, ["run", "one", "--draft"]) };
  };

  for (const [what, body] of [
    ["a result", { probe: "one", result: "secret", version: "2026.2" }],
    ["an error", { error: "secret" }],
    ["a response it cut", { response: { body: "secret", truncated: true } }],
    ["an answer that holds nothing", null],
  ] as const) {
    it(`refuses ${what} without a hash, and says that upgrading needs a deploy`, () => {
      const { p, result } = older(body);
      assert.equal(result.status, 1, result.all);
      assert.match(
        result.stderr,
        /Refusing to print or record the output: .*older version of suitescript-verify.*Run suitescript-verify deploy/,
      );
      assert.doesNotMatch(result.all, /secret/);
      assert.equal(existsSync(pageOf(p, "one")), false);
    });
  }

  it("still warns, with the count only, of a scratch cleanup that failed", () => {
    const { result } = older({
      result: "secret",
      scratch: { cleanup: { error: "secret", failed: 2 } },
    });
    assert.match(result.stderr, /WARNING: .*2 scratch item\(s\)/);
    assert.doesNotMatch(result.all, /secret/);
  });
});
