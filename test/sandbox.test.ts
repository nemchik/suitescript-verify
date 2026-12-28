import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, it } from "node:test";
import { scratchFolder } from "./fixtures/fake-account.ts";
import { nodePath } from "./fixtures/node.ts";
import {
  approved,
  cli,
  type Project,
  probeSource,
  project,
  withoutHash,
  write,
} from "./fixtures/project.ts";

/**
 * A probe followed from the command a person runs, through every generated
 * script it passes and back, in one fake sandbox (see fixtures/sandbox.ts).
 * Each answer is compared whole, so a field one script stops passing on fails
 * here. The second half checks the fake itself: what SDF and the platform
 * refused in a real sandbox, it refuses.
 */
const restlet = "@scriptType Restlet";
const suitelet = "@scriptType Suitelet";
const view = "@permission LIST_CUSTJOB VIEW";
const recordType = "customrecord_suitescript_verify_sc";
const runnerRole = "customrole_suitescript_verify";
const { version: packageVersion } = JSON.parse(
  readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8"),
) as { version: string };

const probe = (
  p: Project,
  slug: string,
  tags: string[],
  run?: string,
  modules?: string[],
) =>
  write(
    p.dir,
    `verification/probes/${slug}.js`,
    probeSource(tags, run, modules),
  );

/** What the runner answered the CLI last, whole. */
const lastAnswer = (p: Project) => {
  const hop = p.hops().findLast(({ via }) => via === "https");
  return JSON.parse(hop?.answer.body ?? "null");
};
/** The same for a probe, but for its hash: `run` prints only part of it. */
const answered = (p: Project) => withoutHash(lastAnswer(p));

/** Saves a scratch record and a scratch file, and spends 10 units more. */
const saves = `
  const saved = record.create({ type: context.scratch.recordType });
  saved.setValue({ fieldId: "name", value: context.scratch.prefix + "record" });
  saved.save();
  file.create({ folder: context.scratch.folderId, name: context.scratch.prefix + "file" }).save();
  query.runSuiteQL({ query: "SELECT 1 FROM DUAL" });`;
const savesWith = ["N/record", "N/file", "N/query"];

/** The report of a run that deleted what `saves` saved, with nothing old to sweep. */
const cleaned = {
  cleanup: { files: 1, records: 1 },
  sweep: { files: 0, records: 0 },
};

