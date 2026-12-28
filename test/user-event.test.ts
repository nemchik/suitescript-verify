import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, it } from "node:test";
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
 * User Event probes, from the command a person runs to the event script and
 * back, in the fake sandbox. What the fake does with an event is what a run at
 * 2026.2 showed, or says that it is not.
 */
const restlet = "@scriptType Restlet";
const suitelet = "@scriptType Suitelet";
const view = "@permission LIST_CUSTJOB VIEW";
const eventTags = (event: string, ...more: string[]) => [
  "@scriptType UserEvent",
  `@event ${event}`,
  "@writes",
  ...more,
];
const script = "customscript_suitescript_verify_ue";
const deployment = "customdeploy_suitescript_verify_ue";
const recordType = "customrecord_suitescript_verify_sc";
const runnerRole = "customrole_suitescript_verify";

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

const lastAnswer = (p: Project) =>
  withoutHash(
    JSON.parse(
      p.hops().findLast(({ via }) => via === "https")?.answer.body ?? "{}",
    ),
  );

const objects = (p: Project) =>
  join(p.dir, "verification", "sdf", "src", "Objects");
const eventObject = (p: Project) =>
  readFileSync(join(objects(p), `${script}.xml`), "utf8");
const hasEventObject = (p: Project) =>
  existsSync(join(objects(p), `${script}.xml`));
/** Whether the deployment is on in the sandbox; undefined when it is not there. */
const isOn = (p: Project) =>
  p.account().scripts[script]?.deployments[deployment]?.deployed;

/** Leaves a trace that no cleanup of a run removes: a file with a name of its own. */
const leavesTrace = `file.create({ contents: "x", folder: context.scratch.folderId, name: "trace" }).save();`;

