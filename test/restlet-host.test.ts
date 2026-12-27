import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { load } from "./fixtures/load.ts";
import {
  calls,
  cli,
  type Project,
  probeSource,
  project,
  write,
} from "./fixtures/project.ts";

/**
 * RESTlet probes that declare a permission run runner -> slot -> RESTlet host.
 * The whole chain is followed in sandbox.test.ts; here each host gets what the
 * chain never gives it: a wrong slot, a role that holds too little, an answer
 * that failed.
 */
const restlet = "@scriptType Restlet";
const gated = [restlet, "@permission LIST_CUSTJOB VIEW"];
const slot = (index: number) => `customdeploy_suitescript_verify_s${index}`;
const sandbox = {
  EnvType: { PRODUCTION: "PRODUCTION", SANDBOX: "SANDBOX" },
  envType: "SANDBOX",
  Permission: { CREATE: 2, EDIT: 3, FULL: 4, NONE: 0, VIEW: 1 },
  version: "2026.2",
};
const runtimeAt = (
  deploymentId: string,
  held: Record<string, number> = {},
) => ({
  ...sandbox,
  getCurrentScript: () => ({ deploymentId, getRemainingUsage: () => 5000 }),
  getCurrentUser: () => ({
    getPermission: ({ name }: { name: string }) => held[name] ?? 0,
    roleId: "customrole_whatever",
  }),
});

const objectOf = (p: Project, scriptId: string) =>
  calls(p).objects.find((o) => o.includes(`scriptid="${scriptId}"`)) ?? "";

describe("deploy writes the RESTlet host", () => {
  it("generates the script and deployment, listing the probes it runs, with an audience of the execution roles that call it", () => {
    const p = project();
    write(p.dir, "verification/probes/plain.js", probeSource([restlet]));
    write(p.dir, "verification/probes/seen.js", probeSource(gated));
    write(
      p.dir,
      "verification/probes/page.js",
      probeSource(["@scriptType Suitelet", "@permission LIST_EMPLOYEE VIEW"]),
    );
    const result = cli(p, ["deploy"]);
    assert.equal(result.status, 0, result.all);
    assert.match(result.stdout, /Probes in the runner: plain\n/);
    assert.match(result.stdout, /Probes in the RESTlet host: seen\n/);
    const call = calls(p);
    assert.ok(call.files.some((f) => f.endsWith("restlethost.js")));
    const xml = objectOf(p, "customscript_suitescript_verify_rh");
    assert.match(
      xml,
      /<restlet scriptid="customscript_suitescript_verify_rh">/,
    );
    assert.match(xml, /scriptid="customdeploy_suitescript_verify_rh"/);
    assert.match(xml, /<isdeployed>T<\/isdeployed>/);
    assert.doesNotMatch(xml, /<runasrole>|<allroles>T/);
    // Only the role of the slot the RESTlet probe goes through, never the Suitelet probe's or the runner's.
    const audience = /<audslctrole>([^<]*)<\/audslctrole>/.exec(xml)?.[1] ?? "";
    assert.match(audience, /^\[customrole_suitescript_verify_[0-9a-f]{8}\]$/);
    assert.doesNotMatch(audience, /^\[customrole_suitescript_verify\]$/);
    // The runner holds only RESTlet probes with no permission, and no code of a hosted probe.
    assert.doesNotMatch(call.runner.join(""), /probes\/seen/);
    assert.match(call.restletHost.join(""), /probes\/seen/);
    assert.doesNotMatch(call.restletHost.join(""), /probes\/(plain|page)/);
  });

  it("is switched off in cleanup", () => {
    const p = project();
    write(p.dir, "verification/probes/seen.js", probeSource(gated));
    assert.equal(cli(p, ["deploy"]).status, 0);
    const cleanup = cli(p, ["cleanup"]);
    assert.equal(cleanup.status, 0, cleanup.all);
    const xml = objectOf(p, "customscript_suitescript_verify_rh");
    assert.match(xml, /<isdeployed>F<\/isdeployed>/);
  });

  it("is off, with the runner's role as its audience, when no RESTlet probe declares a permission", () => {
    const p = project();
    write(p.dir, "verification/probes/plain.js", probeSource([restlet]));
    assert.equal(cli(p, ["deploy"]).status, 0);
    const xml = objectOf(p, "customscript_suitescript_verify_rh");
    assert.match(xml, /<isdeployed>F<\/isdeployed>/);
    assert.match(xml, /<audslctrole>\[customrole_suitescript_verify\]</);
  });
});

