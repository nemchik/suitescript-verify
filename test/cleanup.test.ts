import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { permissionKeys } from "../src/permissions.ts";
import { fakeAccount, scratchFolder } from "./fixtures/fake-account.ts";
import { load } from "./fixtures/load.ts";
import {
  type Answer,
  approved,
  calls,
  cli,
  type Project,
  probeSource,
  project,
  write,
} from "./fixtures/project.ts";

/**
 * Cleanup's reserved emptying action, the inactive execution roles, the
 * footprint inventory and doctor's count line and warnings.
 */
/** Runs the command at a fake terminal that types CLEANUP. */
const approvedCleanup = (p: Project, extra: Record<string, string> = {}) =>
  approved(p, "cleanup", "CLEANUP", extra);

const token = { body: { access_token: "tok-abc" }, status: 200 };
const runnerId = "suitescript_verify";
const folder = "/SuiteScripts/suitescript-verify";
const slot = (i: number) => `customdeploy_${runnerId}_s${i}`;

describe("cleanup's emptying action", () => {
  it("is called before the deploy that switches everything off, through the scratch-only slot, and the answer is reported", () => {
    const p = project();
    assert.equal(approved(p, "deploy", "VIEW").status, 0);
    const kind = `customrecord_${runnerId}_sc`;
    p.change(({ items }) => {
      items.push(
        { id: "1", kind, name: "one" },
        { id: "2", kind, name: "two" },
        { id: "3", kind, name: "three" },
        { folder: scratchFolder, id: "4", kind: "file", name: "a.txt" },
        { id: "5", kind: "folder", name: "sub", parent: scratchFolder },
        { folder: 5, id: "6", kind: "file", name: "b.txt" },
      );
    });
    const result = approvedCleanup(p);
    assert.equal(result.status, 0, result.all);
    assert.match(
      result.stdout,
      /3 record\(s\), 2 file\(s\) and 1 folder\(s\) deleted/,
    );
    assert.deepEqual(p.scratch(), ["readme.txt"]);
    const sent = p.requests().filter((r) => !r.url.includes("/oauth2/"));
    assert.equal(sent.length, 1);
    assert.deepEqual(JSON.parse(sent[0]?.body ?? ""), { emptyScratch: true });
    // The request was already made when the deploy ran.
    assert.equal(calls(p).requestsBefore >= 2, true);
    assert.deepEqual(calls(p).args, ["project:deploy"]);
    const [toSlot, toRunner, ...more] = p.hops();
    assert.deepEqual(more, []);
    assert.deepEqual(toSlot?.request, {
      // With no writing probe, slot 0 holds no permissions and slot 1 only the scratch ones.
      deploymentId: slot(1),
      scriptId: `customscript_${runnerId}_sl`,
      urlParams: { emptyScratch: "1" },
    });
    assert.deepEqual(JSON.parse(toRunner?.answer.body ?? ""), {
      emptyScratch: { files: 2, folders: 1, records: 3 },
    });
  });

  it("is never sent in a dry run, which still lists the footprint", () => {
    const p = project();
    assert.equal(cli(p, ["cleanup"]).status, 0);
    assert.equal(p.requests().length, 0);
    assert.deepEqual(calls(p).args, ["project:deploy", "--dryrun"]);
  });

  it("warns, then still switches everything off, when the runner cannot empty the area (a runner that predates the action)", () => {
    const p = project();
    p.script(token, {
      body: { error: "unknown probe", known: [] },
      status: 200,
    });
    const result = approvedCleanup(p);
    // The exit status is the switch-off deploy's: the warning alone does not fail the command.
    assert.equal(result.status, 0, result.all);
    assert.match(
      result.stdout,
      /WARNING: Could not empty the scratch area \(.*unknown probe.*\)\. .*Scratch items may remain \(the inventory above lists what it could read\).*Switching the deployments off anyway\./s,
    );
    assert.deepEqual(calls(p).args, ["project:deploy"]);
  });

  it("warns, then switches everything off, when the emptying action reports a failure", () => {
    const p = project();
    assert.equal(approved(p, "deploy", "VIEW").status, 0);
    p.change((account) => {
      account.refusesDeletes = true;
      account.items.push({
        folder: scratchFolder,
        id: "5",
        kind: "file",
        name: "a.txt",
      });
    });
    const result = approvedCleanup(p);
    assert.equal(result.status, 0, result.all);
    assert.match(
      result.stdout,
      /WARNING: Could not empty .*file 5: RCRD_IN_USE: in use/,
    );
    assert.deepEqual(calls(p).args, ["project:deploy"]);
  });

  it("replaces an identifier in what the runner reports, and withholds a serialised record", () => {
    const host = "7654321-sb2.app.netsuite.com";
    for (const [error, shown] of [
      [
        `locked by someone@example.com at ${host}`,
        /locked by <an email address> at <a NetSuite host>/,
      ],
      [
        'cannot save {"nluser":"99901"}',
        /withheld: .*serialised NetSuite record/,
      ],
    ] as const) {
      for (const body of [{ error }, { emptyScratch: { error, failed: 1 } }]) {
        const p = project();
        p.script(token, { body, status: 200 });
        const result = approvedCleanup(p);
        assert.equal(result.status, 0, result.all);
        assert.match(result.stdout, shown);
        assert.doesNotMatch(result.all, /someone|7654321|99901/);
      }
    }
  });

  it("checks the whole of what the runner reports before cutting it", () => {
    const error = `{"custbody_made_up":"99901","memo":"${"x".repeat(2000)}","nluser":"99902"}`;
    for (const body of [{ error }, { emptyScratch: { error, failed: 1 } }]) {
      const p = project();
      p.script(token, { body, status: 200 });
      const result = approvedCleanup(p);
      assert.equal(result.status, 0, result.all);
      assert.match(result.stdout, /withheld: .*serialised NetSuite record/);
      assert.doesNotMatch(result.all, /9990|custbody_made_up/);
    }
  });

  it("exits non-zero only when the switch-off deploy itself fails", () => {
    const p = project();
    p.script(token, {
      body: { error: "unknown probe", known: [] },
      status: 200,
    });
    const result = approvedCleanup(p, { FAKE_FAIL_CALL: "1" });
    assert.equal(result.status, 1);
    assert.match(result.stdout, /WARNING: Could not empty/);
  });

  it("deletes every scratch record and file in the scratch-only slot, and refuses every other slot", () => {
    const p = project();
    write(
      p.dir,
      "verification/probes/page.js",
      probeSource(["@scriptType Suitelet"]),
    );
    write(
      p.dir,
      "verification/probes/mail.js",
      probeSource(["@scriptType Suitelet", "@permission LIST_CUSTJOB EDIT"]),
    );
    assert.equal(cli(p, ["deploy"]).status, 0);
    // A fake account: items, and fake N/file, N/record and N/search over them.
    const account = fakeAccount("4");
    const { items, modules } = account;
    const kind = `customrecord_${runnerId}_sc`;
    account.add(kind, "ssv-0000000000000000-old");
    account.add(kind, "ssv-zzzzzzzz00000000-new");
    // Named like no run's: the emptying action deletes it all the same.
    account.add(kind, "typed by hand");
    account.add("file", "readme.txt", scratchFolder);
    account.add("file", "ssv-0000000000000000-a.txt", scratchFolder);
    account.add("file", "dropped-in.csv", scratchFolder);
    const sub = account.add("folder", "a subfolder", scratchFolder);
    account.add("file", "inside.txt", Number(sub.id));
    const deeper = account.add("folder", "deeper", Number(sub.id));
    account.add("file", "deep.txt", Number(deeper.id));
    account.add("file", "ssv-elsewhere", 5);
    const scratch = load<unknown>(calls(p).scratch.join(""), ...modules);
    const runtimeAt = (deploymentId: string) => ({
      EnvType: { SANDBOX: "SANDBOX" },
      envType: "SANDBOX",
      getCurrentScript: () => ({ deploymentId, getRemainingUsage: () => 5000 }),
      getCurrentUser: () => ({ getPermission: () => 0 }),
      Permission: { FULL: 4 },
      version: "2026.2",
    });
    const ask = (deploymentId: string) => {
      const written: string[] = [];
      const response = {
        setHeader: () => undefined,
        write: ({ output }: { output: string }) => written.push(output),
      };
      const host = load<{ onRequest: (o: object) => unknown }>(
        calls(p).suitelet.join(""),
        runtimeAt(deploymentId),
        {},
        ...[{ run: () => 1 }, { run: () => 1 }],
        scratch,
      );
      host.onRequest({
        request: { parameters: { emptyScratch: "1" } },
        response,
      });
      return JSON.parse(written[0] ?? "{}");
    };
    // Slot 0 runs as no permissions; the scratch-only slot is the one the runner is told about.
    const runner = calls(p).runner.join("");
    const scratchSlot =
      /scratchDeploymentId: "([^"]+)"/.exec(runner)?.[1] ?? "";
    assert.match(scratchSlot, new RegExp(`^customdeploy_${runnerId}_s\\d$`));
    for (let i = 0; i < 10; i++) {
      if (slot(i) === scratchSlot) continue;
      const refused = ask(slot(i).toUpperCase());
      assert.match(refused.error, /only the slot of the scratch-only set/);
    }
    assert.equal(items.length, 11);
    const answer = ask(scratchSlot);
    assert.deepEqual(answer.emptyScratch, {
      files: 4,
      folders: 2,
      records: 3,
    });
    // Every record and file is gone, whatever its name, subfolders included; the marker file and a file elsewhere stay.
    assert.deepEqual(items.map((i) => i.name).sort(), [
      "readme.txt",
      "ssv-elsewhere",
    ]);
  });
});