describe("a User Event probe runs on the scratch record", () => {
  const p = project();
  const sees = `
    const { newRecord, type } = context.event;
    return { id: params.id, named: newRecord.getValue({ fieldId: "name" }).startsWith(context.scratch.prefix), type };`;
  const id = "@param id ^[0-9]+$";
  for (const event of ["beforeLoad", "beforeSubmit", "afterSubmit"]) {
    const name = event.toLowerCase();
    probe(p, name, eventTags(event, view, id), sees);
    probe(
      p,
      `${name}-throws`,
      eventTags(event),
      `file.create({ folder: context.scratch.folderId, name: context.scratch.prefix + "own" }).save();
       const e = new Error("no"); e.name = "MY_ERROR"; throw e;`,
      ["N/file"],
    );
  }
  probe(
    p,
    "renames",
    eventTags("beforeSubmit"),
    `context.event.newRecord.setValue({ fieldId: "name", value: "other" });`,
  );
  probe(p, "waits", eventTags("afterSubmit"), "return Promise.resolve(1);");
  probe(
    p,
    "rejects",
    eventTags("beforeSubmit"),
    "return Promise.reject(new Error('later'));",
  );
  probe(
    p,
    "forgets",
    eventTags("afterSubmit"),
    "return { later: Promise.resolve(1) };",
  );
  probe(
    p,
    "drains",
    eventTags("afterSubmit"),
    `for (;;) query.runSuiteQL({ query: "SELECT 1 FROM DUAL" });`,
    ["N/query"],
  );
  probe(p, "traces", eventTags("beforeSubmit"), leavesTrace, ["N/file"]);
  const saves = `
    const made = record.create({ type: context.scratch.recordType });
    made.setValue({ fieldId: "name", value: context.scratch.prefix + "event" });
    made.save();
    return "saved";`;
  probe(p, "page", [suitelet, "@writes"], saves, ["N/record"]);
  probe(p, "mail", [restlet, "@writes"], saves, ["N/record"]);
  // The request another run left, under this run's own prefix but for another event.
  probe(
    p,
    "wrongevent",
    [suitelet, "@writes"],
    `file.create({
       contents: JSON.stringify({ event: "afterSubmit", params: {}, probe: "traces", type: "create" }),
       folder: context.scratch.folderId,
       name: context.scratch.prefix + "request.json",
     }).save();${saves}`,
    ["N/file", "N/record"],
  );
  // A whole request, from a script that is not a Suitelet.
  probe(
    p,
    "othercontext",
    [restlet, "@writes"],
    `file.create({
       contents: JSON.stringify({ event: "beforeSubmit", params: {}, probe: "traces", type: "create" }),
       folder: context.scratch.folderId,
       name: context.scratch.prefix + "request.json",
     }).save();${saves}`,
    ["N/file", "N/record"],
  );
  // A role with another set of permissions, asking for a probe that is not its own.
  probe(
    p,
    "otherset",
    [suitelet, "@permission LIST_EMPLOYEE VIEW", "@writes"],
    `file.create({
       contents: JSON.stringify({ event: "beforeSubmit", params: { id: "7" }, probe: "beforesubmit", type: "create" }),
       folder: context.scratch.folderId,
       name: context.scratch.prefix + "request.json",
     }).save();${saves.replace('return "saved";', "")}
     const path = "/SuiteScripts/suitescript-verify/scratch/" + context.scratch.prefix + "answer.json";
     try { return JSON.parse(file.load({ id: path }).getContents()).error; } catch (e) { return "no event: " + e.name; }`,
    ["N/file", "N/record"],
  );
  const deployed = approved(p, "deploy", "WRITES");
  const asDeployed = p.account();
  beforeEach(() => p.change((account) => Object.assign(account, asDeployed)));

  const ran = (args: string[]) => {
    const result = cli(p, ["run", ...args]);
    assert.equal(result.status, 0, result.all);
    assert.doesNotMatch(result.all, /WARNING/);
    return JSON.parse(result.stdout);
  };
  const failed = (slug: string) => {
    const result = cli(p, ["run", slug]);
    assert.equal(result.status, 1, result.all);
    assert.deepEqual(p.scratch(), ["readme.txt"]);
    return result.stderr;
  };

  it("runs each event with its parameters, and names the execution context of the save", () => {
    assert.equal(deployed.status, 0, deployed.all);
    assert.match(
      deployed.stdout,
      /Probes in the User Event host: aftersubmit, /,
    );
    for (const [event, type, steps] of [
      ["beforeLoad", "edit", { load: "loaded", save: "saved" }],
      ["beforeSubmit", "create", { save: "saved" }],
      ["afterSubmit", "create", { save: "saved" }],
    ] as const) {
      const shown = ran([event.toLowerCase(), "--param", "id=7"]);
      assert.deepEqual(shown.result, {
        event,
        executionContext: "SUITELET",
        returned: { id: "7", named: true, type },
        ...steps,
      });
      assert.deepEqual(p.scratch(), ["readme.txt"]);
    }
  });

  it("brings back everything the scripts report", () => {
    const expected = {
      permissions: { LIST_CUSTJOB: "VIEW" },
      probe: "aftersubmit",
      result: {
        event: "afterSubmit",
        executionContext: "SUITELET",
        returned: { id: "7", named: true, type: "create" },
        save: "saved",
      },
      scriptType: "User Event",
      usage: {
        RESTlet: { after: 4990, before: 5000 },
        Suitelet: { after: 924, before: 960 },
        "User Event": { after: 990, before: 990 },
      },
      version: "2026.2",
    };
    assert.deepEqual(ran(["aftersubmit", "--param", "id=7"]), expected);
    assert.deepEqual(lastAnswer(p), {
      ...expected,
      // The request, the answer and the record.
      scratch: {
        cleanup: { files: 2, records: 1 },
        sweep: { files: 0, records: 0 },
      },
    });
  });

  it("reports a throw, which still makes the save or the load fail, and deletes what the run left", () => {
    const thrown = "THROWS: MY_ERROR: no";
    for (const [event, steps, records] of [
      ["beforeLoad", { load: thrown, save: "saved" }, 1],
      ["beforeSubmit", { save: thrown }, 0],
      // The record is there after a throw in afterSubmit.
      ["afterSubmit", { save: thrown }, 1],
    ] as const) {
      assert.deepEqual(ran([`${event.toLowerCase()}-throws`]).result, {
        event,
        executionContext: "SUITELET",
        returned: thrown,
        ...steps,
      });
      // The request, the answer and the probe's own file.
      assert.deepEqual(Object(lastAnswer(p)).scratch.cleanup, {
        files: 3,
        records,
      });
      assert.deepEqual(p.scratch(), ["readme.txt"]);
    }
  });

  it("deletes the record a probe renamed", () => {
    assert.equal(ran(["renames"]).result.save, "saved");
    assert.deepEqual(p.scratch(), ["readme.txt"]);
  });

  it("awaits a Promise, and a rejection makes the save fail", () => {
    assert.equal(ran(["waits"]).result.returned, 1);
    const { returned, save } = ran(["rejects"]).result;
    assert.equal(returned, "REJECTS: Error: later");
    assert.equal(save, "THROWS: Error: later");
  });

  it("refuses a result with a Promise that was not awaited, with the units and nothing left behind", () => {
    const said = failed("forgets");
    assert.match(said, /User Event host refused: .* not awaited at later/);
    assert.match(said, /Usage: .*"User Event":\{/);
  });

  it("fails, and says how the save ended, when no answer came back", () => {
    const why = /the User Event host gave no answer, so \w+ did not run/;
    // Out of units, the event script cannot leave its answer.
    const drained = failed("drains");
    assert.match(drained, why);
    assert.match(drained, /save: THROWS: SSS_USAGE_LIMIT_EXCEEDED/);
    p.change(({ scripts }) => {
      const found = scripts[script]?.deployments[deployment];
      assert.ok(found);
      found.deployed = false;
    });
    const off = failed("traces");
    assert.match(off, why);
    assert.match(off, /\(save: saved\)/);
  });

  it("runs no probe in a save that is not a probe run's", () => {
    // The trace shows that a run of this probe leaves one.
    ran(["traces"]);
    assert.deepEqual(p.scratch(), ["readme.txt", "trace"]);
    p.change((account) => Object.assign(account, asDeployed));
    for (const slug of ["page", "mail", "wrongevent", "othercontext"]) {
      assert.equal(ran([slug]).result, "saved");
      assert.deepEqual(p.scratch(), ["readme.txt"], slug);
    }
    // The script checks the context too, for a deployment changed by hand.
    p.change(({ scripts }) => {
      scripts[script]?.deployments[deployment]?.contexts?.push("RESTLET");
    });
    assert.equal(ran(["othercontext"]).result, "saved");
    assert.deepEqual(p.scratch(), ["readme.txt"]);
  });

  it("refuses a probe under a role that holds another set of permissions", () => {
    // No slot with this role runs an event probe, so the deployment is not for it.
    assert.equal(ran(["otherset"]).result, "no event: RCRD_DSNT_EXIST");
    p.change(({ roles, scripts }) => {
      scripts[script]?.deployments[deployment]?.audience.push(
        ...Object.keys(roles),
      );
    });
    assert.match(
      ran(["otherset"]).result,
      /^refused: the role this host runs under does not hold LIST_CUSTJOB at VIEW/,
    );
  });

  it("refuses a probe sent through the slot of a role that holds more", () => {
    p.change(({ items }) => {
      const runner = items.find(({ name }) => name === "restlet.js");
      const slotOf = (slug: string) =>
        new RegExp(`(slug: "${slug}",.*?slot: ")([^"]+)`);
      const wider = slotOf("aftersubmit").exec(runner?.text ?? "")?.[2];
      assert.ok(runner?.text && wider);
      const sent = runner.text.replace(slotOf("traces"), `$1${wider}`);
      assert.notEqual(sent, runner.text);
      runner.text = sent;
    });
    assert.match(failed("traces"), /does not match the slot/);
  });

  it("does nothing in an account that is not a sandbox", () => {
    p.change((account) => {
      account.envType = "PRODUCTION";
    });
    const before = p.account().items.length;
    assert.match(
      cli(p, ["run", "traces"]).stderr,
      /the runner only runs in a sandbox/,
    );
    assert.equal(p.account().items.length, before);
  });

  it("compares the whole result with the expected output, and names the event script on a results page", () => {
    const expect = join(p.dir, "verification/probes/waits.expect.json");
    const good = {
      event: "afterSubmit",
      executionContext: "SUITELET",
      returned: 1,
      save: "saved",
    };
    writeFileSync(expect, JSON.stringify(good));
    const draft = cli(p, ["run", "waits", "--draft"]);
    assert.equal(draft.status, 0, draft.all);
    assert.match(draft.stdout, /Matches the expected output/);
    const page = readFileSync(
      join(p.dir, "docs/verification/results/waits.md"),
      "utf8",
    );
    assert.match(page, /\*\*Method:\*\* deployed User Event script/);
    assert.match(page, /"executionContext": "SUITELET"/);
    writeFileSync(
      expect,
      JSON.stringify({ ...good, executionContext: "RESTLET" }),
    );
    const drift = cli(p, ["run", "waits"]);
    rmSync(expect);
    assert.equal(drift.status, 2, drift.all);
    assert.match(drift.stdout, /DRIFT: .* at result\.executionContext/);
  });
});

describe("the User Event deployment", () => {
  const withEvent = () => {
    const p = project();
    probe(p, "plain", [restlet]);
    probe(p, "event", eventTags("afterSubmit"));
    return p;
  };
  const dropEvent = (p: Project) =>
    rmSync(join(p.dir, "verification/probes/event.js"));

  it("is one deployment on the scratch record type, for Suitelet saves by the roles that need it", () => {
    const p = withEvent();
    const result = cli(p, ["deploy"]);
    assert.equal(result.status, 0, result.all);
    assert.match(result.stdout, /Files to upload: .*userevent\.js/);
    const xml = eventObject(p);
    assert.equal(xml.match(/<scriptdeployment /g)?.length, 1);
    assert.match(xml, new RegExp(`scriptid="${deployment}"`));
    assert.match(xml, new RegExp(`<recordtype>\\[${recordType}\\]<`));
    assert.match(xml, /<executioncontext>SUITELET</);
    assert.match(xml, /<isdeployed>T</);
    assert.match(xml, /<allroles>F</);
    assert.match(
      xml,
      new RegExp(
        `<audslctrole>\\[${runnerRole}\\]\\|\\[customrole_suitescript_verify_[0-9a-f]{8}\\]<`,
      ),
    );
    // Empty, so the event runs with the role of the script that saves.
    assert.doesNotMatch(xml, /runasrole/);
  });

  it("does not exist in a project with no User Event probe, in a deploy or in cleanup", () => {
    const p = project();
    probe(p, "plain", [restlet]);
    const result = approved(p, "deploy", "VIEW");
    assert.equal(result.status, 0, result.all);
    assert.doesNotMatch(result.stdout, /userevent\.js/);
    assert.equal(hasEventObject(p), false);
    assert.equal(approved(p, "cleanup", "CLEANUP").status, 0);
    assert.equal(hasEventObject(p), false);
    assert.equal(isOn(p), undefined);
  });

  it("is switched off by cleanup, and on again by the next deploy", () => {
    const p = withEvent();
    assert.equal(approved(p, "deploy", "WRITES").status, 0);
    assert.equal(isOn(p), true);
    const cleaned = approved(p, "cleanup", "CLEANUP");
    assert.equal(cleaned.status, 0, cleaned.all);
    assert.match(cleaned.stdout, new RegExp(`    ${deployment}\n`));
    assert.match(cleaned.stdout, /the User Event host's deployments off/);
    assert.equal(isOn(p), false);
    // It names no execution role, which are inactive by then.
    assert.match(
      eventObject(p),
      new RegExp(`<audslctrole>\\[${runnerRole}\\]<`),
    );
    assert.equal(approved(p, "deploy", "WRITES").status, 0);
    assert.equal(isOn(p), true);
  });

  it("is switched off by a deploy, or by cleanup, once no probe needs it", () => {
    const p = withEvent();
    assert.equal(approved(p, "deploy", "WRITES").status, 0);
    const before = p.account();
    dropEvent(p);
    for (const [command, word] of [
      ["deploy", "VIEW"],
      ["cleanup", "CLEANUP"],
    ] as const) {
      p.change((account) => Object.assign(account, before));
      assert.equal(isOn(p), true);
      const result = approved(p, command, word);
      assert.equal(result.status, 0, result.all);
      assert.equal(isOn(p), false, command);
    }
  });

  it("is switched off by cleanup from a checkout that never deployed it", () => {
    const p = withEvent();
    assert.equal(approved(p, "deploy", "WRITES").status, 0);
    dropEvent(p);
    rmSync(join(p.dir, "verification/sdf/src"), { recursive: true });
    rmSync(join(p.dir, "verification/sdf/applied-roles.json"));
    const result = approved(p, "cleanup", "CLEANUP");
    assert.equal(result.status, 0, result.all);
    assert.equal(isOn(p), false);
  });

  it("is switched off after a deploy that failed when it may have been applied", () => {
    const p = withEvent();
    const failed = approved(p, "deploy", "WRITES", { FAKE_FAIL_CALL: "2" });
    assert.equal(failed.status, 1, failed.all);
    dropEvent(p);
    assert.equal(approved(p, "deploy", "VIEW").status, 0);
    assert.match(eventObject(p), /<isdeployed>F</);
  });

  it("never reaches the account from a dry run whose probe is gone by the deploy", () => {
    const p = withEvent();
    assert.equal(cli(p, ["deploy"]).status, 0);
    dropEvent(p);
    assert.equal(approved(p, "deploy", "VIEW").status, 0);
    assert.equal(isOn(p), undefined);
  });

  it("does not stop a cleanup of a sandbox it was never deployed to", () => {
    const p = withEvent();
    const result = approved(p, "cleanup", "CLEANUP");
    assert.equal(result.status, 0, result.all);
    assert.equal(isOn(p), undefined);
  });
});

describe("the tags of a User Event probe", () => {
  it("must name one event and declare @writes, and @event is for no other probe", () => {
    const p = project();
    probe(p, "none", ["@scriptType UserEvent", "@writes"]);
    probe(p, "typo", eventTags("aftersubmit"));
    probe(p, "both", eventTags("beforeLoad", "@event afterSubmit"));
    probe(p, "quiet", ["@scriptType UserEvent", "@event beforeLoad"]);
    probe(p, "plain", [restlet, "@event beforeLoad"]);
    probe(p, "long", eventTags("beforeLoad", "@timeout 46"));
    const { all, status } = cli(p, ["deploy"]);
    assert.equal(status, 1, all);
    for (const problem of [
      /- none: @event "" is not an event: .* needs @event beforeLoad, @event beforeSubmit or @event afterSubmit/,
      /- typo: @event "aftersubmit" is not an event/,
      /- both: @event is declared more than once/,
      /- quiet: a User Event probe must declare @writes/,
      /- plain: @event is only for a User Event probe/,
      /- long: @timeout "46" must be .* from 1 to 45 for a User Event probe/,
    ]) {
      assert.match(all, problem);
    }
    assert.match(cli(p, ["run", "quiet"]).stderr, /must declare @writes/);
  });

  it("leaves a project's own registered @event tag alone", () => {
    const p = project();
    probe(p, "plain", [restlet, "@event something"]);
    const result = cli(p, ["deploy"], {
      SUITESCRIPT_VERIFY_EXTRA_TAGS: "event",
    });
    assert.equal(result.status, 0, result.all);
  });
});