describe("the Suitelet host forwards to the RESTlet host", () => {
  type Host = { onRequest: (c: unknown) => unknown };
  const deployed = (p: Project) => {
    write(p.dir, "verification/probes/plain.js", probeSource([restlet]));
    write(
      p.dir,
      "verification/probes/seen.js",
      probeSource([...gated, "@param id ^[0-9]+$"]),
    );
    assert.equal(cli(p, ["deploy"]).status, 0);
    return calls(p).suitelet.join("");
  };
  const ask = (
    source: string,
    deploymentId: string,
    requestRestlet: (o: unknown) => unknown,
    parameters: Record<string, string>,
  ) => {
    const written: string[] = [];
    load<Host>(source, runtimeAt(deploymentId), { requestRestlet }).onRequest({
      request: { method: "GET", parameters },
      response: {
        setHeader: () => undefined,
        write: (o: { output: string }) => written.push(o.output),
      },
    });
    return JSON.parse(written.join(""));
  };
  const asked = { params: JSON.stringify({ id: "7" }), probe: "seen" };

  it("refuses a probe reached through a slot that does not run as its set, without calling the RESTlet host", () => {
    const p = project();
    let called = 0;
    const answer = ask(
      deployed(p),
      slot(0),
      () => {
        called++;
        return { body: "{}", code: 200 };
      },
      asked,
    );
    assert.match(answer.error, /does not match the slot/);
    assert.equal(called, 0);
  });

  it("passes on a long failure of the RESTlet host whole, for the CLI to check and cut", () => {
    const p = project();
    const source = deployed(p);
    const long = "x".repeat(900);
    for (const reply of [
      { body: long, code: 500 },
      { body: JSON.stringify({ error: long }), code: 200 },
    ]) {
      const answer = ask(source, slot(1), () => reply, asked);
      assert.ok(answer.error.endsWith(`: ${long}`), answer.error);
    }
  });

  it("checks parameters before calling, and reports a failed call, a bad status and a refusal, never throwing", () => {
    const p = project();
    const source = deployed(p);
    let called = 0;
    const never = () => {
      called++;
      return { body: "{}", code: 200 };
    };
    assert.match(
      ask(source, slot(1), never, { params: '{"id":"x"}', probe: "seen" })
        .error,
      /param/,
    );
    assert.equal(called, 0);
    const failing = ask(
      source,
      slot(1),
      () => {
        throw Object.assign(new Error("no luck"), { name: "SSS_X" });
      },
      asked,
    );
    assert.equal(failing.error, "the RESTlet host call failed: SSS_X: no luck");
    assert.match(
      ask(source, slot(1), () => ({ body: "oops", code: 500 }), asked).error,
      /answered HTTP 500: oops/,
    );
    assert.equal(
      ask(
        source,
        slot(1),
        () => ({
          body: JSON.stringify({ error: "unknown probe" }),
          code: 200,
        }),
        asked,
      ).error,
      "the RESTlet host refused: unknown probe",
    );
  });
});