describe("cleanup's objects", () => {
  const roles = (p: Project) =>
    calls(p).objects.filter((o) => o.startsWith("<role "));

  it("leaves every execution role inactive and the runner's role untouched, and the next deploy makes current roles active", () => {
    const p = project();
    write(
      p.dir,
      "verification/probes/mail.js",
      probeSource(["@scriptType Suitelet", "@permission LIST_CUSTJOB EDIT"]),
    );
    assert.equal(cli(p, ["deploy"]).status, 0);
    const deployed = roles(p);
    const execution = (list: string[]) =>
      list.filter((o) => o.includes("<name>ssv exec "));
    assert.ok(execution(deployed).length >= 2);
    assert.ok(
      execution(deployed).every((o) =>
        o.includes("<isinactive>F</isinactive>"),
      ),
    );
    const runnerRole = deployed.find((o) => !o.includes("<name>ssv exec "));
    assert.equal(approvedCleanup(p).status, 0);
    const cleaned = roles(p);
    assert.equal(cleaned.length, deployed.length);
    assert.ok(
      execution(cleaned).every((o) => o.includes("<isinactive>T</isinactive>")),
    );
    assert.equal(
      cleaned.find((o) => !o.includes("<name>ssv exec ")),
      runnerRole,
    );
    assert.doesNotMatch(runnerRole ?? "", /isinactive/);
    assert.match(calls(p).objects.join(""), /<isdeployed>F<\/isdeployed>/);
    assert.doesNotMatch(
      calls(p).objects.join(""),
      /<isdeployed>T<\/isdeployed>/,
    );
    // The next deploy makes the current roles active again.
    assert.equal(cli(p, ["deploy"]).status, 0);
    assert.ok(
      execution(roles(p)).every((o) =>
        o.includes("<isinactive>F</isinactive>"),
      ),
    );
  });
});

