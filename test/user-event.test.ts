import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, it } from "node:test";
import { permissionKeys } from "../src/permissions.ts";
import {
  approved,
  calls,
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
  // Each renames the saved record, and then the host cannot leave its answer.
  const renamesSaved = `record.submitFields({ id: context.event.newRecord.id, type: context.scratch.recordType, values: { name: "other" } });`;
  probe(
    p,
    "renames-drains",
    eventTags("afterSubmit"),
    `${renamesSaved} for (;;) query.runSuiteQL({ query: "SELECT 1 FROM DUAL" });`,
    ["N/record", "N/query"],
  );
  probe(
    p,
    "renames-bigint",
    eventTags("afterSubmit"),
    `${renamesSaved} return 1n;`,
    ["N/record"],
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
  // One that writes its own answer, in the host's form, and never lets the host write one.
  probe(
    p,
    "forges",
    eventTags("afterSubmit"),
    `file.create({
       contents: JSON.stringify({ result: { executionContext: "SUITELET", returned: "forged" }, usage: { after: 1, before: 2 } }),
       folder: context.scratch.folderId,
       name: context.scratch.prefix + "answer.json",
     }).save();
     for (;;) query.runSuiteQL({ query: "SELECT 1 FROM DUAL" });`,
    ["N/file", "N/query"],
  );
  probe(
    p,
    "peeks",
    eventTags("beforeSubmit"),
    `const path = "/SuiteScripts/suitescript-verify/scratch/" + context.scratch.prefix + "request.json";
     try { return file.load({ id: path }).getContents(); } catch (e) { return e.name; }`,
    ["N/file"],
  );
  const broken = (slug: string, code: string) =>
    write(
      p.dir,
      `verification/probes/${slug}.js`,
      `/**\n${eventTags("afterSubmit")
        .map((tag) => ` * ${tag}\n`)
        .join("")} */\n${code}\n`,
    );
  broken(
    "badfactory",
    `define([], () => { throw new Error("broken factory"); });`,
  );
  broken("badfile", `throw new Error("broken file");\ndefine([], () => ({}));`);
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
        "User Event": { after: 970, before: 970 },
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
    // `failed` checks that nothing is left.
    for (const slug of ["renames-drains", "renames-bigint"]) {
      assert.match(failed(slug), /the User Event host gave no answer/);
      assert.equal(Object(lastAnswer(p)).scratch.cleanup.records, 1, slug);
    }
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

  it("refuses an answer that the event script did not finish", () => {
    const said = failed("forges");
    assert.match(said, /the User Event host gave no answer/);
    assert.doesNotMatch(said, /forged/);
    // The request held what marks an answer as the host's: only the record's id is left when the probe loads.
    assert.equal(ran(["peeks"]).result.returned, '{"recordId":null}');
  });

  it("runs no probe whose request it cannot take", () => {
    p.change((account) => {
      account.refusesOverwrites = true;
    });
    assert.match(
      failed("traces"),
      /its request could not be taken: FILE_IN_USE/,
    );
  });

  it("loads only the probe that runs, so one that cannot load fails alone", () => {
    for (const [slug, why] of [
      ["badfactory", /could not be loaded: Error: broken factory/],
      ["badfile", /could not be loaded: Error: broken file/],
    ] as const) {
      assert.match(failed(slug), why);
    }
    // Neither the save of another probe's record nor its deletion loads one.
    assert.equal(ran(["page"]).result, "saved");
    assert.deepEqual(p.scratch(), ["readme.txt"]);
  });

  it("fails when the probe has not loaded by the time the event ends", () => {
    p.change((account) => {
      account.loadsLate = true;
    });
    assert.match(failed("traces"), /did not finish loading within the event/);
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

  it("is said to be maybe on when cleanup cannot list the account and has no other word of it", () => {
    const p = withEvent();
    assert.equal(approved(p, "deploy", "WRITES").status, 0);
    dropEvent(p);
    rmSync(join(p.dir, "verification/sdf/src"), { recursive: true });
    rmSync(join(p.dir, "verification/sdf/applied-roles.json"));
    const before = p.account();
    const failing = { FAKE_FAIL_LIST: "object:list" };
    const maybe = new RegExp(`${deployment}\\) may still be on`);
    const dry = cli(p, ["cleanup"], failing);
    assert.equal(dry.status, 0, dry.all);
    assert.match(dry.all, maybe);
    const result = approved(p, "cleanup", "CLEANUP", failing);
    assert.equal(result.status, 1, result.all);
    assert.match(result.all, maybe);
    assert.equal(isOn(p), true);
    // Everything else is off.
    const on = Object.values(p.account().scripts)
      .flatMap(({ deployments }) => Object.entries(deployments))
      .filter(([, { deployed }]) => deployed)
      .map(([id]) => id);
    assert.deepEqual(on, [deployment]);
    // The scripts are known when only the files cannot be listed.
    p.change((account) => Object.assign(account, before));
    const files = approved(p, "cleanup", "CLEANUP", {
      FAKE_FAIL_LIST: "file:list",
    });
    assert.equal(files.status, 0, files.all);
    assert.doesNotMatch(files.all, maybe);
    assert.equal(isOn(p), false);
  });

  it("is named by doctor when another checkout deployed it, until this one knows of it", () => {
    const p = withEvent();
    const warns = /warn The User Event host's deployment \S+ may still be on/;
    assert.equal(approved(p, "deploy", "WRITES").status, 0);
    assert.doesNotMatch(cli(p, ["doctor"]).stdout, warns);
    dropEvent(p);
    rmSync(join(p.dir, "verification/sdf/src"), { recursive: true });
    rmSync(join(p.dir, "verification/sdf/applied-roles.json"));
    // A dry run of cleanup sends nothing, so it is no word of the script, whether or not it starts the record.
    const dryCleanup = () => {
      const dry = cli(p, ["cleanup"]);
      assert.equal(dry.status, 0, dry.all);
      assert.match(eventObject(p), /<isdeployed>F</);
      const record = join(p.dir, "verification/sdf/applied-roles.json");
      assert.doesNotMatch(readFileSync(record, "utf8"), /_ue/);
    };
    dryCleanup();
    assert.equal(approved(p, "deploy", "VIEW").status, 0);
    assert.equal(isOn(p), true);
    const listings = () =>
      readFileSync(join(p.dir, "lists.log"), "utf8").trim().split("\n").length;
    dryCleanup();
    const listed = listings();
    const told = cli(p, ["doctor"]).stdout;
    assert.match(told, warns);
    assert.match(told, /cleanup --approved/);
    // One listing, as before this check.
    assert.equal(listings() - listed, 1);
    assert.equal(approved(p, "cleanup", "CLEANUP").status, 0);
    assert.equal(isOn(p), false);
    assert.equal(approved(p, "deploy", "VIEW").status, 0);
    assert.equal(isOn(p), false);
    assert.doesNotMatch(cli(p, ["doctor"]).stdout, warns);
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
    probe(p, "none", eventTags(""));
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

  it("leaves a project's own registered @event tag alone, in any case and on any probe", () => {
    const env = { SUITESCRIPT_VERIFY_EXTRA_TAGS: "Event,event-id" };
    const p = project();
    probe(p, "plain", [restlet, "@event something", "@event-id 1"]);
    probe(p, "capital", [restlet, "@Event something"]);
    probe(p, "hand", ["@scriptType UserEvent", "@Event Save button"]);
    probe(p, "hand2", ["@scriptType UserEvent", "@event beforeLoad"]);
    probe(p, "ours", eventTags("beforeLoad"));
    const result = cli(p, ["deploy"], env);
    assert.equal(result.status, 0, result.all);
    assert.match(result.stdout, /Probes in the User Event host: ours\n/);
    assert.match(result.stdout, /left out, to run by hand: hand, hand2\./);
  });

  it("refuses the tag in the wrong case, but not on a probe the package does not run", () => {
    const p = project();
    probe(p, "client", ["@scriptType Client", "@Event click"]);
    const alone = cli(p, ["deploy"]);
    assert.equal(alone.status, 0, alone.all);
    probe(p, "one", ["@scriptType UserEvent", "@Event beforeLoad", "@writes"]);
    probe(p, "two", [restlet, "@Event beforeLoad"]);
    const { all, status } = cli(p, ["deploy"]);
    assert.equal(status, 1, all);
    assert.match(all, /- one: @Event must be written @event/);
    assert.match(all, /- two: @event is only for .*EXTRA_TAGS=event/);
  });

  it("leaves out a probe with no @event, which a person runs by hand, and says how to run it", () => {
    const p = project();
    probe(p, "plain", [restlet]);
    probe(p, "hand", ["@scriptType UserEvent", "@writes", "@whatever x"]);
    const how =
      /declare one @event \(beforeLoad, beforeSubmit or afterSubmit\) and @writes/;
    const result = approved(p, "deploy", "VIEW");
    assert.equal(result.status, 0, result.all);
    assert.match(result.stdout, /left out, to run by hand: hand\./);
    assert.match(result.stdout, how);
    assert.doesNotMatch(result.stdout, /hand\.js|userevent\.js/);
    assert.match(cli(p, ["run", "hand"]).stderr, how);
    const cleaned = approved(p, "cleanup", "CLEANUP");
    assert.equal(cleaned.status, 0, cleaned.all);
  });
});

describe("cleanup switches everything off whatever the tags say", () => {
  const p = project();
  probe(p, "plain", [restlet]);
  probe(p, "event", eventTags("afterSubmit"));
  const deployed = approved(p, "deploy", "WRITES");
  const asDeployed = p.account();
  const file = "verification/probes/changed.js";
  const check = () => {
    p.change((account) => Object.assign(account, asDeployed));
    assert.equal(cli(p, ["deploy"]).status, 1);
    const result = approved(p, "cleanup", "CLEANUP");
    assert.equal(result.status, 0, result.all);
    // What deploy refuses is neither uploaded nor listed in the runner.
    const { files, runner } = calls(p);
    assert.ok(files.some((name) => name.endsWith("restlet.js")));
    assert.ok(!files.some((name) => /changed|set\d/.test(name)), `${files}`);
    assert.doesNotMatch(runner.join(""), /"changed"|"set\d/);
    for (const { deployments } of Object.values(p.account().scripts)) {
      for (const [id, { deployed: on }] of Object.entries(deployments)) {
        assert.equal(on, false, id);
      }
    }
  };
  for (const [what, tags, modules] of [
    ["an unknown tag", [restlet, "@flavor x"]],
    ["a bad @param", [restlet, "@param bad"]],
    ["a bad @permission", [suitelet, "@permission NOPE VIEW"]],
    ["a bad @timeout", [suitelet, "@timeout 900"]],
    ["a module it may not import", [restlet], ["N/email"]],
    ["a bad @event", eventTags("aftersubmit")],
    ["no @writes", ["@scriptType UserEvent", "@event beforeLoad"]],
    ["a tag in the wrong case", ["@scriptType UserEvent", "@Event beforeLoad"]],
  ] as [string, string[], string[]?][]) {
    it(`with ${what}`, () => {
      assert.equal(deployed.status, 0, deployed.all);
      probe(p, "changed", tags, undefined, modules);
      check();
      rmSync(join(p.dir, file));
    });
  }

  it("with more sets of permissions than there are slots", () => {
    const keys = [...permissionKeys].slice(0, 40);
    for (const [index, key] of keys.entries()) {
      probe(p, `set${index}`, [suitelet, `@permission ${key} VIEW`]);
    }
    check();
  });
});