describe("the generated RESTlet host", () => {
  type Host = { post: (b: unknown) => Record<string, unknown> };
  const deployed = (p: Project) => {
    write(
      p.dir,
      "verification/probes/seen.js",
      probeSource([...gated, "@param id ^[0-9]+$"]),
    );
    assert.equal(cli(p, ["deploy"]).status, 0);
    return calls(p).restletHost.join("");
  };
  const hostAs = (
    p: Project,
    run: (params: unknown) => unknown,
    runtime: object = runtimeAt(slot(1), { LIST_CUSTJOB: 1 }),
  ) => load<Host>(deployed(p), runtime, { run });
  const body = { params: { id: "7" }, probe: "seen", slot: slot(1) };

  it("runs the probe and proves the role with getPermission, with its usage", () => {
    const p = project();
    const host = hostAs(p, (params) => ({ got: params }));
    assert.deepEqual(host.post(body), {
      permissions: { LIST_CUSTJOB: "VIEW" },
      probe: "seen",
      result: { got: { id: "7" } },
      scriptType: "RESTlet",
      usage: { after: 5000, before: 5000 },
      version: "2026.2",
    });
  });

  it("refuses a slot that does not match the probe's set, an unknown probe, bad parameters and a non-sandbox, running nothing", () => {
    const p = project();
    let ran = 0;
    const host = hostAs(p, () => ran++);
    assert.match(
      String(host.post({ ...body, slot: slot(0) }).error),
      /does not match the slot/,
    );
    assert.match(
      String(host.post({ ...body, slot: undefined }).error),
      /does not match/,
    );
    assert.equal(host.post({ ...body, probe: "nope" }).error, "unknown probe");
    assert.match(
      String(host.post({ ...body, params: { id: "x" } }).error),
      /param/,
    );
    const prod = hostAs(p, () => ran++, {
      ...runtimeAt(slot(1)),
      envType: "PRODUCTION",
    });
    assert.match(String(prod.post(body).error), /only runs in a sandbox/);
    assert.equal(ran, 0);
  });

  it("refuses when the role it runs under does not hold the probe's set, whatever slot the request names, running nothing", () => {
    const p = project();
    let ran = 0;
    // The request names the right slot, but the role holds VIEW of nothing, or less than declared.
    for (const held of [{}, { LIST_CUSTJOB: 0 }]) {
      const host = hostAs(
        p,
        () => ran++,
        runtimeAt(slot(1), held as Record<string, number>),
      );
      const answer = host.post(body);
      assert.match(
        String(answer.error),
        /does not hold LIST_CUSTJOB at VIEW \(it reads NONE\), so it is not the probe's execution role/,
      );
      assert.deepEqual(answer.permissions, { LIST_CUSTJOB: "NONE" });
    }
    assert.equal(ran, 0);
  });

  it("reports a throw and a rejection as the result, and a lost Promise as an error, each with usage", async () => {
    const p = project();
    const throwing = hostAs(p, () => {
      throw new TypeError("boom");
    });
    assert.equal(throwing.post(body).result, "THROWS: TypeError: boom");
    const rejecting = hostAs(p, () => Promise.reject(new RangeError("late")));
    const rejected = await rejecting.post(body);
    assert.equal(rejected.result, "REJECTS: RangeError: late");
    assert.ok(rejected.usage);
    for (const [value, expected] of [
      [null, "THROWS: null"],
      [{ code: 7 }, 'THROWS: object {"code":7}'],
    ] as const) {
      const odd = hostAs(p, () => {
        throw value;
      });
      assert.equal(odd.post(body).result, expected);
    }
    const lost = hostAs(p, () => ({ later: Promise.resolve(1) }));
    const answer = lost.post(body) as Record<string, unknown>;
    assert.match(String(answer.error), /not awaited at later/);
    assert.ok(answer.usage);
  });
});

describe("a RESTlet probe with a permission has a 45-second timeout", () => {
  const withTags = (p: Project, tags: string[]) =>
    write(p.dir, "verification/probes/one.js", probeSource(tags));

  it("refuses a @timeout above 45 at run and deploy, naming the probe and the limit, before anything is sent", () => {
    const p = project();
    p.script(
      { body: { access_token: "t" }, status: 200 },
      { body: { result: {} }, status: 200 },
    );
    withTags(p, [...gated, "@timeout 46"]);
    const run = cli(p, ["run", "one"]);
    assert.equal(run.status, 1, run.all);
    assert.match(run.stderr, /one has invalid tags/);
    assert.match(run.stderr, /@timeout "46"[^\n]*1 to 45/);
    const deploy = cli(p, ["deploy"]);
    assert.equal(deploy.status, 1, deploy.all);
    assert.match(deploy.stderr, /one: @timeout "46"[^\n]*1 to 45/);
    assert.deepEqual(p.requests(), []);
  });

  it("accepts 45, while a RESTlet probe with no permission keeps its 300", () => {
    const p = project();
    p.script(
      { body: { access_token: "t" }, status: 200 },
      { body: { probe: "one", result: {}, version: "1" }, status: 200 },
    );
    withTags(p, [...gated, "@timeout 45"]);
    const first = cli(p, ["run", "one"]);
    assert.equal(first.status, 0, first.all);
    withTags(p, [restlet, "@timeout 300"]);
    const long = cli(p, ["run", "one"]);
    assert.equal(long.status, 0, long.all);
    withTags(p, [restlet, "@timeout 301"]);
    assert.match(cli(p, ["run", "one"]).stderr, /1 to 300/);
  });
});