describe("cleanup with a probe that deploy refuses", () => {
  for (const [what, tag, modules] of [
    ["a module it may not import", "", ["N/email"]],
    ["an unknown tag", "@flavor x", []],
    ["a bad @permission", "@permission NOPE VIEW", []],
  ] as [string, string, string[]][]) {
    it(`switches everything off: ${what}`, () => {
      const p = project();
      const put = (tags: string[], names?: string[]) =>
        write(
          p.dir,
          "verification/probes/mail.js",
          probeSource(["@scriptType Suitelet", ...tags], undefined, names),
        );
      put(["@permission LIST_CUSTJOB VIEW"]);
      const deployed = approved(p, "deploy", "VIEW");
      assert.equal(deployed.status, 0, deployed.all);
      put(tag ? [tag] : [], modules);
      assert.match(cli(p, ["deploy"]).stderr, /Fix the probe tags/);
      const result = approvedCleanup(p);
      assert.equal(result.status, 0, result.all);
      const { files, objects } = calls(p);
      assert.ok(objects.length > 2);
      assert.doesNotMatch(objects.join(""), /<isdeployed>T</);
      assert.ok(!files.some((name) => name.endsWith("mail.js")));
      // The role it was deployed with, too.
      const execution = objects.filter((o) => o.includes("<name>ssv exec "));
      assert.ok(execution.length >= 2);
      assert.ok(execution.every((o) => o.includes("<isinactive>T<")));
    });
  }

  it("switches everything off with more sets of permissions than slots", () => {
    const p = project();
    for (const [index, key] of [...permissionKeys].slice(0, 40).entries()) {
      write(
        p.dir,
        `verification/probes/set${index}.js`,
        probeSource(["@scriptType Suitelet", `@permission ${key} VIEW`]),
      );
    }
    assert.equal(cli(p, ["deploy"]).status, 1);
    const result = approvedCleanup(p);
    assert.equal(result.status, 0, result.all);
    assert.doesNotMatch(calls(p).objects.join(""), /<isdeployed>T</);
  });
});