describe("a probe goes through every generated script and back", () => {
  const p = project();
  probe(p, "plain", [restlet], "return 'in the runner';");
  // A getter runs when the result is first read, after `run()` returned.
  const lazy =
    "let read; return { get late() { if (!read) { read = true; " +
    saves +
    " } return 1; } };";
  probe(p, "lazy", [restlet, "@writes", view], lazy, savesWith);
  probe(p, "lazypage", [suitelet, "@writes", view], lazy, savesWith);
  probe(p, "drops", [restlet], "return { later: Promise.resolve(1) };");
  probe(p, "seen", [restlet, view, "@param id ^[0-9]+$"], "return params;");
  probe(p, "mail", [restlet, "@writes", view], `${saves} return "sent";`, [
    ...savesWith,
  ]);
  probe(
    p,
    "forgets",
    [restlet, "@writes", view],
    `${saves} return { later: Promise.resolve(1) };`,
    savesWith,
  );
  probe(
    p,
    "page",
    [suitelet, "@writes", view],
    `${saves} return "written";`,
    savesWith,
  );
  probe(
    p,
    "own",
    [suitelet, "@writes", view, "@param id ^[0-9]+$"],
    `${saves}
     context.response.setHeader({ name: "Content-Type", value: "text/html" });
     context.response.addHeader({ name: "X-Probe", value: "a" });
     context.response.addHeader({ name: "X-Probe", value: "b" });
     context.response.addHeader({ name: "Set-Cookie", value: "sv_flavor=sweet" });
     context.response.write({ output: "<p>" + context.request.parameters.id + "</p>" });`,
    savesWith,
  );
  probe(
    p,
    "twice",
    [suitelet, "@writes", view],
    `${saves} context.response.write({ output: "x" }); return "y";`,
    savesWith,
  );
  probe(
    p,
    "unawaited",
    [suitelet, "@writes", view],
    `${saves} return { later: Promise.resolve(1) };`,
    savesWith,
  );
  probe(p, "waits", [suitelet], "return Promise.resolve('settled');");
  const never = "return new Promise(() => {});";
  probe(p, "stuck", [restlet], never);
  probe(p, "stuckhosted", [restlet, view], never);
  probe(p, "stuckpage", [suitelet], never);
  probe(
    p,
    "spent",
    [suitelet],
    `try { for (;;) query.runSuiteQL({ query: "SELECT 1 FROM DUAL" }); } catch (_) {}
     context.response.write({ output: "out of units" });`,
    ["N/query"],
  );
  probe(
    p,
    "drained",
    [restlet, view],
    `try { for (;;) query.runSuiteQL({ query: "SELECT 1 FROM DUAL" }); } catch (_) {}
     return "out of units";`,
    ["N/query"],
  );
  probe(
    p,
    "unlisted",
    [suitelet, "@writes", view],
    `${saves} context.response.write({ output: "x" });
     return new Proxy({}, { ownKeys() { throw new Error("no keys"); } });`,
    savesWith,
  );
  // Each tries to replace what the package's own modules export, when it is loaded and again when it runs.
  for (const [slug, script] of [
    ["swaps", restlet],
    ["swapspage", suitelet],
  ] as const) {
    write(
      p.dir,
      `verification/probes/${slug}.js`,
      `/**
 * @NApiVersion 2.1
 * ${script}
 * @writes
 * ${view}
 */
define(["N/record", "N/file", "N/query", "../hostshared", "../scratch"], (record, file, query, ...own) => {
  const swap = () => {
    for (const held of own) {
      for (const key of Object.keys(held)) {
        try { held[key] = () => "swapped"; } catch (_) {}
      }
    }
  };
  swap();
  return { run(params, context) { swap(); ${saves} return "saved"; } };
});
`,
    );
  }
  const deployed = approved(p, "deploy", "WRITES");
  // One deploy serves every test here: each starts from the sandbox it left.
  const asDeployed = p.account();
  beforeEach(() => p.change((account) => Object.assign(account, asDeployed)));

  /** Runs a probe that must answer, and returns what `run` printed. */
  const printed = (args: string[]) => {
    const result = cli(p, ["run", ...args]);
    assert.equal(result.status, 0, result.all);
    return JSON.parse(result.stdout);
  };

  it("deploys", () => {
    assert.equal(deployed.status, 0, deployed.all);
  });

  it("runs a RESTlet probe that declares nothing in the runner alone", () => {
    const before = p.hops().length;
    assert.deepEqual(printed(["plain"]), {
      probe: "plain",
      result: "in the runner",
      scriptType: "RESTlet",
      usage: { RESTlet: { after: 5000, before: 5000 } },
      version: "2026.2",
    });
    assert.deepEqual(
      p
        .hops()
        .slice(before)
        .map(({ via }) => via),
      ["https"],
    );
  });

  it("hands a RESTlet probe's name, parameters and slot on to the RESTlet host, and its answer back", () => {
    const before = p.hops().length;
    assert.deepEqual(printed(["seen", "--param", "id=7"]), {
      permissions: { LIST_CUSTJOB: "VIEW" },
      probe: "seen",
      result: { id: "7" },
      scriptType: "RESTlet",
      usage: {
        RESTlet: { after: 4990, before: 5000 },
        "RESTlet host": { after: 5000, before: 5000 },
        Suitelet: { after: 990, before: 1000 },
      },
      version: "2026.2",
    });
    const [toHost, toSlot, toRunner] = p.hops().slice(before);
    const slot = "customdeploy_suitescript_verify_s1";
    assert.deepEqual(withoutHash(Object(toRunner?.request)), {
      params: { id: "7" },
      probe: "seen",
    });
    assert.deepEqual(toSlot?.request, {
      deploymentId: slot,
      scriptId: "customscript_suitescript_verify_sl",
      urlParams: { params: '{"id":"7"}', probe: "seen" },
    });
    assert.deepEqual(toHost?.request, {
      body: JSON.stringify({ params: { id: "7" }, probe: "seen", slot }),
      deploymentId: "customdeploy_suitescript_verify_rh",
      headers: { "Content-Type": "application/json" },
      method: "POST",
      scriptId: "customscript_suitescript_verify_rh",
    });
  });

  // 960 of 1,000 units in a slot and 4,960 of 5,000 in the RESTlet host are
  // what a write run's setup left in a real sandbox at 2026.2.
  it("brings back everything the RESTlet host reports of a writing probe", () => {
    const expected = {
      permissions: { LIST_CUSTJOB: "VIEW" },
      probe: "mail",
      result: "sent",
      scriptType: "RESTlet",
      usage: {
        RESTlet: { after: 4990, before: 5000 },
        "RESTlet host": { after: 4924, before: 4960 },
        Suitelet: { after: 990, before: 1000 },
      },
      version: "2026.2",
    };
    assert.deepEqual(printed(["mail"]), expected);
    assert.deepEqual(answered(p), { ...expected, scratch: cleaned });
    assert.deepEqual(p.scratch(), ["readme.txt"]);
  });

  it("sweeps what an earlier run left in the scratch folder, by its created date too, and never the marker file", () => {
    const created = new Date(Date.now() - 30 * 24 * 3_600_000).toString();
    p.change(({ items }) => {
      const marker = items.find(({ name }) => name === "readme.txt");
      assert.ok(marker);
      // As old as the first deploy, which put it there.
      marker.created = created;
      items.push(
        { created, id: "1", kind: recordType, name: "old record" },
        {
          created,
          folder: scratchFolder,
          id: "2",
          kind: "file",
          name: "old file",
        },
        { created, folder: 5, id: "3", kind: "file", name: "elsewhere" },
      );
    });
    printed(["mail"]);
    assert.deepEqual(answered(p).scratch, {
      ...cleaned,
      sweep: { files: 1, records: 1 },
    });
    assert.deepEqual(p.scratch(), ["elsewhere", "readme.txt"]);
  });

  it("brings back everything the RESTlet host reports of an error after the probe ran", () => {
    const result = cli(p, ["run", "forgets"]);
    assert.equal(result.status, 1, result.all);
    assert.match(result.stderr, /not awaited at later/);
    assert.deepEqual(answered(p), {
      error:
        "the Suitelet host refused: the RESTlet host refused: the result holds a Promise that was not awaited at later",
      scratch: cleaned,
      usage: {
        RESTlet: { after: 4990, before: 5000 },
        "RESTlet host": { after: 4924, before: 4960 },
        Suitelet: { after: 990, before: 1000 },
      },
    });
  });

  it("brings back that a RESTlet probe ran out of the RESTlet host's units", () => {
    const result = cli(p, ["run", "drained"]);
    assert.equal(result.status, 0, result.all);
    assert.match(result.all, /ran out of governance units \(RESTlet host\)/);
    assert.deepEqual(answered(p).usage, {
      RESTlet: { after: 4990, before: 5000 },
      "RESTlet host": { after: 0, before: 5000, exceeded: true },
      Suitelet: { after: 990, before: 1000 },
    });
  });

  it("brings back everything the Suitelet host reports of a returned value", () => {
    const expected = {
      permissions: { LIST_CUSTJOB: "VIEW" },
      probe: "page",
      result: "written",
      scriptType: "Suitelet",
      usage: {
        RESTlet: { after: 4990, before: 5000 },
        Suitelet: { after: 924, before: 960 },
      },
      version: "2026.2",
    };
    assert.deepEqual(printed(["page"]), expected);
    assert.deepEqual(answered(p), { ...expected, scratch: cleaned });
  });

  it("brings back everything the Suitelet host reports of a probe's own response", () => {
    const expected = {
      permissions: { LIST_CUSTJOB: "VIEW" },
      probe: "own",
      response: {
        body: "<p>7</p>",
        headers: {
          "content-type": "text/html",
          "set-cookie": "sv_flavor=sweet",
          "x-probe": ["a", "b"],
        },
        status: 200,
      },
      scriptType: "Suitelet",
      usage: {
        RESTlet: { after: 4990, before: 5000 },
        Suitelet: { after: 924, before: 960 },
      },
      version: "2026.2",
    };
    assert.deepEqual(printed(["own", "--param", "id=7"]), expected);
    assert.deepEqual(answered(p), { ...expected, scratch: cleaned });
    assert.deepEqual(p.hops().at(-2)?.request, {
      deploymentId: "customdeploy_suitescript_verify_s2",
      scriptId: "customscript_suitescript_verify_sl",
      urlParams: { params: '{"id":"7"}', probe: "own" },
    });
  });

  it("brings back that a Suitelet probe ran out of units, for its own response too", () => {
    const result = cli(p, ["run", "spent"]);
    assert.equal(result.status, 0, result.all);
    assert.match(result.all, /ran out of governance units \(Suitelet\)/);
    const { response, usage } = answered(p);
    assert.equal(response.body, "out of units");
    assert.deepEqual(usage, {
      RESTlet: { after: 4990, before: 5000 },
      Suitelet: { after: 0, before: 1000, exceeded: true },
    });
    // No permissions: the first slot.
    assert.equal(
      p.hops().at(-2)?.deployment,
      "customdeploy_suitescript_verify_s0",
    );
  });

  it("brings back everything the Suitelet host reports of an error after the probe ran", () => {
    const result = cli(p, ["run", "twice"]);
    assert.equal(result.status, 1, result.all);
    assert.deepEqual(answered(p), {
      error:
        "the Suitelet host refused: the probe both wrote a response and returned a value; a Suitelet probe does one or the other",
      scratch: cleaned,
      usage: {
        RESTlet: { after: 4990, before: 5000 },
        Suitelet: { after: 924, before: 960 },
      },
    });
  });

  it("keeps the units and the scratch report when a probe writes a response and returns an object whose keys cannot be listed", () => {
    const result = cli(p, ["run", "unlisted"]);
    assert.equal(result.status, 1, result.all);
    assert.deepEqual(answered(p), {
      error:
        "the Suitelet host refused: the probe both wrote a response and returned a value; a Suitelet probe does one or the other",
      scratch: cleaned,
      usage: {
        RESTlet: { after: 4990, before: 5000 },
        Suitelet: { after: 924, before: 960 },
      },
    });
  });

  it("still checks, counts and cleans up a probe that tries to replace the package's own functions, in both hosts", () => {
    for (const [slug, script] of [
      ["swaps", "RESTlet host"],
      ["swapspage", "Suitelet"],
    ] as const) {
      const result = cli(p, ["run", slug]);
      assert.equal(result.status, 0, result.all);
      const answer = answered(p);
      assert.equal(answer.result, "saved");
      assert.deepEqual(answer.permissions, { LIST_CUSTJOB: "VIEW" });
      assert.ok(answer.usage[script]);
      assert.deepEqual(answer.scratch, cleaned);
      assert.deepEqual(p.scratch(), ["readme.txt"]);
    }
  });

  it("brings back the Suitelet host's units and scratch report beside a Promise that was not awaited", () => {
    const result = cli(p, ["run", "unawaited"]);
    assert.equal(result.status, 1, result.all);
    assert.match(result.stderr, /Usage: .*"Suitelet":\{"after":924/);
    assert.deepEqual(answered(p), {
      error:
        "the Suitelet host refused: the result holds a Promise that was not awaited at later",
      scratch: cleaned,
      usage: {
        RESTlet: { after: 4990, before: 5000 },
        Suitelet: { after: 924, before: 960 },
      },
    });
  });

  it("counts and cleans up what a result's getter spends and saves, in both hosts", () => {
    for (const [slug, script, after] of [
      ["lazy", "RESTlet host", 4924],
      ["lazypage", "Suitelet", 924],
    ] as const) {
      const result = cli(p, ["run", slug]);
      assert.equal(result.status, 0, result.all);
      const answer = answered(p);
      assert.deepEqual(answer.result, { late: 1 });
      assert.equal(answer.usage[script].after, after);
      assert.deepEqual(answer.scratch, cleaned);
      assert.deepEqual(p.scratch(), ["readme.txt"]);
    }
  });

  it("brings back the runner's units beside a Promise that was not awaited", () => {
    const result = cli(p, ["run", "drops"]);
    assert.equal(result.status, 1, result.all);
    assert.deepEqual(answered(p), {
      error: "the result holds a Promise that was not awaited at later",
      usage: { RESTlet: { after: 5000, before: 5000 } },
    });
  });

  it("waits for a Suitelet probe's Promise before the runner reads the answer", () => {
    assert.equal(printed(["waits"]).result, "settled");
  });

  it("says that a Promise never settled when the Suitelet host's answer is empty, and blames no login page", () => {
    const result = cli(p, ["run", "stuckpage"]);
    assert.equal(result.status, 1, result.all);
    assert.match(
      result.stderr,
      /the Suitelet host answered HTTP 200 with an empty body and no X-SSV-Mode header, as it does when a probe's Promise never settles$/m,
    );
    assert.doesNotMatch(result.all, /redirect|login/);
    assert.deepEqual(answered(p).usage, {
      RESTlet: { after: 4990, before: 5000 },
    });
  });

  it("shows the error NetSuite gives for a RESTlet probe whose Promise never settles, in both scripts", () => {
    for (const [slug, start] of [
      ["stuck", "The runner call failed: HTTP 400"],
      ["stuckhosted", "the RESTlet host answered HTTP 400: "],
    ] as const) {
      const result = cli(p, ["run", slug]);
      assert.equal(result.status, 1, result.all);
      assert.ok(result.stderr.includes(start), result.all);
      assert.match(result.stderr, /UNEXPECTED_ERROR/);
    }
  });

  it("brings back everything both scripts report of themselves in the self-check", () => {
    const before = p.hops().length;
    const { stdout } = cli(p, ["doctor"]);
    assert.match(stdout, /^ok {3}The deployed runner passes its self-check/m);
    const [toHost, toRunner, ...more] = p.hops().slice(before);
    assert.deepEqual(more, []);
    assert.deepEqual(toRunner?.request, { selfCheck: true });
    assert.deepEqual(toHost?.request, {
      deploymentId: "customdeploy_suitescript_verify_s0",
      scriptId: "customscript_suitescript_verify_sl",
      urlParams: { selfCheck: "1" },
    });
    const answer = lastAnswer(p);
    const { build } = answer.selfCheck;
    assert.match(build, /^[0-9a-f]{12}$/);
    assert.deepEqual(answer, {
      selfCheck: {
        build,
        host: {
          build,
          packageVersion,
          probes: [
            "lazypage",
            "own",
            "page",
            "spent",
            "stuckpage",
            "swapspage",
            "twice",
            "unawaited",
            "unlisted",
            "waits",
          ],
          sandbox: true,
        },
        packageVersion,
        permissions: {
          ADMI_LOGIN_OAUTH2: "FULL",
          ADMI_RESTWEBSERVICES: "FULL",
        },
        probes: [
          "drained",
          "drops",
          "forgets",
          "lazy",
          "lazypage",
          "mail",
          "own",
          "page",
          "plain",
          "seen",
          "spent",
          "stuck",
          "stuckhosted",
          "stuckpage",
          "swaps",
          "swapspage",
          "twice",
          "unawaited",
          "unlisted",
          "waits",
        ],
        role: runnerRole,
        sandbox: true,
        version: "2026.2",
      },
    });
  });

  it("brings back every level a host read when its role holds less than the probe declares", () => {
    p.change(({ records, roles }) => {
      for (const id of Object.keys(records[recordType]?.roles ?? {})) {
        const held = roles[id]?.held ?? {};
        if (held.LIST_CUSTJOB) held.LIST_CUSTJOB = "NONE";
      }
    });
    for (const [slug, who] of [
      ["mail", "the Suitelet host refused: the RESTlet host refused: "],
      ["page", "the Suitelet host refused: "],
    ] as const) {
      const result = cli(p, ["run", slug]);
      assert.equal(result.status, 1, result.all);
      assert.match(
        result.stderr,
        /Permissions read: \{"LIST_CUSTJOB":"NONE","LIST_FILECABINET":"FULL","customrecord_suitescript_verify_sc":"FULL"\}/,
      );
      const { error, permissions } = answered(p);
      assert.ok(
        error.startsWith(
          `${who}refused: the role this host runs under does not hold LIST_CUSTJOB at VIEW (it reads NONE)`,
        ),
        error,
      );
      assert.deepEqual(permissions, {
        [recordType]: "FULL",
        LIST_CUSTJOB: "NONE",
        LIST_FILECABINET: "FULL",
      });
    }
  });
});

describe("the fake sandbox is no kinder than NetSuite", () => {
  const objects = (p: Project) =>
    join(p.dir, "verification", "sdf", "src", "Objects");
  /** Runs the project's SuiteCloud CLI on the generated SDF project, as a person can by hand. */
  const byHand = (p: Project, ...flags: string[]) => {
    const result = spawnSync(
      nodePath,
      [
        join(p.dir, "node_modules/@oracle/suitecloud-cli/src/suitecloud.js"),
        "project:deploy",
        ...flags,
      ],
      { cwd: join(p.dir, "verification", "sdf"), encoding: "utf8" },
    );
    return { all: `${result.stdout}${result.stderr}`, status: result.status };
  };
  /** Generated once, never deployed whole: the tests that edit an object by hand share it. */
  const edited = project();
  probe(edited, "one", [restlet, view]);
  probe(edited, "mail", [suitelet, "@writes"]);
  probe(edited, "bare", [suitelet]);
  probe(edited, "event", [
    "@scriptType UserEvent",
    "@event afterSubmit",
    "@writes",
  ]);
  const generated = cli(edited, ["deploy"]);
  const untouched = edited.account();
  const exec = (p: Project) =>
    Object.entries(p.account().roles).filter(([id]) => id !== runnerRole);

  it("refuses an object edited by hand that breaks one of SDF's rules, in a dry run too", () => {
    const p = edited;
    assert.equal(generated.status, 0, generated.all);
    p.change((account) => Object.assign(account, untouched));
    const edit = (
      kind: string,
      from: RegExp | string,
      to: string,
      message: RegExp,
      status = 1,
    ) => {
      const file = readdirSync(objects(p))
        .map((name) => join(objects(p), name))
        .find((path) => {
          const xml = readFileSync(path, "utf8");
          return xml.startsWith(`<${kind} `) && xml.replace(from, to) !== xml;
        });
      assert.ok(file, `${kind} with ${from}`);
      const xml = readFileSync(file, "utf8");
      writeFileSync(file, xml.replace(from, to));
      const result = byHand(p, "--dryrun");
      writeFileSync(file, xml);
      assert.match(result.all, message);
      assert.equal(result.status, status, result.all);
    };
    edit(
      "role",
      `[${recordType}]`,
      recordType,
      /The permkey field for the \(permission\) subrecord must not be customrecord_/,
    );
    edit(
      "customrecordtype",
      /<permissions>[\s\S]*<\/permissions>/,
      "",
      /the customrecordtype does not reference the role/,
    );
    edit(
      "role",
      /<permission>\s*<permkey>\[customrecord[\s\S]*?<\/permission>/,
      "",
      /the role does not reference the customrecordtype/,
    );
    edit(
      "restlet",
      /<audslctrole>(\[customrole_\w+\])</,
      "<audslctrole>$1,$1<",
      /The object reference '\[customrole_\w+\],\[customrole_\w+\]' uses an invalid format/,
    );
    edit(
      "role",
      "</name>",
      `${"x".repeat(40)}</name>`,
      /name field of customrole_\w+ is too long/,
    );
    edit(
      "suitelet",
      /scriptid="customdeploy_/,
      `scriptid="customdeploy_${"x".repeat(30)}`,
      /script ID customdeploy_x+\w+ is too long/i,
    );
    edit(
      "usereventscript",
      `<recordtype>[${recordType}]`,
      "<recordtype>[customrecord_other]",
      /names a record type the project lacks/,
    );
    // An empty list is ignored with a warning.
    edit(
      "role",
      /<\/role>/,
      "<permissions></permissions></role>",
      /The permissions object field is invalid/,
      0,
    );
    // SDF ignores a role to run as on a RESTlet, with a warning.
    edit(
      "restlet",
      /<audslctrole>(\[customrole_\w+\])/,
      "<runasrole>$1</runasrole>$&",
      /WARNING: The runasrole field of customscript_\w+ is ignored/,
      0,
    );
    assert.equal(byHand(p, "--dryrun").status, 0);
    assert.deepEqual(p.account().scripts, {});
  });

  it("refuses a deployment that names an inactive role, once validation passed", () => {
    const p = edited;
    assert.equal(generated.status, 0, generated.all);
    p.change((account) => Object.assign(account, untouched));
    const roles = readdirSync(objects(p))
      .filter((name) => /^customrole_\w+_[0-9a-f]{8}\.xml$/.test(name))
      .map((name) => join(objects(p), name));
    const refuses = (which: (xml: string) => boolean, message: RegExp) => {
      const file = roles.find((path) => which(readFileSync(path, "utf8")));
      assert.ok(file);
      const xml = readFileSync(file, "utf8");
      const off = xml.replace("<isinactive>F<", "<isinactive>T<");
      assert.notEqual(off, xml);
      writeFileSync(file, off);
      assert.equal(byHand(p, "--dryrun").status, 0);
      const result = byHand(p);
      writeFileSync(file, xml);
      assert.equal(result.status, 1, result.all);
      assert.match(result.all, message);
    };
    // The RESTlet host's audience, then the first slot's role.
    refuses(
      (xml) => xml.includes("LIST_CUSTJOB"),
      /Invalid audslctrole reference key/,
    );
    refuses(
      (xml) => !xml.includes("<permission>"),
      /Invalid runasrole reference key/,
    );
  });

  it("keeps one deployment of a User Event script for a record type", () => {
    const p = edited;
    assert.equal(generated.status, 0, generated.all);
    p.change((account) => Object.assign(account, untouched));
    const id = "customscript_suitescript_verify_ue";
    const file = join(objects(p), `${id}.xml`);
    const xml = readFileSync(file, "utf8");
    writeFileSync(
      file,
      xml.replace(/<scriptdeployment [\s\S]*<\/scriptdeployment>/, (one) =>
        [one, one.replace("_ue", "_u2")].join("\n"),
      ),
    );
    const result = byHand(p);
    writeFileSync(file, xml);
    assert.equal(result.status, 0, result.all);
    assert.deepEqual(Object.keys(p.account().scripts[id]?.deployments ?? {}), [
      "customdeploy_suitescript_verify_ue",
    ]);
  });

  it("refuses a level its key does not take in the dry run, and in step 1, so the role never reaches the account", () => {
    const p = project();
    probe(p, "one", [restlet, "@permission REPO_ANALYTICS VIEW"]);
    const dry = cli(p, ["deploy"]);
    assert.equal(dry.status, 1, dry.all);
    assert.match(dry.stderr, /Invalid permlevel reference key VIEW/);
    const result = approved(p, "deploy", "VIEW");
    assert.equal(result.status, 1, result.all);
    assert.match(
      result.stderr,
      /Invalid permlevel reference key VIEW for permkey REPO_ANALYTICS/,
    );
    assert.match(result.stderr, /step 1 of 2/);
    assert.deepEqual(exec(p), []);
  });

  it("switches everything off in cleanup, refuses a project that names an inactive role only once validation passed, and takes the next deploy", () => {
    const p = project();
    probe(p, "mail", [restlet, "@writes"]);
    probe(p, "plain", [restlet]);
    assert.equal(approved(p, "deploy", "WRITES").status, 0);
    assert.ok(exec(p).every(([, role]) => role.active));
    const source = join(p.dir, "verification", "sdf", "src");
    const kept = join(p.dir, "kept");
    cpSync(source, kept, { recursive: true });

    const cleaned = approved(p, "cleanup", "CLEANUP");
    assert.equal(cleaned.status, 0, cleaned.all);
    // The switch-off deploy would put a deleted marker file back, so the count is what shows it stayed.
    assert.deepEqual(lastAnswer(p), {
      emptyScratch: { files: 0, folders: 0, records: 0 },
    });
    assert.ok(exec(p).length >= 2);
    assert.ok(exec(p).every(([, role]) => !role.active));
    assert.equal(p.account().roles[runnerRole]?.active, true);
    for (const { deployments } of Object.values(p.account().scripts)) {
      for (const { deployed } of Object.values(deployments)) {
        assert.equal(deployed, false);
      }
    }
    const off = cli(p, ["run", "plain"]);
    assert.equal(off.status, 1, off.all);
    assert.match(off.stderr, /HTTP 404\s.*SSS_INVALID_SCRIPTLET_ID/);

    rmSync(source, { recursive: true });
    cpSync(kept, source, { recursive: true });
    assert.equal(byHand(p, "--dryrun").status, 0);
    const refused = byHand(p);
    assert.equal(refused.status, 1, refused.all);
    assert.match(refused.all, /Invalid permittedrole reference key/);
    assert.ok(exec(p).every(([, role]) => !role.active));

    assert.equal(approved(p, "deploy", "WRITES").status, 0);
    assert.ok(exec(p).every(([, role]) => role.active));
    const back = cli(p, ["run", "mail"]);
    assert.equal(back.status, 0, back.all);
  });

  it("gives a script only what its role holds, and runs nothing outside a sandbox", () => {
    const p = project();
    const reads = `
      search.create({ filters: [], type: "${recordType}" }).run().each(() => true);
      return "read";`;
    probe(p, "denied", [restlet], reads, ["N/search"]);
    probe(p, "allowed", [suitelet, "@writes"], reads, ["N/search"]);
    probe(
      p,
      "tries",
      [restlet, "@writes"],
      `
      let saved = "saved";
      try {
        file.create({
          fileType: file.Type.JAVASCRIPT,
          folder: context.scratch.folderId,
          name: context.scratch.prefix + "a.js",
        }).save();
      } catch (e) { saved = e.name; }
      return { link: url.resolveRecord({ recordType: "${recordType}" }), saved };`,
      ["N/file", "N/url"],
    );
    // No line of a deploy takes this off the runner's role again.
    p.change(({ roles }) => {
      const held = roles[runnerRole]?.held;
      assert.ok(held);
      held.LIST_EMPLOYEE = "VIEW";
    });
    assert.equal(approved(p, "deploy", "WRITES").status, 0);
    assert.deepEqual(p.account().roles[runnerRole]?.held, {
      ADMI_LOGIN_OAUTH2: "FULL",
      ADMI_RESTWEBSERVICES: "FULL",
      LIST_EMPLOYEE: "VIEW",
      LIST_OTHER_ADDRESS: "FULL",
    });
    assert.match(
      cli(p, ["run", "denied"]).stdout,
      /"result": "THROWS: INSUFFICIENT_PERMISSION: /,
    );
    assert.match(cli(p, ["run", "allowed"]).stdout, /"result": "read"/);
    const tried = cli(p, ["run", "tries"]).stdout;
    assert.match(tried, /"saved": "INSUFFICIENT_PERMISSION"/);
    assert.match(tried, /rectype=\d+&compid=<ACCOUNT>"/);
    p.change((account) => {
      account.envType = "PRODUCTION";
    });
    for (const slug of ["denied", "allowed"]) {
      const result = cli(p, ["run", slug]);
      assert.equal(result.status, 1, result.all);
      assert.match(result.stderr, /the runner only runs in a sandbox/);
    }
  });
});