describe("cleanup from a checkout that has no record of the deploy", () => {
  const suitelet = "@scriptType Suitelet";
  const custom = "@permission LIST_CUSTJOB VIEW";
  const put = (p: Project, slug: string, tags: string[], names?: string[]) =>
    write(
      p.dir,
      `verification/probes/${slug}.js`,
      probeSource(tags, undefined, names),
    );
  /** A project whose probes were deployed, as a fresh checkout has it. */
  const fresh = (deployed: [string, string[]][], word = "VIEW") => {
    const p = project();
    for (const [slug, tags] of deployed) put(p, slug, tags);
    const result = approved(p, "deploy", word);
    assert.equal(result.status, 0, result.all);
    for (const name of ["src", "applied-roles.json"]) {
      rmSync(join(p.dir, "verification/sdf", name), { recursive: true });
    }
    return p;
  };
  const activeRoles = (p: Project) =>
    Object.entries(p.account().roles)
      .filter(([id, { active }]) => active && /_[0-9a-f]{8}$/.test(id))
      .map(([id]) => id);
  const isOff = (p: Project) =>
    assert.ok(
      Object.values(p.account().scripts).every(({ deployments }) =>
        Object.values(deployments).every((one) => !one.deployed),
      ),
    );

  for (const [what, tags, modules] of [
    ["a module it may not import", [suitelet, custom], ["N/email"]],
    ["@Timeout", [suitelet, custom, "@Timeout 5"]],
    ["@ScriptType", ["@ScriptType Suitelet", custom]],
    ["@Permission", [suitelet, "@Permission LIST_CUSTJOB VIEW"]],
  ] as [string, string[], string[]?][]) {
    it(`switches off the role of a probe with ${what}`, () => {
      const p = fresh([["mail", [suitelet, custom]]]);
      assert.equal(activeRoles(p).length, 3);
      put(p, "mail", tags, modules);
      const result = approvedCleanup(p);
      assert.equal(result.status, 0, result.all);
      isOff(p);
      assert.deepEqual(activeRoles(p), []);
      assert.doesNotMatch(result.all, /WARNING/);
      assert.ok(!calls(p).files.some((name) => name.endsWith("mail.js")));
      // The next deploy knows the role, and leaves it off.
      put(p, "mail", [suitelet]);
      assert.equal(approved(p, "deploy", "VIEW").status, 0);
      assert.equal(activeRoles(p).length, 2);
    });
  }

  for (const [what, tags, now] of [
    [
      "a User Event probe without its @writes",
      ["@scriptType UserEvent", "@event afterSubmit", "@writes", custom],
      ["@scriptType UserEvent", "@event afterSubmit", custom],
    ],
  ] as [string, string[], string[]][]) {
    it(`switches off the role of ${what}`, () => {
      const p = fresh(
        [["type", tags]],
        tags.includes("@writes") ? "WRITES" : "VIEW",
      );
      assert.equal(activeRoles(p).length, 3);
      put(p, "type", now);
      const result = approvedCleanup(p);
      assert.equal(result.status, 0, result.all);
      isOff(p);
      assert.deepEqual(activeRoles(p), []);
      assert.doesNotMatch(result.all, /WARNING/);
    });
  }

  it("switches off the roles of probes that declare more sets than there are slots", () => {
    const p = fresh([["mail", [suitelet, custom]]]);
    const before = Object.keys(p.account().roles);
    for (const [index, key] of [...permissionKeys].slice(0, 40).entries()) {
      put(p, `set${index}`, [suitelet, `@permission ${key} VIEW`]);
    }
    const result = approvedCleanup(p);
    assert.equal(result.status, 0, result.all);
    isOff(p);
    assert.deepEqual(activeRoles(p), []);
    // Without a role for any of the sets that were never deployed.
    assert.deepEqual(Object.keys(p.account().roles), before);
  });

  it("creates no role for a refused probe that was never deployed", () => {
    const p = fresh([["plain", [suitelet]]]);
    const before = Object.keys(p.account().roles);
    put(p, "mail", [suitelet, custom], ["N/email"]);
    assert.equal(approvedCleanup(p).status, 0);
    assert.deepEqual(Object.keys(p.account().roles), before);
  });

  it("names the role it cannot cover and the probe whose permissions it cannot read", () => {
    const p = fresh([["mail", [suitelet, custom]]]);
    put(p, "mail", [suitelet, "@permission NOPE VIEW"]);
    const dry = cli(p, ["cleanup"]);
    assert.equal(dry.status, 0, dry.all);
    const result = approvedCleanup(p);
    assert.equal(result.status, 0, result.all);
    isOff(p);
    const [left, ...more] = activeRoles(p);
    assert.deepEqual(more, []);
    for (const { all } of [dry, result]) {
      assert.match(all, new RegExp(`WARNING: .*${left}.*may still be active`));
      assert.match(all, /WARNING: .*cannot be sure of: mail\. .*Manage Roles/);
    }
  });

  it("says to leave the roles of another runner id alone", () => {
    const p = project();
    const [ours, theirs] = ["abcdefghijklmnopqrst_a", "abcdefghijklmnopqrst_b"];
    const as = (id: string) => ({ SUITESCRIPT_VERIFY_RUNNER_ID: id });
    const forget = () => {
      for (const name of ["src", "applied-roles.json"]) {
        rmSync(join(p.dir, "verification/sdf", name), { recursive: true });
      }
    };
    put(p, "mail", [suitelet, custom]);
    for (const id of [ours, theirs]) {
      const result = approved(p, "deploy", "VIEW", as(id));
      assert.equal(result.status, 0, result.all);
      forget();
    }
    const result = approvedCleanup(p, as(ours));
    assert.equal(result.status, 0, result.all);
    const others = activeRoles(p);
    assert.equal(others.length, 3);
    for (const id of others) assert.match(result.all, new RegExp(id));
    assert.match(
      result.all,
      /Tick Inactive only on a role named "ssv exec <8 characters> abcdefghijklmnopqrst_a", and leave any other role alone\./,
    );
    assert.match(result.all, /another runner id .* same 22 characters/);
  });

  it("names the probe when the account could not be listed", () => {
    const p = fresh([["mail", [suitelet, custom]]]);
    put(p, "mail", [suitelet, "@permission NOPE VIEW"]);
    const failed = approvedCleanup(p, { FAKE_FAIL_LIST: "object:list" });
    assert.equal(failed.status, 1, failed.all);
    isOff(p);
    assert.match(
      failed.all,
      /WARNING: .*may still be active.*cannot be sure of: mail\. .*Manage Roles/,
    );
  });

  it("creates no role it is not sure of when the account could not be listed", () => {
    const p = fresh([["mail", [suitelet, custom]]]);
    const before = Object.keys(p.account().roles);
    put(p, "late", [suitelet, "@permission LIST_ACCOUNT VIEW", "@Timeout 5"]);
    const failed = approvedCleanup(p, { FAKE_FAIL_LIST: "object:list" });
    assert.equal(failed.status, 1, failed.all);
    isOff(p);
    assert.deepEqual(Object.keys(p.account().roles), before);
    assert.match(failed.all, /WARNING: .*cannot be sure of: late\. /);
  });
});

describe("cleanup's inventory", () => {
  const files = (p: Project, map: Record<string, string>) =>
    write(p.dir, "files.json", JSON.stringify(map));

  it("lists the footprint in two parts, in deletion order, with stale probe files marked and each cost stated", () => {
    const p = project();
    write(
      p.dir,
      "verification/probes/page.js",
      probeSource(["@scriptType Suitelet"]),
    );
    write(
      p.dir,
      "objects.txt",
      [
        `restlet:customscript_${runnerId}_rl`,
        `suitelet:customscript_${runnerId}_sl`,
        `customrecordtype:customrecord_${runnerId}_sc`,
        "role:customrole_suitescript_verify",
        `role:customrole_${runnerId}_0123abcd`,
        "role:customrole_someone_else_0123abcd",
        "restlet:customscript_other_runner_rl",
      ].join("\n"),
    );
    files(p, {
      // file:list is recursive: the root listing holds the probes too.
      [folder]: `${folder}/restlet.js\n${folder}/suitelet.js\n${folder}/probes/page.js\n${folder}/probes/gone.js\n${folder}/scratch/readme.txt\n`,
      [`${folder}/probes`]: `${folder}/probes/page.js\n${folder}/probes/gone.js\n`,
      [`${folder}/scratch`]: `${folder}/scratch/readme.txt\n`,
    });
    const result = cli(p, ["cleanup"]);
    assert.equal(result.status, 0, result.all);
    const out = result.stdout;
    const at = (text: string) => {
      const found = out.indexOf(text);
      assert.ok(found >= 0, `${text} in\n${out}`);
      return found;
    };
    const order = [
      "Safe to delete, because the next deploy recreates it",
      "Deployments",
      slot(3),
      "Scripts",
      `customscript_${runnerId}_rl`,
      "Files",
      `${folder}/probes/gone.js  (stale probe file`,
      "Scratch record type and folder",
      `customrecord_${runnerId}_sc`,
      "Execution roles",
      `customrole_${runnerId}_0123abcd`,
      "Deleting these means setting up again",
      "the runner's role customrole_suitescript_verify",
      "certificate mappings",
      "integration record",
      "SuiteCloud Development Integration",
    ].map(at);
    assert.deepEqual(
      order,
      [...order].sort((a, b) => a - b),
    );
    assert.doesNotMatch(out, /page\.js {2}\(stale/);
    // Each probe file is listed once.
    assert.equal(out.split("/probes/gone.js").length - 1, 1, out);
    assert.equal(out.split("/probes/page.js").length - 1, 1, out);
    assert.doesNotMatch(out, /someone_else|other_runner/);
    assert.doesNotMatch(out, /customdeploy_suitescript_verify_rh/);
    // The dry run still ends in the dry-run deploy.
    assert.deepEqual(calls(p).args, ["project:deploy", "--dryrun"]);
    // The listings are the read-only ones.
    const lists = readFileSync(join(p.dir, "lists.log"), "utf8");
    assert.match(lists, /"object:list"/);
    assert.match(lists, /"file:list"/);
    assert.doesNotMatch(lists, /project:deploy/);
  });
});

describe("cleanup's inventory, root runner files", () => {
  it("marks a root runner.js stale and lists a 1.x runner under the same id", () => {
    const p = project();
    write(
      p.dir,
      "objects.txt",
      [
        `restlet:customscript_${runnerId}_rl`,
        `restlet:customscript_${runnerId}_runner`,
      ].join("\n"),
    );
    write(
      p.dir,
      "files.json",
      JSON.stringify({
        [folder]: `${folder}/restlet.js\n${folder}/runner.js\n`,
      }),
    );
    const result = cli(p, ["cleanup"]);
    assert.equal(result.status, 0, result.all);
    assert.match(result.stdout, /\/runner\.js {2}\(stale/);
    assert.doesNotMatch(result.stdout, /restlet\.js {2}\(stale/);
    assert.match(
      result.stdout,
      new RegExp(`customscript_${runnerId}_runner\\b`),
    );
  });
});

describe("SuiteCloud output carries no account identifiers", () => {
  const leaks = /Example Co|TSTDRV0000000/;
  it("scrubs the company name and account ID from a cleanup dry run and an approved cleanup", () => {
    const p = project();
    const dry = cli(p, ["cleanup"]);
    assert.equal(dry.status, 0, dry.all);
    assert.match(dry.all, /PREVIEW SUMMARY/);
    assert.match(dry.all, /Project: suitescript-verify/);
    assert.doesNotMatch(dry.all, leaks);
    const done = approvedCleanup(p);
    assert.equal(done.status, 0, done.all);
    assert.match(done.all, /DEPLOY SUMMARY/);
    assert.doesNotMatch(done.all, leaks);
  });

  it("counts no folders for a host that predates deleting them", () => {
    const p = project();
    p.script(token, {
      body: { emptyScratch: { files: 2, records: 3 } },
      status: 200,
    });
    const result = approvedCleanup(p);
    assert.match(
      result.stdout,
      /3 record\(s\), 2 file\(s\) and 0 folder\(s\) deleted/,
    );
  });
});

describe("doctor's footprint lines", () => {
  /** A project whose deployed runner passes its self-check, with SuiteQL's answers typed. */
  function healthy(suiteql: { answer: Answer; contains: string }[]) {
    const p = project();
    assert.equal(approved(p, "deploy", "VIEW").status, 0);
    p.script(undefined, undefined, suiteql);
    return p;
  }
  const answers = [
    {
      answer: {
        body: {
          items: [
            { scriptid: "CUSTOMRECORD_OPEN_ONE" },
            { scriptid: `CUSTOMRECORD_${runnerId.toUpperCase()}_SC` },
          ],
        },
        status: 200,
      },
      contains: "FROM customrecordtype",
    },
    {
      answer: {
        body: {
          items: [
            { permkey: "ADMI_LOGIN_OAUTH2" },
            { permkey: "ADMI_RESTWEBSERVICES" },
          ],
        },
        status: 200,
      },
      contains: "FROM rolepermissions",
    },
  ];

  it("counts stale probe files and inactive execution roles, and warns for each record type needing no permission, the scratch one in its own louder words", () => {
    const p = healthy(answers);
    write(
      p.dir,
      "files.json",
      JSON.stringify({
        [folder]: `${folder}/probes/gone.js\n${folder}/probes/old.js\n`,
      }),
    );
    // Two execution roles retired by an earlier deploy or cleanup, one active, and the runner's role: only the retired ones count, read from the generated folder with no account call.
    for (const [id, inactive] of [
      [`customrole_${runnerId}_0123abcd`, "T"],
      [`customrole_${runnerId}_89abcdef`, "T"],
      [`customrole_${runnerId}_ffffffff`, "F"],
    ] as const) {
      write(
        p.dir,
        `verification/sdf/src/Objects/${id}.xml`,
        `<role scriptid="${id}"><name>ssv exec</name><isinactive>${inactive}</isinactive></role>`,
      );
    }
    const result = cli(p, ["doctor"]);
    assert.match(
      result.stdout,
      /ok {3}Stale probe files: 2; inactive execution roles: 2/,
    );
    assert.equal(
      p.requests().some((r) => /FROM role(?!permissions)/.test(r.body)),
      false,
    );
    assert.match(
      result.stdout,
      /warn Custom record type customrecord_open_one needs no permission/,
    );
    assert.match(
      result.stdout,
      new RegExp(
        `warn The scratch record type customrecord_${runnerId}_sc needs no permission[^\n]*\n[^\n]*deploy again`,
      ),
    );
    assert.equal((result.stdout.match(/^warn /gm) ?? []).length, 2);
    // A warning is not a failed check.
    assert.doesNotMatch(result.stdout, /^FAIL (Custom record|Stale probe)/m);
  });

  it("says the record types could not be read, with the reason, when the SuiteQL fails, and doctor still passes", () => {
    const p = healthy([
      {
        answer: { body: { title: "boom" }, status: 500 },
        contains: "FROM customrecordtype",
      },
    ]);
    const result = cli(p, ["doctor"]);
    assert.match(result.stdout, /warn Custom record types could not be read: /);
    assert.match(
      result.stdout,
      /Stale probe files: 0; inactive execution roles: 0/,
    );
    assert.doesNotMatch(result.stdout, /^FAIL (Custom record|Stale probe)/m);
  });

  it("queries the record types by their real columns, never accesstype", () => {
    const p = healthy(answers);
    cli(p, ["doctor"]);
    const queries = p
      .requests()
      .filter((r) => r.body.includes("customrecordtype"));
    assert.equal(queries.length, 1);
    assert.match(
      queries[0]?.body ?? "",
      /nopermissionrequired = 'T' AND isinactive = 'F'/,
    );
    assert.doesNotMatch(queries[0]?.body ?? "", /accesstype/);
  });

  it("prints a refused read whole, with the SuiteQL for an administrator, and doctor still passes", () => {
    const long = `Invalid search query. Your current role does not have permission to perform this action. ${"x".repeat(400)} o:errorCode END_OF_ERROR`;
    const p = healthy([
      {
        answer: { body: { title: long }, status: 400 },
        contains: "FROM customrecordtype",
      },
    ]);
    const result = cli(p, ["doctor"]);
    assert.match(
      result.stdout,
      /Custom record types could not be read: .*END_OF_ERROR/s,
    );
    assert.match(
      result.stdout,
      /administrator runs this SuiteQL.*SELECT scriptid FROM customrecordtype WHERE nopermissionrequired = 'T' AND isinactive = 'F'/,
    );
  });

  it("does not cut a long refused-read error, even past thousands of characters", () => {
    const long = `Invalid search query. ${"x".repeat(6000)} o:errorCode END_OF_ERROR`;
    const p = healthy([
      {
        answer: { body: { title: long }, status: 400 },
        contains: "FROM customrecordtype",
      },
    ]);
    const result = cli(p, ["doctor"]);
    assert.match(
      result.stdout,
      /Custom record types could not be read: .*END_OF_ERROR/s,
    );
  });

  it("warns, naming each, when the runner's role holds keys beyond its minimal set and Other Addresses", () => {
    const rows = [
      "ADMI_LOGIN_OAUTH2",
      "ADMI_RESTWEBSERVICES",
      "LIST_OTHER_ADDRESS",
      "LIST_CUSTJOB",
      "TRAN_FIND",
    ].map((permkey) => ({ permkey }));
    const p = healthy([
      {
        answer: { body: { items: rows }, status: 200 },
        contains: "FROM rolepermissions",
      },
      ...answers,
    ]);
    const result = cli(p, ["doctor"]);
    assert.match(
      result.stdout,
      /warn The runner's role holds LIST_CUSTJOB, TRAN_FIND, beyond its minimal set/,
    );
    assert.doesNotMatch(result.stdout, /holds .*LIST_OTHER_ADDRESS/);
  });

  it("does not warn when the runner's role holds only its minimal set and Other Addresses", () => {
    const rows = [
      "ADMI_LOGIN_OAUTH2",
      "ADMI_RESTWEBSERVICES",
      "LIST_OTHER_ADDRESS",
    ].map((permkey) => ({ permkey }));
    const p = healthy([
      {
        answer: { body: { items: rows }, status: 200 },
        contains: "FROM rolepermissions",
      },
      ...answers,
    ]);
    assert.doesNotMatch(cli(p, ["doctor"]).stdout, /beyond its minimal set/);
  });

  it("says cleanup switched the runner off, not Deploy first, when it answers SSS_INVALID_SCRIPTLET_ID", () => {
    const p = project();
    assert.equal(approved(p, "deploy", "VIEW").status, 0);
    const cleaned = approvedCleanup(p);
    assert.equal(cleaned.status, 0, cleaned.all);
    const result = cli(p, ["doctor"]);
    assert.equal(result.status, 1, result.all);
    assert.match(result.stdout, /switched off by cleanup/);
    assert.doesNotMatch(result.stdout, /Deploy first/);
  });

  it("still prints the count line when the self-check fails (the runner is off after cleanup)", () => {
    const p = project();
    assert.equal(cli(p, ["deploy"]).status, 0);
    p.script(token, { body: { title: "gone" }, status: 404 });
    write(
      p.dir,
      "files.json",
      JSON.stringify({
        [folder]: `${folder}/probes/gone.js
`,
      }),
    );
    const result = cli(p, ["doctor"]);
    assert.equal(result.status, 1, result.all);
    assert.match(result.stdout, /FAIL /);
    assert.match(
      result.stdout,
      /Stale probe files: 1; inactive execution roles: \d+/,
    );
  });
});
