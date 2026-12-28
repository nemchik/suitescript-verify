import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createPrivateKey } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { before, describe, it } from "node:test";
import { moduleClasses } from "../src/modules.ts";
import { listProbes, parseProbe } from "../src/probes.ts";
import {
  graceSeconds,
  patientDispatcher,
  secondsToWait,
  timedOutMessage,
} from "../src/run.ts";
import { load, loadShared } from "./fixtures/load.ts";
import {
  type Answer,
  account,
  allCalls,
  approved,
  calls,
  cli,
  clientId,
  type Project,
  probeSource,
  project,
  tempFolder,
  withoutHash,
  write,
} from "./fixtures/project.ts";
import { fakeTerminal } from "./fixtures/terminal.ts";

const root = join(import.meta.dirname, "..");
/** The comments NetSuite appends to an HTML page, with invented values. */
const trailer = `
<!-- Host [ host-a1 ] App Version [ 2026.2.0 ] -->
<!-- COMPID [ ${account} ] EMAIL [ person@example.com ] URL [ /app/site/hosting/scriptlet.nl ] Time [ Tue Nov 17 10:00:00 PST 2026 ] -->
<!-- Not logging slowest SQL -->
`;

/** The last two calls: the roles deploy and the whole-project deploy. */
const lastTwo = (p: Project) => {
  const [first, second] = allCalls(p).slice(-2);
  assert.ok(first && second);
  return [first, second] as const;
};

const ok = (restletBody: unknown): [Answer, Answer] => [
  { body: { access_token: "tok-abc" }, status: 200 },
  { body: restletBody, status: 200 },
];

const restlet = "@scriptType Restlet";

describe("deploy builds the runner from the probes", () => {
  it("generates the SDF project with only RESTlet probes, and uploads nothing without approval", () => {
    const p = project();
    write(p.dir, "verification/probes/one.js", probeSource(restlet));
    write(
      p.dir,
      "verification/probes/two.js",
      probeSource("@scriptType Client"),
    );
    write(p.dir, "verification/probes/three.js", probeSource(""));
    const result = cli(p, ["deploy"]);
    assert.equal(result.status, 0, result.all);
    assert.match(result.stdout, /Probes in the runner: one\n/);
    const call = calls(p);
    assert.deepEqual(call.args, ["project:deploy", "--dryrun"]);
    assert.deepEqual(call.files.map((f) => f.replaceAll("\\", "/")).sort(), [
      "SuiteScripts",
      "SuiteScripts/suitescript-verify",
      "SuiteScripts/suitescript-verify/hostshared.js",
      "SuiteScripts/suitescript-verify/probes",
      "SuiteScripts/suitescript-verify/probes/one.js",
      "SuiteScripts/suitescript-verify/restlet.js",
      "SuiteScripts/suitescript-verify/restlethost.js",
      "SuiteScripts/suitescript-verify/scratch",
      "SuiteScripts/suitescript-verify/scratch.js",
      "SuiteScripts/suitescript-verify/scratch/readme.txt",
      "SuiteScripts/suitescript-verify/suitelet.js",
    ]);
    assert.match(call.objects.join(""), /<isdeployed>T<\/isdeployed>/);
    const runner = call.runner.join("");
    assert.match(runner, /"\.\/probes\/one"/);
    assert.doesNotMatch(runner, /two|three/);
  });

  it("gives the runner a fixed probe list and no way to run code from a request", () => {
    const p = project();
    write(p.dir, "verification/probes/one.js", probeSource(restlet));
    cli(p, ["deploy"]);
    const runner = calls(p).runner.join("");
    assert.doesNotMatch(runner, /\beval\b|new Function|require\(/);
    assert.match(runner, /probes\.get\(name\)/);
    assert.match(runner, /EnvType\.SANDBOX/);
  });

  it("refuses an approved deploy without a terminal, before touching anything", () => {
    const p = project();
    const result = cli(p, ["deploy", "--approved"]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /needs the user at a terminal/);
    assert.equal(existsSync(join(p.dir, "calls.json")), false);
  });

  it("deploys for real once the person types VIEW at the terminal, when no probe writes", () => {
    const p = project();
    write(p.dir, "verification/probes/one.js", probeSource(restlet));
    const result = cli(
      p,
      ["deploy", "--approved"],
      fakeTerminal(["VIEW"], p.env),
    );
    assert.equal(result.status, 0, result.all);
    assert.match(
      result.stdout,
      /This deploys to the sandbox, with no writing probes\. Type VIEW to continue: /,
    );
    const call = calls(p);
    assert.deepEqual(call.args, ["project:deploy"]);
    assert.match(call.objects.join(""), /<isdeployed>T<\/isdeployed>/);
  });

  describe("one approval, two SDF deploys", () => {
    const writing = `${restlet}
 * @writes
 * @permission LIST_CUSTJOB VIEW`;
    const approved = (
      p: Project,
      env: Record<string, string> = {},
      word = "WRITES",
    ) =>
      cli(p, ["deploy", "--approved"], {
        ...fakeTerminal([word], p.env),
        ...env,
      });
    const roleFiles = (files: string[]) =>
      files.filter((f) => f.startsWith("customrole_"));

    it("runs the roles first and the whole project second, behind one typed word", () => {
      const p = project();
      write(p.dir, "verification/probes/one.js", probeSource(writing));
      const result = approved(p);
      assert.equal(result.status, 0, result.all);
      assert.equal(result.stdout.match(/Type WRITES to continue/g)?.length, 1);
      const [first, second] = lastTwo(p);
      assert.equal(allCalls(p).length, 2);
      assert.deepEqual(first.args, ["project:deploy"]);
      assert.deepEqual(second.args, ["project:deploy"]);
      assert.ok(second.objectFiles.some((f) => f.startsWith("customscript_")));
      assert.ok(second.objectFiles.some((f) => f.startsWith("customrecord_")));
      assert.ok(second.files.length > 0);
      assert.match(result.stdout, /step 1 of 2[\s\S]*step 2 of 2/);
    });

    it("gives the first deploy only the runner's role and the current execution roles, active, without the scratch permission", () => {
      const p = project();
      write(p.dir, "verification/probes/one.js", probeSource(writing));
      approved(p);
      const [first, second] = lastTwo(p);
      assert.deepEqual(first.files, []);
      const roles = roleFiles(first.objectFiles);
      assert.equal(first.objectFiles.length, roles.length);
      assert.equal(roles.length, roleFiles(second.objectFiles).length);
      assert.ok(roles.length >= 2);
      const xml = first.objects.join("");
      assert.doesNotMatch(xml, /customrecord_/);
      assert.doesNotMatch(xml, /<isinactive>T<\/isinactive>/);
      assert.match(xml, /<isinactive>F<\/isinactive>/);
      assert.match(second.objects.join(""), /<permittedrole>/);
    });

    it("leaves out a retired role in the first deploy and writes it inactive in the second", () => {
      const p = project();
      write(p.dir, "verification/probes/one.js", probeSource(writing));
      approved(p);
      write(p.dir, "verification/probes/one.js", probeSource(restlet));
      assert.equal(approved(p, {}, "VIEW").status, 0);
      const [first, second] = lastTwo(p);
      assert.ok(
        roleFiles(second.objectFiles).length >
          roleFiles(first.objectFiles).length,
      );
      assert.match(second.objects.join(""), /<isinactive>T<\/isinactive>/);
      assert.doesNotMatch(
        first.objects.join(""),
        /<isinactive>T<\/isinactive>/,
      );
    });

    it("still retires a role after a deploy that failed in step 1", () => {
      const p = project();
      write(p.dir, "verification/probes/one.js", probeSource(writing));
      assert.equal(approved(p).status, 0);
      write(p.dir, "verification/probes/one.js", probeSource(restlet));
      const failed = approved(p, { FAKE_FAIL_CALL: "3" }, "VIEW");
      assert.notEqual(failed.status, 0);
      assert.equal(approved(p, {}, "VIEW").status, 0);
      const [first, second] = lastTwo(p);
      const inactive = /<isinactive>T<\/isinactive>/;
      assert.doesNotMatch(first.objects.join(""), inactive);
      assert.match(second.objects.join(""), inactive);
    });

    /** The execution role ids in a call's objects that hold `permkey`. */
    const rolesHolding = (objects: string[], permkey: string) =>
      objects
        .filter((o) => o.includes("<name>ssv exec ") && o.includes(permkey))
        .map((o) => /<role scriptid="([^"]+)">/.exec(o)?.[1] ?? "");

    it("drops a role whose first deploy failed instead of writing it inactive on the next deploy (#140)", () => {
      const p = project();
      write(p.dir, "verification/probes/one.js", probeSource(writing));
      assert.notEqual(approved(p, { FAKE_FAIL_CALL: "1" }).status, 0);
      const [failed] = allCalls(p);
      const never = rolesHolding(failed?.objects ?? [], "LIST_CUSTJOB");
      assert.equal(never.length, 1);
      write(p.dir, "verification/probes/one.js", probeSource(restlet));
      const result = approved(p, {}, "VIEW");
      assert.equal(result.status, 0, result.all);
      for (const call of lastTwo(p)) {
        assert.equal(
          call.objectFiles.some((f) => f === `${never[0]}.xml`),
          false,
        );
        assert.doesNotMatch(
          call.objects.join(""),
          /<isinactive>T<\/isinactive>/,
        );
      }
    });

    it("does not count a dry run as applied: a role only a dry run wrote is dropped, not retired", () => {
      const p = project();
      write(p.dir, "verification/probes/one.js", probeSource(writing));
      assert.equal(cli(p, ["deploy"]).status, 0);
      const dry = rolesHolding(
        allCalls(p).at(-1)?.objects ?? [],
        "LIST_CUSTJOB",
      );
      assert.equal(dry.length, 1);
      write(p.dir, "verification/probes/one.js", probeSource(restlet));
      assert.equal(approved(p, {}, "VIEW").status, 0);
      const [, second] = lastTwo(p);
      assert.equal(
        second.objectFiles.some((f) => f === `${dry[0]}.xml`),
        false,
      );
    });

    it("still retires the roles an earlier version left in the folder, which kept no record of what it applied", () => {
      const p = project();
      write(p.dir, "verification/probes/one.js", probeSource(writing));
      assert.equal(approved(p).status, 0);
      const [, deployed] = lastTwo(p);
      const old = rolesHolding(deployed.objects, "LIST_CUSTJOB");
      assert.equal(old.length, 1);
      rmSync(join(p.dir, "verification", "sdf", "applied-roles.json"));
      write(p.dir, "verification/probes/one.js", probeSource(restlet));
      assert.equal(approved(p, {}, "VIEW").status, 0);
      const [, second] = lastTwo(p);
      const retired = second.objects.find((o) =>
        o.includes(`<role scriptid="${old[0]}">`),
      );
      assert.match(retired ?? "", /<isinactive>T<\/isinactive>/);
    });

    it("warns about a record that is not JSON, leaves it unchanged and takes the roles in the folder as applied", () => {
      const p = project();
      write(p.dir, "verification/probes/one.js", probeSource(writing));
      assert.equal(approved(p).status, 0);
      const [, deployed] = lastTwo(p);
      const old = rolesHolding(deployed.objects, "LIST_CUSTJOB");
      assert.equal(old.length, 1);
      const record = join(p.dir, "verification", "sdf", "applied-roles.json");
      writeFileSync(record, "{not json");
      write(p.dir, "verification/probes/one.js", probeSource(restlet));
      const result = approved(p, {}, "VIEW");
      assert.equal(result.status, 0, result.all);
      assert.match(result.all, /applied-roles\.json is not a record/);
      assert.equal(readFileSync(record, "utf8"), "{not json");
      const [, second] = lastTwo(p);
      const retired = second.objects.find((o) =>
        o.includes(`<role scriptid="${old[0]}">`),
      );
      assert.match(retired ?? "", /<isinactive>T<\/isinactive>/);
    });

    it("stops before the second deploy when the first fails, exits non-zero and names the step", () => {
      const p = project();
      write(p.dir, "verification/probes/one.js", probeSource(writing));
      const result = approved(p, { FAKE_FAIL_CALL: "1" });
      assert.notEqual(result.status, 0);
      assert.equal(allCalls(p).length, 1);
      assert.match(result.stderr, /step 1 of 2 \(the execution roles\) failed/);
      assert.match(result.stderr, /run deploy --approved again/);
    });

    it("names step 2 when the second deploy fails, and converges when run again", () => {
      const p = project();
      write(p.dir, "verification/probes/one.js", probeSource(writing));
      const result = approved(p, { FAKE_FAIL_CALL: "2" });
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /step 2 of 2 \(the whole project\) failed/);
      assert.equal(approved(p).status, 0);
      assert.equal(allCalls(p).length, 4);
    });

    it("dry-runs only the whole project, and says the approved deploy runs two steps", () => {
      const p = project();
      write(p.dir, "verification/probes/one.js", probeSource(writing));
      const result = cli(p, ["deploy"]);
      assert.equal(result.status, 0, result.all);
      const [only, ...more] = allCalls(p);
      assert.deepEqual(more, []);
      assert.deepEqual(only?.args, ["project:deploy", "--dryrun"]);
      assert.match(result.stdout, /approved deploy runs two SDF deploys/);
      // It holds every role step 1 of the approved deploy writes.
      assert.equal(approved(p).status, 0);
      const [first, second] = lastTwo(p);
      assert.deepEqual(
        roleFiles(only?.objectFiles ?? []),
        roleFiles(first.objectFiles),
      );
      assert.deepEqual(only?.objects, second.objects);
    });

    it("says nothing was deployed when the dry run fails", () => {
      const p = project();
      write(p.dir, "verification/probes/one.js", probeSource(writing));
      const result = cli(p, ["deploy"], { FAKE_FAIL_CALL: "1" });
      assert.equal(result.status, 1, result.all);
      assert.match(result.stderr, /dry run failed\. Nothing was deployed/);
      assert.doesNotMatch(result.all, /is applied/);
    });

    it("restores the current roles, slots and record type in two deploys after a cleanup", () => {
      const p = project();
      write(p.dir, "verification/probes/one.js", probeSource(writing));
      assert.equal(approved(p).status, 0);
      const [, deployed] = lastTwo(p);
      assert.equal(cli(p, ["cleanup"]).status, 0);
      const [, cleaned] = lastTwo(p);
      assert.equal(
        cleaned.objectFiles.some((f) => f.startsWith("customrecord_")),
        false,
      );
      const before = allCalls(p).length;
      assert.equal(approved(p).status, 0);
      const calls2 = allCalls(p).slice(before);
      assert.equal(calls2.length, 2);
      const [first, second] = calls2;
      assert.ok(first && second);
      assert.deepEqual(first.args, ["project:deploy"]);
      assert.deepEqual(second.args, ["project:deploy"]);
      for (const xml of [first.objects.join(""), second.objects.join("")]) {
        assert.doesNotMatch(xml, /<isinactive>T<\/isinactive>/);
      }
      assert.doesNotMatch(first.objects.join(""), /customrecord_/);
      assert.deepEqual(
        second.objects.slice().sort(),
        deployed.objects.slice().sort(),
      );
      const record = second.objects.find((o) =>
        o.startsWith("<customrecordtype"),
      );
      assert.match(record ?? "", /<permittedrole>/);
      assert.match(
        second.objects.join(""),
        /<runasrole>\[customrole_suitescript_verify_[0-9a-f]{8}\]/,
      );
    });
  });

  for (const typed of ["view", "yes", "CLEANUP", "DEPLOY", ""]) {
    it(`deploys nothing when the person types ${JSON.stringify(typed)} instead of VIEW`, () => {
      const p = project();
      const result = cli(
        p,
        ["deploy", "--approved"],
        fakeTerminal([typed], p.env),
      );
      assert.equal(result.status, 1);
      assert.match(result.stderr, /Not confirmed\. Nothing was changed\./);
      assert.equal(existsSync(join(p.dir, "calls.json")), false);
    });
  }

  it("deploys nothing when the terminal closes before an answer", () => {
    const p = project();
    const result = cli(p, ["deploy", "--approved"], fakeTerminal([], p.env));
    assert.notEqual(result.status, 0);
    assert.equal(existsSync(join(p.dir, "calls.json")), false);
  });
});

describe("cleanup", () => {
  it("dry-runs the deployment switched off", () => {
    const p = project();
    const result = cli(p, ["cleanup"]);
    assert.equal(result.status, 0, result.all);
    const call = calls(p);
    assert.deepEqual(call.args, ["project:deploy", "--dryrun"]);
    assert.match(call.objects.join(""), /<isdeployed>F<\/isdeployed>/);
  });

  it("refuses an approved cleanup without a terminal", () => {
    const p = project();
    const result = cli(p, ["cleanup", "--approved"]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /needs the user at a terminal/);
    assert.equal(existsSync(join(p.dir, "calls.json")), false);
  });

  it("turns the deployment off for real once the person types CLEANUP at the terminal", () => {
    const p = project();
    // The reserved emptying action answers before the deploy.
    p.script(
      { body: { access_token: "t" }, status: 200 },
      { body: { emptyScratch: { files: 0, records: 0 } }, status: 200 },
    );
    const result = cli(
      p,
      ["cleanup", "--approved"],
      fakeTerminal(["CLEANUP"], p.env),
    );
    assert.equal(result.status, 0, result.all);
    assert.match(
      result.stdout,
      /This empties the scratch area, then turns the runner's, the Suitelet host's, the RESTlet host's and the User Event host's deployments off and the execution roles inactive\. Type CLEANUP to continue: /,
    );
    const call = calls(p);
    assert.deepEqual(call.args, ["project:deploy"]);
    assert.match(call.objects.join(""), /<isdeployed>F<\/isdeployed>/);
  });

  for (const typed of ["cleanup", "yes", "DEPLOY", ""]) {
    it(`changes nothing when the person types ${JSON.stringify(typed)} instead of CLEANUP`, () => {
      const p = project();
      const result = cli(
        p,
        ["cleanup", "--approved"],
        fakeTerminal([typed], p.env),
      );
      assert.equal(result.status, 1);
      assert.match(result.stderr, /Not confirmed\. Nothing was changed\./);
      assert.equal(existsSync(join(p.dir, "calls.json")), false);
    });
  }
});

describe("sandbox only", () => {
  const commands = [["deploy"], ["cleanup"], ["setup-ci"], ["run", "one"]];
  for (const bad of ["1234567", "1234567_RP", "TSTDRV1234567", "1234567_SB"]) {
    for (const command of commands) {
      it(`refuses ${command[0]} for account "${bad}" and reaches nothing`, () => {
        const p = project();
        write(p.dir, "verification/probes/one.js", probeSource(restlet));
        p.script(...ok({ result: {}, version: "1" }));
        const result = cli(p, command, { SUITESCRIPT_VERIFY_ACCOUNT: bad });
        assert.equal(result.status, 1);
        assert.match(result.stderr, /not a sandbox account/);
        assert.equal(existsSync(join(p.dir, "calls.json")), false);
        assert.deepEqual(p.requests(), []);
      });
    }
  }

  it("refuses when settings are missing, naming them", () => {
    const p = project();
    const result = cli(p, ["deploy"], { SUITESCRIPT_VERIFY_CLIENT_ID: "" });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /SUITESCRIPT_VERIFY_CLIENT_ID/);
  });
});

describe("the SuiteCloud license", () => {
  it("is never set for the SuiteCloud CLI, by any command that calls it", () => {
    for (const command of [["deploy"], ["cleanup"], ["setup-ci"]]) {
      const p = project();
      const result = cli(p, command);
      assert.equal(result.status, 0, result.all);
      assert.equal(calls(p).license, null, command[0]);
    }
  });

  it("is never assigned anywhere in the source or templates", () => {
    const files = readdirSync(root, { encoding: "utf8", recursive: true })
      .map((f) => f.replaceAll("\\", "/"))
      .filter(
        (f) => /^(src|templates)\//.test(f) && /\.(ts|js|xml|json)$/.test(f),
      );
    assert.ok(files.length > 5);
    for (const file of files) {
      assert.doesNotMatch(
        readFileSync(join(root, file), "utf8"),
        /SUITECLOUD_CLI_ACCEPT_LICENSE["'`\]]?\s*[:=\]]/,
        file,
      );
    }
  });
});

describe("setup-ci", () => {
  it("registers the SDF login through the project's CLI", () => {
    const p = project();
    const result = cli(p, ["setup-ci"]);
    assert.equal(result.status, 0, result.all);
    const args = calls(p).args;
    assert.equal(args[0], "account:setup:ci");
    assert.ok(args.includes("cert-sdf-id"));
    assert.ok(!args.includes("cert-runner-id"));
  });

  const ci = (p: Project) =>
    cli(p, ["setup-ci"], { SUITESCRIPT_VERIFY_PASSKEY: "ci-passkey-5555" });

  it("lists the names the pipeline must supply, never a value", () => {
    const p = project();
    const result = ci(p);
    assert.equal(result.status, 0, result.all);
    for (const name of [
      "SUITESCRIPT_VERIFY_ACCOUNT",
      "SUITESCRIPT_VERIFY_CLIENT_ID",
      "SUITESCRIPT_VERIFY_CERTIFICATE_ID",
      "SUITESCRIPT_VERIFY_PRIVATE_KEY_PATH",
      "SUITESCRIPT_VERIFY_SDF_CERTIFICATE_ID",
      "SUITESCRIPT_VERIFY_SDF_PRIVATE_KEY_PATH",
      "SUITESCRIPT_VERIFY_PASSKEY",
    ]) {
      assert.match(result.stdout, new RegExp(name));
    }
    for (const value of [
      "ci-passkey-5555",
      "cert-sdf-id",
      "cert-runner-id",
      p.env.SUITESCRIPT_VERIFY_ACCOUNT ?? "never",
      p.env.SUITESCRIPT_VERIFY_CLIENT_ID ?? "never",
    ]) {
      assert.equal(result.all.includes(value), false, value);
    }
  });

  it("leaves the license to the person and sets no variable for it", () => {
    const p = project();
    const result = ci(p);
    assert.match(result.stdout, /accept .*license.* yourself/i);
    assert.equal(calls(p).license, null);
  });

  it("writes no credential or license variable and no file", () => {
    const p = project();
    const before = readdirSync(p.dir, {
      encoding: "utf8",
      recursive: true,
    }).sort();
    const result = ci(p);
    assert.equal(result.status, 0, result.all);
    assert.equal(existsSync(join(p.dir, "verification", ".env.local")), false);
    assert.equal(existsSync(join(p.dir, "verification", ".env")), false);
    const after = readdirSync(p.dir, {
      encoding: "utf8",
      recursive: true,
    }).sort();
    const added = after.filter((f) => !before.includes(f));
    assert.deepEqual(
      added.filter((f) => !f.startsWith("calls.")),
      [],
    );
  });

  it("hands the CLI the passkey through the environment, not the arguments", () => {
    const p = project();
    ci(p);
    assert.equal(calls(p).args.join(" ").includes("ci-passkey-5555"), false);
  });

  it("prints no list when the CLI fails", () => {
    const p = project();
    const result = cli(p, ["setup-ci"], {
      SUITESCRIPT_VERIFY_ACCOUNT: "123_RP",
    });
    assert.equal(result.status, 1);
    assert.doesNotMatch(result.stdout, /pipeline/);
  });
});

describe("passkey and env", () => {
  const local = (p: Project) =>
    readFileSync(join(p.dir, "verification", ".env.local"), "utf8");

  it("generates a passkey into .env.local and never prints it", () => {
    const p = project();
    const result = cli(p, ["passkey"]);
    assert.equal(result.status, 0, result.all);
    const key = /SUITESCRIPT_VERIFY_PASSKEY=([A-Za-z0-9]+)/.exec(local(p))?.[1];
    assert.match(key ?? "", /^[A-Za-z0-9]{32,100}$/);
    assert.equal(result.all.includes(key ?? "never"), false);
  });

  it("keeps an existing passkey unless told to overwrite it", () => {
    const p = project();
    cli(p, ["passkey"]);
    const first = local(p);
    const kept = cli(p, ["passkey"]);
    assert.match(kept.stdout, /Kept the existing SUITESCRIPT_VERIFY_PASSKEY/);
    assert.equal(local(p), first);
    cli(p, ["passkey", "--overwrite"]);
    assert.notEqual(local(p), first);
  });

  it("saves a known setting, refuses an unknown one and the passkey, and never echoes values", () => {
    const p = project();
    const secret = "very-secret-client-9999";
    const saved = cli(p, [
      "env",
      "set",
      `SUITESCRIPT_VERIFY_CLIENT_ID=${secret}`,
    ]);
    assert.equal(saved.status, 0, saved.all);
    assert.match(local(p), new RegExp(`CLIENT_ID=${secret}`));
    assert.equal(saved.all.includes(secret), false);
    assert.equal(cli(p, ["env", "set", "NOPE=1"]).status, 1);
    assert.match(
      cli(p, ["env", "set", "SUITESCRIPT_VERIFY_PASSKEY=x"]).stderr,
      /passkey/,
    );
  });

  it("keeps a different existing value without a terminal", () => {
    const p = project();
    cli(p, ["env", "set", "SUITESCRIPT_VERIFY_DOMAIN=one"]);
    const result = cli(p, ["env", "set", "SUITESCRIPT_VERIFY_DOMAIN=two"]);
    assert.match(result.stdout, /Kept the existing/);
    assert.match(local(p), /DOMAIN=one/);
    cli(p, ["env", "set", "SUITESCRIPT_VERIFY_DOMAIN=two", "--overwrite"]);
    assert.match(local(p), /DOMAIN=two/);
  });
});

describe("certificate", () => {
  const hasOpenssl =
    spawnSync("openssl", ["version"]).status === 0 ||
    existsSync("C:\\Program Files\\Git\\usr\\bin\\openssl.exe");

  it("refuses a key folder inside the project", () => {
    const p = project();
    const result = cli(p, ["certificate", "--keys-dir", join(p.dir, "keys")]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /outside the project/);
  });

  it("generates an EC runner pair and an RSA-4096 SDF pair outside the project, and saves only paths", {
    skip: !hasOpenssl,
  }, () => {
    const p = project();
    const keys = tempFolder();
    const result = cli(p, ["certificate", "--keys-dir", keys]);
    assert.equal(result.status, 0, result.all);
    const runner = createPrivateKey(
      readFileSync(join(keys, "runner-private.pem")),
    );
    assert.equal(runner.asymmetricKeyDetails?.namedCurve, "prime256v1");
    const sdf = createPrivateKey(readFileSync(join(keys, "sdf-private.pem")));
    assert.equal(sdf.asymmetricKeyDetails?.modulusLength, 4096);
    const env = readFileSync(join(p.dir, "verification", ".env.local"), "utf8");
    assert.match(env, /PRIVATE_KEY_PATH=/);
    assert.doesNotMatch(env, /BEGIN/);
    assert.equal(result.all.includes("BEGIN"), false);
  });
});

describe("run", () => {
  const withProbe = (p: Project, tags = restlet, slug = "one") =>
    write(p.dir, `verification/probes/${slug}.js`, probeSource(tags));

  it("runs a RESTlet probe by name through the sandbox and prints the result", () => {
    const p = project();
    withProbe(p);
    assert.equal(approved(p, "deploy", "VIEW").status, 0);
    const result = cli(p, ["run", "one"]);
    assert.equal(result.status, 0, result.all);
    assert.match(result.stdout, /"ok": true/);
    const [token, call] = p.requests();
    assert.match(token?.url ?? "", /^https:\/\/1234567-sb1\.suitetalk\./);
    assert.match(token?.body ?? "", /client_assertion=/);
    assert.match(call?.url ?? "", /^https:\/\/1234567-sb1\.restlets\./);
    assert.deepEqual(withoutHash(JSON.parse(call?.body ?? "{}")), {
      probe: "one",
    });
  });

  it("prints and drafts the output with every object's keys sorted, so it can be copied as the expectation", () => {
    const p = project();
    withProbe(p);
    p.script(
      ...ok({
        // Parsed from text, so Biome's sorted-keys action cannot sort it.
        result: JSON.parse(
          '{"z": 1, "a": [{"y": 1, "b": 2}], "m": {"k": 1, "c": 2}}',
        ),
        version: "2026.2",
      }),
    );
    const result = cli(p, ["run", "one", "--draft"]);
    assert.equal(result.status, 0, result.all);
    const sorted = `{
  "a": [
    {
      "b": 2,
      "y": 1
    }
  ],
  "m": {
    "c": 2,
    "k": 1
  },
  "z": 1
}`;
    assert.ok(
      result.stdout.includes(`"result": ${sorted.replaceAll("\n", "\n  ")}`),
      result.stdout,
    );
    assert.ok(
      result.stdout.indexOf('"result"') < result.stdout.indexOf('"version"'),
    );
    const draft = readFileSync(
      join(p.dir, "docs", "verification", "results", "one.md"),
      "utf8",
    );
    assert.ok(draft.includes(sorted), draft);
  });

  it("calls the default runner, and the one named by SUITESCRIPT_VERIFY_RUNNER_ID", () => {
    const p = project();
    withProbe(p);
    p.script(...ok({ probe: "one", result: {}, version: "1" }));
    assert.equal(cli(p, ["run", "one"]).status, 0);
    assert.match(
      p.requests()[1]?.url ?? "",
      /script=customscript_suitescript_verify_rl&deploy=customdeploy_suitescript_verify_rl$/,
    );
    write(
      p.dir,
      "verification/.env",
      "SUITESCRIPT_VERIFY_RUNNER_ID=my_project\n",
    );
    p.script(...ok({ probe: "one", result: {}, version: "1" }));
    assert.equal(cli(p, ["run", "one"]).status, 0);
    assert.match(
      p.requests().at(-1)?.url ?? "",
      /script=customscript_my_project_rl&deploy=customdeploy_my_project_rl$/,
    );
  });

  it("runs a probe from a project nested in a subfolder, with --dir .", () => {
    const p = project();
    const tools = join(p.dir, "tools");
    write(tools, "probes/one.js", probeSource(restlet));
    mkdirSync(join(tools, "docs", "verification", "results"), {
      recursive: true,
    });
    p.script(...ok({ probe: "one", result: { ok: true }, version: "2026.2" }));
    const result = cli(p, ["run", "one", "--dir", "."], {}, tools);
    assert.equal(result.status, 0, result.all);
    assert.match(result.stdout, /"ok": true/);
    assert.match(
      p.requests()[1]?.url ?? "",
      /^https:\/\/1234567-sb1\.restlets\./,
    );
  });

  it("takes only a probe name from the fixed list, never code", () => {
    const p = project();
    withProbe(p);
    p.script(...ok({ result: {}, version: "1" }));
    for (const name of ["missing", "../one", "one.js", "1+1"]) {
      const result = cli(p, ["run", name]);
      assert.equal(result.status, 1, name);
      assert.match(result.stderr, /Unknown probe/);
    }
    assert.deepEqual(p.requests(), []);
  });

  it("refuses a probe of a script type that no host runs", () => {
    const p = project();
    withProbe(p, "@scriptType Client", "client");
    withProbe(p, "", "undeclared");
    p.script(...ok({ result: {}, version: "1" }));
    const client = cli(p, ["run", "client"]).stderr;
    assert.match(client, /RESTlet, Suitelet and User Event probes/);
    assert.doesNotMatch(client, /docs\/verification/);
    assert.match(cli(p, ["run", "undeclared"]).stderr, /undeclared/);
    assert.deepEqual(p.requests(), []);
  });

  it("scrubs the account and client ids from the output", () => {
    const p = project();
    withProbe(p);
    p.script(
      ...ok({
        result: { echoed: `${account} and ${clientId}` },
        version: "2026.2",
      }),
    );
    const result = cli(p, ["run", "one"]);
    assert.equal(result.status, 0, result.all);
    assert.match(result.stdout, /<ACCOUNT> and <CLIENT-ID>/);
    assert.equal(result.stdout.includes(account), false);
    assert.equal(result.stdout.includes(clientId), false);
  });

  it("refuses to print or record output that still looks like an identifier", () => {
    const p = project();
    withProbe(p);
    p.script(
      ...ok({ result: { who: "someone@example.com" }, version: "2026.2" }),
    );
    const result = cli(p, ["run", "one", "--draft"]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Refusing to print or record/);
    assert.equal(result.stdout.includes("someone@"), false);
    assert.equal(
      existsSync(join(p.dir, "docs", "verification", "results", "one.md")),
      false,
    );
  });

  describe("a serialised record in the output", () => {
    /** A record as its setters return it, with invented values. */
    const record = {
      fields: {
        _eml_nkey_: `${account}~99901~99902~N`,
        custbody_made_up: "T",
        nlrole: "99902",
        nluser: "99901",
      },
      id: "99903",
      isDynamic: false,
      type: "journalentry",
    };
    const json = JSON.stringify(record);
    const leaks = /9990\d|custbody_made_up/;
    const refused = (p: Project, args = ["run", "one", "--draft"]) => {
      const result = cli(p, args);
      assert.equal(result.status, 1, result.all);
      assert.match(result.stderr, /serialised NetSuite record/);
      assert.match(result.stderr, /Return plain values/);
      assert.doesNotMatch(result.all, leaks);
      assert.deepEqual(
        readdirSync(join(p.dir, "docs/verification/results")),
        [],
      );
    };

    for (const [form, answer] of Object.entries<object>({
      "a string holding escaped JSON": {
        result: JSON.stringify({ inner: json }),
      },
      "an error's message": { error: `THROWS: Error: cannot save ${json}` },
      "JSON URL-encoded twice": {
        result: encodeURIComponent(encodeURIComponent(json)),
      },
      "the record itself": { result: { line: record } },
    })) {
      it(`refuses ${form}, saying what to return and not what it held`, () => {
        const p = project();
        withProbe(p);
        p.script(...ok({ ...answer, version: "2026.2" }));
        refused(p);
      });
    }

    it("refuses one in a Suitelet probe's own response", () => {
      const p = project();
      withProbe(p, "@scriptType Suitelet", "page");
      p.script(
        ...ok({
          response: { body: json, headers: {}, status: 200 },
          scriptType: "Suitelet",
          version: "2026.2",
        }),
      );
      refused(p, ["run", "page", "--draft"]);
    });

    it("withholds one in the body of a failed call, wherever the shown part is cut", () => {
      for (const padding of [0, 470]) {
        const p = project();
        withProbe(p);
        const [token] = ok({});
        p.script(token, {
          body: { error: `${" ".repeat(padding)}${json}` },
          status: 400,
        });
        const result = cli(p, ["run", "one"]);
        assert.equal(result.status, 1, result.all);
        assert.match(result.stderr, /The runner call failed: HTTP 400/);
        assert.match(result.stderr, /Return plain values/);
        assert.doesNotMatch(result.all, leaks);
      }
    });

    it("refuses before comparing, even when a saved expectation holds the same record", () => {
      const p = project();
      withProbe(p);
      write(p.dir, "verification/probes/one.expect.json", json);
      p.script(...ok({ result: record, version: "2026.2" }));
      refused(p, ["run", "one"]);
    });

    it("prints a custom field id and an NLUserError, and drafts a probe whose source names the marker fields", () => {
      const p = project();
      write(
        p.dir,
        "verification/probes/one.js",
        probeSource(restlet).replace(
          "return { ok: true };",
          '/* nluser: 0 */ return ["nlrole", "_eml_nkey_"].length;',
        ),
      );
      const result = { custom: "custbody_made_up", name: "NLUserError" };
      p.script(...ok({ result, version: "2026.2" }));
      const run = cli(p, ["run", "one", "--draft"]);
      assert.equal(run.status, 0, run.all);
      assert.match(run.stdout, /"custom": "custbody_made_up"/);
      assert.match(run.stdout, /"name": "NLUserError"/);
      assert.match(run.stdout, /Wrote the draft/);
    });

    it("still refuses a draft whose probe source holds an identifier", () => {
      const p = project();
      write(
        p.dir,
        "verification/probes/one.js",
        probeSource(restlet).replace("A probe.", "Ask someone@example.com."),
      );
      p.script(...ok({ result: { ok: true }, version: "2026.2" }));
      const run = cli(p, ["run", "one", "--draft"]);
      assert.equal(run.status, 1, run.all);
      assert.match(run.stderr, /Refusing to write .*an email address/);
      assert.deepEqual(
        readdirSync(join(p.dir, "docs/verification/results")),
        [],
      );
    });
  });

  describe("an identifier right after a JSON escape", () => {
    // JSON.stringify writes the first as \n and the second as \u0001.
    for (const [form, before] of [
      ["a letter escape", "\n"],
      ["a \\u escape", "\u0001"],
    ] as const) {
      for (const [label, value] of [
        ["an account number", "7654321_SB2"],
        ["an account number", "TSTDRV7654321"],
        ["a JWT", `eyJ${"a".repeat(12)}.${"b".repeat(12)}.${"c".repeat(12)}`],
        ["a long hex token", "0123456789abcdef".repeat(3)],
      ] as const) {
        const start = value.slice(0, 7);
        it(`is refused in output and replaced in a failed call: ${start} after ${form}`, () => {
          const p = project();
          withProbe(p);
          const text = `a${before}${value}`;
          p.script(...ok({ result: text, version: "2026.2" }));
          const run = cli(p, ["run", "one", "--draft"]);
          assert.equal(run.status, 1, run.all);
          assert.ok(run.stderr.includes(`it contains ${label}.`), run.stderr);
          assert.equal(run.all.includes(value), false);
          assert.deepEqual(
            readdirSync(join(p.dir, "docs/verification/results")),
            [],
          );

          p.script(ok({})[0], { body: { error: text }, status: 400 });
          const failed = cli(p, ["run", "one"]);
          assert.equal(failed.status, 1, failed.all);
          assert.ok(failed.stderr.includes(`<${label}>`), failed.stderr);
          assert.equal(failed.all.includes(value), false);
        });
      }
    }
  });

  describe("an account number with something other than a space beside it", () => {
    const glued = [
      "acct7654321_SB2",
      "x_7654321-sb2_y",
      "%5F7654321_SB2%5F",
      "a%5f7654321_RP",
      "?q=%207654321_SB2",
      "7654321%5FSB2",
      "7654321%255fsb2",
      "7654321%2DRP1",
      String.raw`7654321\u005fSB2`,
      "7654321_SB2suffix",
      "x_TSTDRV7654321_y",
      "%5FTSTDRV7654321",
    ];
    it("is refused in output and replaced in a failed call", () => {
      const p = project();
      withProbe(p);
      const token = ok({})[0];
      // One failed call shows every form; output is refused whole, so each form runs alone.
      p.script(token, { body: { error: glued.join(" ") }, status: 400 });
      const failed = cli(p, ["run", "one"]);
      assert.equal(failed.status, 1, failed.all);
      assert.equal(
        failed.stderr.match(/<an account number>/g)?.length,
        glued.length,
        failed.stderr,
      );
      assert.equal(failed.all.includes("7654321"), false, failed.stderr);
      for (const form of glued) {
        p.script(...ok({ result: form, version: "2026.2" }));
        const run = cli(p, ["run", "one"]);
        assert.equal(run.status, 1, form);
        assert.match(run.stderr, /it contains an account number\./, form);
        assert.equal(run.all.includes("7654321"), false, form);
      }
    });

    it("is not seen in a date, a file name or a plain number", () => {
      const p = project();
      withProbe(p);
      const result = [
        "report_20261227_rpt.csv",
        "export20261227-sbom.json",
        "item_12345_rpm",
        "po12345-sb",
        "custbody_acme_10000",
        "%2020261227_final",
        "7654321",
      ];
      p.script(...ok({ result, version: "2026.2" }));
      const run = cli(p, ["run", "one"]);
      assert.equal(run.status, 0, run.all);
      for (const text of result) assert.ok(run.stdout.includes(text), text);
    });
  });

  it("checks a long text in linear time, whatever it repeats", () => {
    const p = project();
    withProbe(p);
    // A check that rescans the rest of the text from each repeat needs minutes for the first one; a linear one, milliseconds.
    const result = [
      "-eyJ",
      "eyJaaaaaaaaaa..",
      "a.",
      "a@",
      "a.netsuite.co",
      "12345%25",
      String.raw`\nabcdef`,
      "-----BEGIN ",
    ].map((repeated) => repeated.repeat(100_000));
    p.script(...ok({ result, version: "2026.2" }));
    const run = cli(p, ["run", "one"], {}, p.dir, 45_000);
    assert.equal(run.status, 0, run.stderr.slice(0, 500) || "timed out");
  });

  it("does not take an ordinary dotted name for a JWT", () => {
    const p = project();
    withProbe(p);
    const result = [
      "__proto__.constructor.prototype",
      "keyJournalEntries.something_else.x",
      "N/record.someLongMethodName.call",
    ];
    p.script(...ok({ result, version: "2026.2" }));
    const run = cli(p, ["run", "one"]);
    assert.equal(run.status, 0, run.all);
    for (const text of result) assert.ok(run.stdout.includes(text), text);
  });

  describe("an identifier in a failed call's message", () => {
    /** Identifiers the configuration does not name, with invented values. */
    const others = {
      "a JWT": `eyJ${"a".repeat(12)}.${"b".repeat(12)}.${"c".repeat(12)}`,
      "a long hex token": "0123456789abcdef".repeat(3),
      "a NetSuite host": "7654321-sb2.app.netsuite.com",
      "a PEM block":
        "-----BEGIN PRIVATE KEY----- c2VjcmV0 -----END PRIVATE KEY-----",
      "an account number": "7654321_SB2",
      "an email address": "someone@7654321.netsuite.com",
    };
    const text = `Start ${Object.values(others).join(" then ")} end`;
    const shown = `Start ${Object.keys(others)
      .map((label) => `<${label}>`)
      .join(" then ")} end`;

    it("is replaced in the runner's answer, and the rest stays readable", () => {
      const p = project();
      withProbe(p);
      p.script(ok({})[0], { body: { error: text }, status: 400 });
      const result = cli(p, ["run", "one"]);
      assert.equal(result.status, 1, result.all);
      assert.ok(result.stderr.includes(shown), result.stderr);
      assert.doesNotMatch(result.all, /someone|765432|c2Vj|cccc|0123/);
    });

    it("is replaced before the message is cut to length", () => {
      const p = project();
      withProbe(p);
      const [token] = ok({});
      const error = `${" ".repeat(470)}${others["a long hex token"]}`;
      p.script(token, { body: { error }, status: 400 });
      const result = cli(p, ["run", "one"]);
      assert.equal(result.status, 1, result.all);
      assert.doesNotMatch(result.all, /0123/);
    });

    it("is replaced in a refused token request", () => {
      const p = project();
      withProbe(p);
      p.script(
        {
          body: { error: "invalid_client", error_description: text },
          status: 401,
        },
        { body: {}, status: 200 },
      );
      const result = cli(p, ["run", "one"]);
      assert.equal(result.status, 1, result.all);
      assert.ok(result.stderr.includes(`invalid_client ${shown}`));
      assert.doesNotMatch(result.all, /someone|765432|c2Vj|cccc|0123/);
    });
  });

  it("scrubs a failed call too", () => {
    const p = project();
    withProbe(p);
    p.script(
      {
        body: { error: "invalid_client", error_description: account },
        status: 401,
      },
      { body: {}, status: 200 },
    );
    const result = cli(p, ["run", "one"]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /HTTP 401 invalid_client <ACCOUNT>/);
    assert.equal(result.all.includes(account), false);
  });

  it("reports the runner's own refusal", () => {
    const p = project();
    withProbe(p);
    p.script(...ok({ error: "refused: the runner only runs in a sandbox" }));
    const result = cli(p, ["run", "one"]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /The runner reported an error: refused/);
  });

  const usage = (before: number, after: number) => ({
    RESTlet: { after, before },
  });

  it("prints usage with the result", () => {
    const p = project();
    withProbe(p);
    p.script(
      ...ok({
        result: { ok: true },
        usage: usage(5000, 4990),
        version: "2026.2",
      }),
    );
    const result = cli(p, ["run", "one"]);
    assert.equal(result.status, 0, result.all);
    const printed = JSON.parse(result.stdout.split(/\r?\n\r?\n/)[0] ?? "");
    assert.deepEqual(printed.usage, usage(5000, 4990));
    assert.deepEqual(printed.result, { ok: true });
  });

  it("prints usage after the keys that sort before it, as the rest is sorted", () => {
    const p = project();
    withProbe(p);
    p.script(
      ...ok({
        result: { ok: true },
        usage: usage(5000, 4990),
        version: "2026.2",
      }),
    );
    const { stdout } = cli(p, ["run", "one"]);
    assert.ok(stdout.indexOf('"result"') < stdout.indexOf('"usage"'));
    assert.ok(stdout.indexOf('"usage"') < stdout.indexOf('"version"'));
  });

  describe("drift against expect.json", () => {
    it("passes when the output matches", () => {
      const p = project();
      withProbe(p);
      write(p.dir, "verification/probes/one.expect.json", '{"ok": true}');
      p.script(...ok({ result: { ok: true }, version: "2026.2" }));
      const result = cli(p, ["run", "one"]);
      assert.equal(result.status, 0, result.all);
      assert.match(result.stdout, /Matches the expected output/);
    });

    it("ignores usage: a matching expectation still matches when only usage differs, and needs no edit", () => {
      const p = project();
      withProbe(p);
      write(p.dir, "verification/probes/one.expect.json", '{"ok": true}');
      for (const [before, after] of [
        [5000, 4990],
        [5000, 1],
      ]) {
        p.script(
          ...ok({
            result: { ok: true },
            usage: usage(before as number, after as number),
            version: "2026.2",
          }),
        );
        const result = cli(p, ["run", "one"]);
        assert.equal(result.status, 0, result.all);
        assert.match(result.stdout, /Matches the expected output/);
      }
    });

    it("matches an expectation written before usage existed, with no edit", () => {
      const p = project();
      withProbe(p);
      write(p.dir, "verification/probes/one.expect.json", '{"ok": true}');
      p.script(
        ...ok({
          result: { ok: true },
          usage: {
            RESTlet: { after: 0, before: 5000, exceeded: true },
            Suitelet: { after: 900, before: 1000 },
          },
          version: "2026.2",
        }),
      );
      const result = cli(p, ["run", "one"]);
      assert.equal(result.status, 0, result.all);
      assert.match(result.stdout, /Matches the expected output/);
    });

    describe("a refusal that carries the levels it read", () => {
      const writing = `${restlet}
 * @writes
 * @permission LIST_CUSTJOB VIEW`;
      const refused = {
        customrecord_suitescript_verify_sc: "NONE",
        LIST_CUSTJOB: "VIEW",
        LIST_FILECABINET: "FULL",
      };

      it("prints every key of the set the host checked, the scratch keys too, beside the error", () => {
        const p = project();
        withProbe(p, writing);
        p.script(
          ...ok({
            error:
              "the Suitelet host refused: refused: the role this host runs under does not hold customrecord_suitescript_verify_sc at FULL (it reads NONE), so it is not the probe's execution role",
            permissions: { ...refused, SOMETHING_ELSE: "FULL" },
          }),
        );
        const result = cli(p, ["run", "one"]);
        assert.equal(result.status, 1);
        assert.match(result.stderr, /does not hold customrecord_\w+ at FULL/);
        assert.match(
          result.stderr,
          /Permissions read: \{"LIST_CUSTJOB":"VIEW","LIST_FILECABINET":"FULL","customrecord_suitescript_verify_sc":"NONE"\}/,
        );
        assert.doesNotMatch(result.all, /SOMETHING_ELSE/);
      });

      it("lists only the declared keys in a result", () => {
        const p = project();
        withProbe(p, writing);
        p.script(
          ...ok({
            permissions: {
              ...refused,
              customrecord_suitescript_verify_sc: "FULL",
            },
            result: 1,
          }),
        );
        const result = cli(p, ["run", "one"]);
        assert.equal(result.status, 0, result.all);
        assert.match(result.stdout, /"LIST_CUSTJOB": "VIEW"/);
        assert.doesNotMatch(result.all, /LIST_FILECABINET|customrecord/);
      });
    });

    describe("an error answer that carries usage", () => {
      const failed = (usage: unknown) => {
        const p = project();
        withProbe(p);
        p.script(...ok({ error: "the Suitelet host refused: nope", usage }));
        return cli(p, ["run", "one"]);
      };

      it("shows the usage beside the error and exits 1 as before", () => {
        const result = failed({
          RESTlet: { after: 4990, before: 5000 },
          Suitelet: { after: 900, before: 1000 },
        });
        assert.equal(result.status, 1);
        assert.match(
          result.stderr,
          /The runner reported an error: the Suitelet host refused: nope\nUsage: \{"RESTlet":\{"after":4990,"before":5000\},"Suitelet":\{"after":900,"before":1000\}\}/,
        );
        assert.doesNotMatch(result.all, /Warning:/);
      });

      it("adds the governance warning when an entry is flagged", () => {
        const result = failed({
          RESTlet: { after: 0, before: 5000, exceeded: true },
        });
        assert.equal(result.status, 1);
        assert.match(result.stderr, /"exceeded":true/);
        assert.match(
          result.stderr,
          /^Warning: a script ran out of governance units \(RESTlet\)/m,
        );
      });

      it("scrubs the usage like any other output", () => {
        const result = failed({ [account]: { after: 1, before: 2 } });
        assert.equal(result.all.includes(account), false);
      });

      it("drops a malformed reading and prints just the error", () => {
        const result = failed({ RESTlet: { after: "x", before: 1 } });
        assert.equal(result.status, 1);
        assert.doesNotMatch(result.stderr, /Usage:/);
      });
    });

    describe("the governance warning", () => {
      const warning =
        /^Warning: a script ran out of governance units \((.*)\)/m;

      it("prints one line naming each flagged script, and still prints the usage", () => {
        const p = project();
        withProbe(p);
        p.script(
          ...ok({
            result: { ok: true },
            usage: {
              RESTlet: { after: 0, before: 5000, exceeded: true },
              Suitelet: { after: 10, before: 1000 },
            },
            version: "2026.2",
          }),
        );
        const result = cli(p, ["run", "one"]);
        assert.equal(result.status, 0, result.all);
        assert.equal(result.stdout.match(/Warning:/g)?.length, 1);
        assert.equal(result.stdout.match(warning)?.[1], "RESTlet");
        assert.match(result.stdout, /"exceeded": true/);
      });

      it("names both scripts when both are flagged", () => {
        const p = project();
        withProbe(p);
        p.script(
          ...ok({
            result: 1,
            usage: {
              RESTlet: { after: 0, before: 5, exceeded: true },
              Suitelet: { after: 0, before: 5, exceeded: true },
            },
            version: "2026.2",
          }),
        );
        const result = cli(p, ["run", "one"]);
        assert.equal(result.stdout.match(/Warning:/g)?.length, 1);
        assert.equal(result.stdout.match(warning)?.[1], "RESTlet, Suitelet");
      });

      it("prints none when no entry is flagged or there is no usage", () => {
        const p = project();
        withProbe(p);
        for (const usage of [
          { RESTlet: { after: 4990, before: 5000 } },
          undefined,
        ]) {
          p.script(...ok({ result: 1, usage, version: "2026.2" }));
          const result = cli(p, ["run", "one"]);
          assert.equal(result.status, 0, result.all);
          assert.doesNotMatch(result.stdout, /Warning:/);
        }
      });
    });

    it("flags a difference with exit 2", () => {
      const p = project();
      withProbe(p);
      write(p.dir, "verification/probes/one.expect.json", '{"ok": false}');
      p.script(...ok({ result: { ok: true }, version: "2026.2" }));
      const result = cli(p, ["run", "one"]);
      assert.equal(result.status, 2);
      assert.match(result.stdout, /DRIFT/);
    });

    it("names what differs as dotted paths, at most ten", () => {
      const p = project();
      withProbe(p);
      write(
        p.dir,
        "verification/probes/one.expect.json",
        '{"a": 1, "b": {"c": 2, "d": [1]}, "gone": true}',
      );
      p.script(
        ...ok({
          result: { a: 1, b: { c: 3, d: [2] }, extra: 0 },
          version: "2026.2",
        }),
      );
      assert.match(
        cli(p, ["run", "one"]).stdout,
        /DRIFT: the output differs from one\.expect\.json at result\.b\.c, result\.b\.d, result\.extra, result\.gone\./,
      );
      p.script(...ok({ result: "changed", version: "2026.2" }));
      assert.match(
        cli(p, ["run", "one"]).stdout,
        /differs from one\.expect\.json at result\./,
      );
      const many = Object.fromEntries(
        Array.from({ length: 12 }, (_, i) => [`k${i + 10}`, i]),
      );
      p.script(...ok({ result: { ...many, a: 1 }, version: "2026.2" }));
      assert.match(
        cli(p, ["run", "one"]).stdout,
        /at result\.b, result\.gone, result\.k10, result\.k11, result\.k12, result\.k13, result\.k14, result\.k15, result\.k16, result\.k17 and 4 more\./,
      );
    });
  });

  describe("--draft", () => {
    const page = (p: Project) =>
      join(p.dir, "docs", "verification", "results", "one.md");

    it("writes a results page with the test, version, results, explanation and decision", () => {
      const p = project();
      withProbe(p);
      p.script(...ok({ result: { ok: true }, version: "2026.2" }));
      const result = cli(p, ["run", "one", "--draft"]);
      assert.equal(result.status, 0, result.all);
      const text = readFileSync(page(p), "utf8");
      assert.match(text, /\*\*NetSuite version:\*\* 2026\.2/);
      assert.match(text, /\*\*Account type:\*\* sandbox/);
      for (const heading of ["Test", "Results", "Explanation", "Decision"]) {
        assert.match(text, new RegExp(`^## ${heading}$`, "m"));
      }
      assert.match(text, /define\(\[\]/);
      assert.match(text, /"ok": true/);
      assert.ok(
        text.includes(
          "- **Probe:** [verification/probes/one.js](../../../verification/probes/one.js)\n",
        ),
        text,
      );
      assert.equal(text.includes(account), false);
      assert.doesNotMatch(text, /contradiction|rule/i);
    });

    it("carries the local date, whichever side of UTC the person is on", () => {
      // At any moment, at least one of these two zones is on another day than UTC.
      for (const timeZone of ["Etc/GMT+12", "Etc/GMT-14"]) {
        const today = () =>
          new Intl.DateTimeFormat("en-CA", { timeZone }).format();
        const p = project();
        withProbe(p);
        p.script(...ok({ result: { ok: true }, version: "2026.2" }));
        const before = today();
        const result = cli(p, ["run", "one", "--draft"], { TZ: timeZone });
        assert.equal(result.status, 0, result.all);
        const date = /\*\*Date:\*\* (.*)/.exec(
          readFileSync(page(p), "utf8"),
        )?.[1];
        assert.ok(date === before || date === today(), `${timeZone}: ${date}`);
      }
    });

    it("carries usage in the Results section", () => {
      const p = project();
      withProbe(p);
      p.script(
        ...ok({
          result: { ok: true },
          usage: usage(5000, 4990),
          version: "2026.2",
        }),
      );
      assert.equal(cli(p, ["run", "one", "--draft"]).status, 0);
      const text = readFileSync(page(p), "utf8");
      const results = text.split("## Results")[1]?.split("## Explanation")[0];
      assert.match(
        results ?? "",
        /Usage \(.*\):\s+```json\s+\{\s+"RESTlet": \{\s+"after": 4990,\s+"before": 5000/,
      );
      assert.match(results ?? "", /"ok": true/);
    });

    it("prints the execution role's levels and carries them in the Results section", () => {
      const p = project();
      withProbe(
        p,
        `${restlet}
 * @permission LIST_CUSTJOB VIEW`,
      );
      p.script(
        ...ok({
          permissions: { LIST_CUSTJOB: "NONE" },
          result: { ok: true },
          scriptType: "Suitelet",
          version: "2026.2",
        }),
      );
      const result = cli(p, ["run", "one", "--draft"]);
      assert.equal(result.status, 0, result.all);
      assert.match(result.stdout, /"permissions": \{\s+"LIST_CUSTJOB": "NONE"/);
      const text = readFileSync(page(p), "utf8");
      const results = text.split("## Results")[1]?.split("## Explanation")[0];
      assert.match(
        results ?? "",
        /Permissions \(.*\):\s+```json\s+\{\s+"LIST_CUSTJOB": "NONE"/,
      );
    });

    it("warns beside the output when the scratch cleanup or sweep failed, and says nothing when they went fine", () => {
      const withScratch = (scratch: unknown) => {
        const p = project();
        withProbe(p, restlet);
        p.script(...ok({ result: { ok: true }, scratch, version: "2026.2" }));
        return cli(p, ["run", "one"]);
      };
      const failed = withScratch({
        cleanup: {
          error: "record 7: Error: locked",
          failed: 2,
          files: 1,
          records: 0,
        },
        sweep: {
          error: "file 9: Error: gone",
          failed: 1,
          files: 0,
          records: 0,
        },
      });
      assert.equal(failed.status, 0, failed.all);
      assert.match(
        failed.stdout,
        /WARNING: the scratch cleanup after this run failed, so 2 scratch item\(s\) may still be in the sandbox \(record 7: Error: locked\)\. The next write run's sweep removes anything old enough, and `cleanup` removes the rest\./,
      );
      assert.match(
        failed.stdout,
        /WARNING: the scratch sweep before this run failed, so 1 scratch item\(s\) from earlier runs/,
      );
      // The report is a warning, never part of the printed output.
      assert.doesNotMatch(failed.stdout, /"scratch"/);
      const fine = withScratch({
        cleanup: { files: 1, records: 2 },
        sweep: { files: 0, records: 0 },
      });
      assert.equal(fine.status, 0, fine.all);
      assert.doesNotMatch(fine.stdout, /WARNING|scratch/i);
    });

    it("puts the scratch warning beside a runner error too", () => {
      const p = project();
      withProbe(p, restlet);
      p.script(
        ...ok({
          error: "the Suitelet host refused: boom",
          scratch: { cleanup: { error: "record 7: locked", failed: 1 } },
        }),
      );
      const result = cli(p, ["run", "one"]);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /The runner reported an error: .*boom/);
      assert.match(
        result.stderr,
        /WARNING: the scratch cleanup after this run failed/,
      );
    });

    it("prints and records only the levels of the keys the probe's role holds, with level names", () => {
      const p = project();
      withProbe(
        p,
        `${restlet}
 * @permission LIST_CUSTJOB VIEW`,
      );
      p.script(
        ...ok({
          permissions: {
            ADMI_SOMETHING_ELSE: "FULL",
            LIST_CUSTJOB: "NONE",
            LIST_EMPLOYEE: "EVERYTHING",
          },
          result: { ok: true },
          scriptType: "Suitelet",
          version: "2026.2",
        }),
      );
      const result = cli(p, ["run", "one", "--draft"]);
      assert.equal(result.status, 0, result.all);
      assert.match(result.stdout, /"permissions": \{\s+"LIST_CUSTJOB": "NONE"/);
      assert.doesNotMatch(result.all, /ADMI_SOMETHING_ELSE|EVERYTHING/);
      assert.doesNotMatch(readFileSync(page(p), "utf8"), /ADMI_SOMETHING_ELSE/);
    });

    it("keeps what the probe's set holds, an entry at a time, and cuts a long reason", () => {
      const p = project();
      withProbe(
        p,
        `${restlet}
 * @permission LIST_CUSTJOB VIEW
 * @permission LIST_EMPLOYEE VIEW`,
      );
      p.script(
        ...ok({
          permissions: {
            ADMI_SOMETHING_ELSE: "FULL",
            LIST_CUSTJOB: "VIEW",
            LIST_EMPLOYEE: `UNREADABLE: ${"x".repeat(300)}`,
            LIST_OTHER: "SUPERUSER",
            "not a key": "VIEW",
          },
          result: { ok: true },
          scriptType: "Suitelet",
          version: "2026.2",
        }),
      );
      const result = cli(p, ["run", "one", "--draft"]);
      assert.equal(result.status, 0, result.all);
      const printed = JSON.parse(
        /"permissions": (\{[^}]*\})/.exec(result.stdout)?.[1] ?? "null",
      );
      assert.deepEqual(printed, {
        LIST_CUSTJOB: "VIEW",
        LIST_EMPLOYEE: `UNREADABLE: ${"x".repeat(188)}`,
      });
    });

    it("prints only the levels of the keys a writing probe declared, not its scratch permissions", () => {
      const p = project();
      withProbe(
        p,
        `${restlet}
 * @writes
 * @permission LIST_CUSTJOB VIEW`,
      );
      p.script(
        ...ok({
          permissions: {
            customrecord_suitescript_verify_sc: "FULL",
            LIST_CUSTJOB: "VIEW",
            LIST_FILECABINET: "FULL",
          },
          result: { ok: true },
          scriptType: "Suitelet",
          version: "2026.2",
        }),
      );
      const result = cli(p, ["run", "one", "--draft"]);
      assert.equal(result.status, 0, result.all);
      assert.match(result.stdout, /"permissions": \{\s+"LIST_CUSTJOB": "VIEW"/);
      assert.doesNotMatch(result.all, /LIST_FILECABINET|_sc/);
    });

    it("refuses without a results folder, names the key and writes nothing", () => {
      const p = project();
      withProbe(p);
      delete p.env.SUITESCRIPT_VERIFY_RESULTS_DIR;
      rmSync(join(p.dir, "docs"), { force: true, recursive: true });
      p.script(...ok({ result: { ok: true }, version: "2026.2" }));
      const result = cli(p, ["run", "one", "--draft"]);
      assert.equal(result.status, 1, result.all);
      assert.match(result.all, /SUITESCRIPT_VERIFY_RESULTS_DIR/);
      assert.equal(existsSync(join(p.dir, "docs")), false);
    });

    it("names the missing results key even before any credential is set", () => {
      const p = project();
      withProbe(p);
      const bare = cli(p, ["run", "one", "--draft"], {
        SUITESCRIPT_VERIFY_ACCOUNT: "",
        SUITESCRIPT_VERIFY_RESULTS_DIR: "",
      });
      assert.equal(bare.status, 1, bare.all);
      assert.match(bare.all, /SUITESCRIPT_VERIFY_RESULTS_DIR is not set/);
      assert.ok(
        bare.all.includes(
          "Choose where results pages live in your project, then run suitescript-verify init --results-dir <path> (docs/verification/results is the suggested value) or set SUITESCRIPT_VERIFY_RESULTS_DIR in the committed .env.",
        ),
        bare.all,
      );
    });

    it("never overwrites an existing page", () => {
      const p = project();
      withProbe(p);
      write(p.dir, "docs/verification/results/one.md", "mine\n");
      p.script(...ok({ result: { ok: true }, version: "2026.2" }));
      const result = cli(p, ["run", "one", "--draft"]);
      assert.match(result.stdout, /already exists; not overwriting/);
      assert.equal(readFileSync(page(p), "utf8"), "mine\n");
    });
  });
});

describe("probe parameters", () => {
  const withParams = (p: Project, params: string[], slug = "one") =>
    write(
      p.dir,
      `verification/probes/${slug}.js`,
      probeSource([restlet, ...params.map((line) => ` * ${line}`)].join("\n")),
    );
  const sent = (p: Project) => p.requests().length;

  it("passes a valid parameter to the probe as data in the request body", () => {
    const p = project();
    withParams(p, ["@param recordType ^[a-z_]+$", "@param count ^[0-9]{1,3}$"]);
    p.script(...ok({ result: {}, version: "1" }));
    const result = cli(p, [
      "run",
      "one",
      "--param",
      "recordType=salesorder",
      "--param",
      "count=25",
    ]);
    assert.equal(result.status, 0, result.all);
    assert.deepEqual(withoutHash(JSON.parse(p.requests()[1]?.body ?? "{}")), {
      params: { count: "25", recordType: "salesorder" },
      probe: "one",
    });
  });

  it("matches the whole value against the pattern and keeps code-like text as inert data", () => {
    const p = project();
    withParams(p, ["@param text ^.+$", "@param id [0-9]+"]);
    p.script(...ok({ result: {}, version: "1" }));
    const text = "1); evil(`x`) //";
    const ok1 = cli(p, [
      "run",
      "one",
      "--param",
      `text=${text}`,
      "--param",
      "id=7",
    ]);
    assert.equal(ok1.status, 0, ok1.all);
    assert.deepEqual(JSON.parse(p.requests()[1]?.body ?? "{}").params, {
      id: "7",
      text,
    });
    const before = sent(p);
    const partial = cli(p, [
      "run",
      "one",
      "--param",
      "text=a",
      "--param",
      "id=7x",
    ]);
    assert.equal(partial.status, 1);
    assert.match(partial.stderr, /id/);
    assert.equal(sent(p), before);
  });

  it("rejects an invalid, undeclared, missing or repeated parameter before any request", () => {
    const p = project();
    withParams(p, ["@param id ^[0-9]+$"]);
    p.script(...ok({ result: {}, version: "1" }));
    const cases: [string[], RegExp][] = [
      [["--param", "id=abc"], /does not match/],
      [["--param", "id=1", "--param", "other=2"], /not declared/],
      [[], /needs/],
      [["--param", "id=1", "--param", "id=2"], /more than once/],
      [["--param", "noequals"], /name=value/],
    ];
    for (const [extra, message] of cases) {
      const result = cli(p, ["run", "one", ...extra]);
      assert.equal(result.status, 1, extra.join(" "));
      assert.match(result.stderr, message);
    }
    assert.deepEqual(p.requests(), []);
  });

  it("takes no parameters for a probe that declares none", () => {
    const p = project();
    withParams(p, []);
    p.script(...ok({ result: {}, version: "1" }));
    const result = cli(p, ["run", "one", "--param", "id=1"]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /takes no parameters/);
    assert.deepEqual(p.requests(), []);
  });

  it("refuses a bad declaration at run and at deploy, before anything is generated or sent", () => {
    const p = project();
    p.script(...ok({ result: {}, version: "1" }));
    for (const line of [
      "@param id ([",
      "@param id",
      "@param 1bad x",
      "@param id a\n * @param id b",
    ]) {
      withParams(p, [line]);
      const run = cli(p, ["run", "one"]);
      assert.equal(run.status, 1, line);
      assert.match(run.stderr, /@param/);
      const deploy = cli(p, ["deploy"]);
      assert.equal(deploy.status, 1, line);
      assert.match(deploy.stderr, /@param/);
    }
    assert.deepEqual(p.requests(), []);
    assert.equal(existsSync(join(p.dir, "calls.json")), false);
  });

  it("generates a runner that enforces the declarations itself and passes only declared strings", () => {
    const p = project();
    withParams(p, ["@param id ^[0-9]+$"]);
    cli(p, ["deploy"]);
    const source = calls(p).runner.join("");
    const seen: unknown[] = [];
    const runtime = {
      EnvType: { SANDBOX: "SANDBOX" },
      envType: "SANDBOX",
      getCurrentScript: () => ({ getRemainingUsage: () => 5000 }),
      version: "1",
    };
    const runner = load<{
      post: (b: unknown) => { error?: string; result?: unknown };
    }>(
      source,
      runtime,
      {},
      {
        run: (params: unknown) => {
          seen.push(params);
          return "done";
        },
      },
    );
    assert.equal(
      runner.post({ params: { id: "42" }, probe: "one" }).result,
      "done",
    );
    assert.deepEqual(seen, [{ id: "42" }]);
    for (const params of [
      { id: "x" },
      { extra: "2", id: "1" },
      {},
      { id: 1 },
    ]) {
      assert.match(runner.post({ params, probe: "one" }).error ?? "", /param/);
    }
    assert.equal(seen.length, 1);
  });
});

describe("extra probe tags", () => {
  const tagged = "@scriptType Restlet\n * @flavor sweet";
  const withTag = (p: Project) =>
    write(p.dir, "verification/probes/one.js", probeSource(tagged));

  it("reports an unregistered unknown tag on run and deploy, before any request", () => {
    const p = project();
    withTag(p);
    p.script(...ok({ result: {}, version: "1" }));
    const run = cli(p, ["run", "one"]);
    assert.equal(run.status, 1, run.all);
    assert.match(run.stderr, /one.*@flavor/s);
    assert.deepEqual(p.requests(), []);
    const deploy = cli(p, ["deploy"]);
    assert.equal(deploy.status, 1);
    assert.match(deploy.stderr, /@flavor/);
  });

  it("accepts a tag registered in the process environment, .env.local or the committed .env", () => {
    const p = project();
    withTag(p);
    p.script(...ok({ result: {}, version: "1" }));
    const env = { SUITESCRIPT_VERIFY_EXTRA_TAGS: "flavor, other" };
    assert.equal(cli(p, ["run", "one"], env).status, 0);
    write(p.dir, "verification/.env", "SUITESCRIPT_VERIFY_EXTRA_TAGS=flavor\n");
    const committed = cli(p, ["deploy"]);
    assert.equal(committed.status, 0, committed.all);
    assert.doesNotMatch(committed.all, /not a layout key/);
  });

  it("refuses a package tag in the wrong case on run and deploy, showing the right spelling", () => {
    for (const [tags, wrong, right] of [
      ["@ScriptType Restlet", "@ScriptType", "@scriptType"],
      ["@scriptType Restlet\n * @Writes", "@Writes", "@writes"],
      ["@scriptType Restlet\n * Sends mail. @Writes", "@Writes", "@writes"],
      ["@scriptType Restlet\n * @Param id ^1$", "@Param", "@param"],
      [
        "@scriptType Restlet\n * @PERMISSION LIST_CUSTJOB VIEW",
        "@PERMISSION",
        "@permission",
      ],
      ["@scriptType Restlet\n * @timeOut 9", "@timeOut", "@timeout"],
    ] as const) {
      const p = project();
      write(p.dir, "verification/probes/one.js", probeSource(tags));
      p.script(...ok({ result: {}, version: "1" }));
      // Registering the name as the project's own tag does not let it through.
      const env = { SUITESCRIPT_VERIFY_EXTRA_TAGS: wrong.slice(1) };
      for (const args of [["run", "one"], ["deploy"]]) {
        const result = cli(p, args, env);
        assert.equal(result.status, 1, `${wrong}: ${result.all}`);
        assert.ok(
          result.stderr.includes(`${wrong} must be written ${right}`),
          result.stderr,
        );
      }
      assert.deepEqual(p.requests(), []);
      assert.equal(existsSync(join(p.dir, "calls.json")), false);
    }
  });

  it("does not let a tag in the wrong case stop cleanup, which has to be able to switch everything off", () => {
    const p = project();
    write(
      p.dir,
      "verification/probes/one.js",
      probeSource("@scriptType Restlet\n * @Writes"),
    );
    write(
      p.dir,
      "verification/probes/two.js",
      probeSource("@ScriptType Client"),
    );
    const result = cli(p, ["cleanup"]);
    assert.equal(result.status, 0, result.all);
  });

  it("leaves NetSuite's and ordinary JSDoc tags alone, in any case", () => {
    const p = project();
    write(
      p.dir,
      "verification/probes/one.js",
      probeSource(
        "@scriptType Restlet\n * @nApiVersion 2.1\n * @NScripttype Restlet\n * @Returns {object}\n * @See the guide",
      ),
    );
    p.script(...ok({ result: {}, version: "1" }));
    const run = cli(p, ["run", "one"]);
    assert.equal(run.status, 0, run.all);
    const deploy = cli(p, ["deploy"]);
    assert.equal(deploy.status, 0, deploy.all);
  });

  it("still validates the built-in tags when extras are registered", () => {
    const p = project();
    write(
      p.dir,
      "verification/probes/one.js",
      probeSource("@scriptType Restlet\n * @param bad"),
    );
    const result = cli(p, ["run", "one"], {
      SUITESCRIPT_VERIFY_EXTRA_TAGS: "flavor",
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /@param/);
  });

  it("rejects a committed registration that is not a list of tag names, or looks like a secret", () => {
    const p = project();
    withTag(p);
    for (const value of [
      "../../etc",
      "a".repeat(40),
      "-----BEGIN PRIVATE KEY-----",
    ]) {
      write(
        p.dir,
        "verification/.env",
        `SUITESCRIPT_VERIFY_EXTRA_TAGS=${value}\n`,
      );
      const result = cli(p, ["deploy"]);
      assert.equal(result.status, 1, value);
      assert.match(result.all, /SUITESCRIPT_VERIFY_EXTRA_TAGS/);
      assert.equal(result.all.includes(value), false);
    }
  });
});

describe("@permission", () => {
  const withTags = (p: Project, slug: string, lines: string[]) =>
    write(
      p.dir,
      `verification/probes/${slug}.js`,
      probeSource(
        (lines[0]?.startsWith("@scriptType") ? lines : [restlet, ...lines])
          .map((l) => ` * ${l}`)
          .join("\n"),
      ),
    );
  const rolePermissions = (p: Project) =>
    [
      ...(
        calls(p).objects.find((xml) =>
          xml.startsWith('<role scriptid="customrole_suitescript_verify">'),
        ) ?? ""
      ).matchAll(
        /<permkey>([^<]+)<\/permkey>\s*<permlevel>([^<]+)<\/permlevel>/g,
      ),
    ].map((match) => `${match[1]} ${match[2]}`);

  it("leaves the runner's role with only the token-login and REST web services permissions, whatever the probes declare", () => {
    const p = project();
    withTags(p, "one", [
      "@permission TRAN_SALESORD VIEW",
      "@permission LIST_CUSTJOB VIEW",
    ]);
    withTags(p, "two", [
      "@scriptType Suitelet",
      "@permission LIST_CUSTJOB VIEW",
      "@permission LIST_EMPLOYEE VIEW",
      "@permission ADMI_RESTWEBSERVICES VIEW",
    ]);
    const result = cli(p, ["deploy"]);
    assert.equal(result.status, 0, result.all);
    assert.deepEqual(rolePermissions(p), [
      "ADMI_LOGIN_OAUTH2 FULL",
      "ADMI_RESTWEBSERVICES FULL",
    ]);
  });

  it("lets a probe with a valid declaration run", () => {
    const p = project();
    withTags(p, "one", ["@permission LIST_CUSTJOB VIEW"]);
    p.script(...ok({ probe: "one", result: { ok: true }, version: "1" }));
    const result = cli(p, ["run", "one"]);
    assert.equal(result.status, 0, result.all);
  });

  it("refuses a malformed tag, an unknown key or level, or a level that is not VIEW, CREATE, EDIT or FULL, at run and deploy, before anything is sent", () => {
    const p = project();
    p.script(...ok({ result: {}, version: "1" }));
    for (const line of [
      "@permission",
      "@permission LIST_CUSTJOB",
      "@permission LIST_CUSTJOB VIEW extra",
      "@permission LIST_NOT_A_KEY VIEW",
      "@permission list_custjob VIEW",
      "@permission customrecord_thing VIEW",
      "@permission LIST_CUSTJOB READ",
      "@permission LIST_CUSTJOB view",
      "@permission LIST_CUSTJOB WRITE",
      "@permission LIST_CUSTJOB full",
    ]) {
      withTags(p, "one", [line]);
      const run = cli(p, ["run", "one"]);
      assert.equal(run.status, 1, line);
      assert.match(run.stderr, /one has invalid tags/, line);
      assert.match(run.stderr, /@permission/, line);
      const deploy = cli(p, ["deploy"]);
      assert.equal(deploy.status, 1, line);
      assert.match(deploy.stderr, /- one: @permission/, line);
    }
    assert.deepEqual(p.requests(), []);
    assert.equal(existsSync(join(p.dir, "calls.json")), false);
  });
});

describe("execution roles", () => {
  const suitelet = "@scriptType Suitelet";
  const probe = (p: Project, slug: string, ...tags: string[]) =>
    write(
      p.dir,
      `verification/probes/${slug}.js`,
      probeSource(
        [tags[0]?.startsWith("@scriptType") ? "" : suitelet, ...tags]
          .filter(Boolean)
          .map((l) => ` * ${l}`)
          .join("\n"),
      ),
    );
  const roles = (p: Project) =>
    calls(p)
      .objects.filter((xml) => xml.startsWith("<role "))
      .map((xml) => ({
        id: /<role scriptid="([^"]+)">/.exec(xml)?.[1] ?? "",
        inactive: /<isinactive>T<\/isinactive>/.test(xml),
        name: /<name>([^<]*)<\/name>/.exec(xml)?.[1] ?? "",
        permissions: [
          ...xml.matchAll(
            /<permkey>([^<]+)<\/permkey>\s*<permlevel>([^<]+)<\/permlevel>/g,
          ),
        ].map((m) => `${m[1]?.replace(/^\[(.*)\]$/, "$1")} ${m[2]}`),
        xml,
      }));
  const execution = (p: Project) =>
    roles(p).filter((role) => role.name.startsWith("ssv exec "));
  const hostXml = (p: Project) =>
    calls(p).objects.find((o) => o.startsWith("<suitelet")) ?? "";
  const slots = (p: Project) =>
    [
      ...hostXml(p).matchAll(
        /<scriptdeployment scriptid="([^"]+)">([\s\S]*?)<\/scriptdeployment>/g,
      ),
    ].map((m) => {
      const body = m[2] ?? "";
      const field = (name: string) =>
        new RegExp(`<${name}>([^<]*)</${name}>`).exec(body)?.[1];
      const ref = (name: string) =>
        new RegExp(`<${name}>\\[([^\\]]+)\\]</${name}>`).exec(body)?.[1];
      return {
        allroles: field("allroles"),
        audience: ref("audslctrole"),
        deployed: field("isdeployed"),
        id: m[1] ?? "",
        online: field("isonline"),
        runAs: ref("runasrole"),
        title: field("title") ?? "",
      };
    });
  const view = (key: string) => `@permission ${key} VIEW`;

  it("writes one active execution role per distinct permission set of Suitelet probes, shared by the probes that declare it, and one for no permissions", () => {
    const p = project();
    probe(p, "a", view("LIST_CUSTJOB"));
    probe(p, "b", view("LIST_CUSTJOB"));
    probe(p, "c", view("LIST_EMPLOYEE"), view("LIST_CUSTJOB"));
    probe(p, "d");
    assert.equal(cli(p, ["deploy"]).status, 0);
    const found = execution(p);
    assert.deepEqual(found.map((r) => r.permissions.join(", ")).sort(), [
      "",
      "LIST_CUSTJOB VIEW",
      "LIST_CUSTJOB VIEW, LIST_EMPLOYEE VIEW",
      "LIST_FILECABINET FULL, customrecord_suitescript_verify_sc FULL",
    ]);
    for (const role of found) {
      assert.match(role.id, /^customrole_suitescript_verify_[0-9a-f]{8}$/);
      assert.ok(role.id.length <= 40 && role.name.length <= 40, role.id);
      assert.equal(role.inactive, false);
      assert.match(role.xml, /<isinactive>F<\/isinactive>/);
    }
    assert.equal(new Set(found.map((r) => r.id)).size, 4);
    assert.equal(new Set(found.map((r) => r.name)).size, 4);
  });

  it("keeps ids and names within 40 characters for the longest runner id", () => {
    const p = project();
    probe(p, "a", view("LIST_CUSTJOB"));
    const id = "a".repeat(24);
    const result = cli(p, ["deploy"], { SUITESCRIPT_VERIFY_RUNNER_ID: id });
    assert.equal(result.status, 0, result.all);
    assert.equal(execution(p).length, 3);
    for (const role of execution(p)) {
      assert.ok(role.id.length <= 40, role.id);
      assert.ok(role.name.length <= 40, role.name);
    }
    for (const slot of slots(p)) {
      assert.ok(slot.id.length <= 40, slot.id);
      assert.ok(slot.title.length <= 40, slot.title);
    }
  });

  it("gives the same set the same role on every deploy, and another runner id another role", () => {
    const p = project();
    probe(p, "a", view("LIST_CUSTJOB"));
    assert.equal(cli(p, ["deploy"]).status, 0);
    const first = execution(p).map((r) => r.id);
    assert.equal(cli(p, ["deploy"]).status, 0);
    assert.deepEqual(
      execution(p).map((r) => r.id),
      first,
    );
    const other = cli(p, ["deploy"], { SUITESCRIPT_VERIFY_RUNNER_ID: "other" });
    assert.equal(other.status, 0, other.all);
    const second = execution(p).filter((r) => !r.inactive);
    assert.equal(second.length, 3);
    assert.equal(
      second.some((r) => first.includes(r.id)),
      false,
    );
  });

  it("writes the host's slots: runasrole set to the slot's role, the runner's role as audience, never online, unused slots off", () => {
    const p = project();
    probe(p, "a", view("LIST_CUSTJOB"));
    probe(p, "b", view("LIST_EMPLOYEE"));
    assert.equal(cli(p, ["deploy"]).status, 0);
    const found = slots(p);
    assert.deepEqual(
      found.map((s) => s.id),
      Array.from(
        { length: found.length },
        (_, i) => `customdeploy_suitescript_verify_s${i.toString(36)}`,
      ),
    );
    assert.equal(found.length, 36);
    const byId = new Map(execution(p).map((r) => [r.id, r]));
    for (const slot of found) {
      assert.equal(slot.audience, "customrole_suitescript_verify");
      assert.equal(slot.allroles, "F");
      assert.equal(slot.online, "F");
      assert.ok(slot.runAs && byId.has(slot.runAs), slot.id);
    }
    const used = found.filter((s) => s.deployed === "T");
    assert.deepEqual(
      used.map((s) => byId.get(s.runAs ?? "")?.permissions.join(",")),
      [
        "",
        "LIST_CUSTJOB VIEW",
        "LIST_EMPLOYEE VIEW",
        "LIST_FILECABINET FULL,customrecord_suitescript_verify_sc FULL",
      ],
    );
    for (const slot of found.filter((s) => s.deployed === "F")) {
      assert.equal(slot.runAs, used[0]?.runAs);
    }
    // 2.x's one deployment had the id `_sl`: slot 21 now has it, and here it is an unused slot, switched off.
    assert.equal(
      found.find((s) => s.id === "customdeploy_suitescript_verify_sl")
        ?.deployed,
      "F",
    );
  });

  it("switches every slot off in cleanup", () => {
    const p = project();
    probe(p, "a", view("LIST_CUSTJOB"));
    assert.equal(cli(p, ["cleanup"]).status, 0);
    assert.deepEqual(new Set(slots(p).map((s) => s.deployed)), new Set(["F"]));
  });

  it("writes an earlier deploy's execution role that no slot uses as inactive, and a returning set active again", () => {
    const p = project();
    probe(p, "a", view("LIST_CUSTJOB"));
    assert.equal(
      cli(p, ["deploy", "--approved"], fakeTerminal(["VIEW"], p.env)).status,
      0,
    );
    const old = execution(p).find((r) => r.permissions.length === 1);
    assert.ok(old);
    probe(p, "a", view("LIST_EMPLOYEE"));
    assert.equal(
      cli(p, ["deploy", "--approved"], fakeTerminal(["VIEW"], p.env)).status,
      0,
    );
    const now = execution(p);
    assert.equal(now.find((r) => r.id === old.id)?.inactive, true);
    assert.deepEqual(
      now
        .filter((r) => !r.inactive)
        .map((r) => r.permissions.join(","))
        .sort(),
      [
        "",
        "LIST_EMPLOYEE VIEW",
        "LIST_FILECABINET FULL,customrecord_suitescript_verify_sc FULL",
      ],
    );
    assert.equal(
      slots(p).some((s) => s.runAs === old.id),
      false,
      "nothing refers to the retired role",
    );
    probe(p, "a", view("LIST_CUSTJOB"));
    assert.equal(
      cli(p, ["deploy", "--approved"], fakeTerminal(["VIEW"], p.env)).status,
      0,
    );
    assert.equal(execution(p).find((r) => r.id === old.id)?.inactive, false);
  });

  it("removes a runner role object left under another role id, and keeps no execution role for it", () => {
    const p = project();
    assert.equal(cli(p, ["deploy"]).status, 0);
    const result = cli(p, ["deploy"], {
      SUITESCRIPT_VERIFY_ROLE_ID: "customrole_other_one",
    });
    assert.equal(result.status, 0, result.all);
    assert.deepEqual(
      roles(p)
        .filter((r) => !r.name.startsWith("ssv exec "))
        .map((r) => r.id),
      ["customrole_other_one"],
    );
  });

  it("refuses a deploy whose probes declare more permission sets than the host has slots", () => {
    const p = project();
    const keys = [
      "LIST_CUSTJOB",
      "LIST_EMPLOYEE",
      "LIST_CONTACT",
      "LIST_ITEM",
      "LIST_VENDOR",
      "LIST_PARTNER",
      "LIST_CLASS",
      "LIST_LOCATION",
      "LIST_DEPARTMENT",
    ];
    // Every pair of keys is its own set: 36 sets, and with the empty set and
    // the scratch set, 38 for the host's 36 slots.
    let n = 0;
    for (const [i, a] of keys.entries()) {
      for (const b of keys.slice(i + 1)) probe(p, `p${n++}`, view(a), view(b));
    }
    const result = cli(p, ["deploy"]);
    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /38 different sets of permissions, and the Suitelet host has 36 slots/,
    );
    assert.equal(existsSync(join(p.dir, "calls.json")), false);
  });
});

/** Loads the generated Suitelet host with `N/https` stubbed out, handing its factory the runtime and then its probes' modules. */
function loadHost<T>(
  source: string,
  runtime: unknown,
  ...probes: unknown[]
): T {
  return load<T>(source, runtime, {}, ...probes);
}

/** The deployment id of the host's slot `index`, as `getCurrentScript().deploymentId` names it. */
const slot = (index: number) => `customdeploy_suitescript_verify_s${index}`;

const sandbox = {
  EnvType: { PRODUCTION: "PRODUCTION", SANDBOX: "SANDBOX" },
  envType: "SANDBOX",
  /** Reads a steady 5,000 units, the RESTlet limit: nothing is spent. Reached through slot 0, which runs as no permissions. */
  getCurrentScript: () => ({
    deploymentId: slot(0),
    getRemainingUsage: () => 5000,
  }),
  getCurrentUser: () => ({
    getPermission: () => 0,
    roleId: "customrole_suitescript_verify",
  }),
  Permission: { CREATE: 2, EDIT: 3, FULL: 4, NONE: 0, VIEW: 1 },
  version: "2026.2",
};

describe("RESTlet probes that return a Promise", () => {
  type Answer = { error?: string; result?: unknown; probe?: string };
  type Runner = { post: (b: unknown) => Answer | Promise<Answer> };
  /** The generated runner with `run` as the one probe's body. */
  const runnerWith = (run: () => unknown): Runner => {
    const p = project();
    write(p.dir, "verification/probes/one.js", probeSource(restlet));
    assert.equal(cli(p, ["deploy"]).status, 0);
    return load<Runner>(calls(p).runner.join(""), sandbox, {}, { run });
  };
  const asked = { probe: "one" };

  it("refuses to run a probe listed as running behind a slot directly in the runner, running nothing", () => {
    const p = project();
    write(p.dir, "verification/probes/one.js", probeSource(restlet));
    assert.equal(cli(p, ["deploy"]).status, 0);
    // A hand-made pair of entries: the generator never lists a probe both as the runner's own and as running behind a slot.
    const source = calls(p)
      .runner.join("")
      .replace(
        "const probes = new Map([",
        'const probes = new Map([["bad", [0, []]],',
      )
      .replace(
        "const suitelets = new Map(\n    [",
        'const suitelets = new Map(\n    [{ slug: "bad", params: [], slot: "slot", restlet: false, allowed: [], setKeys: [] },',
      );
    assert.match(source, /slug: "bad", params: \[\], slot: "slot"/);
    let ran = 0;
    const runner = load<Runner>(source, sandbox, {}, { run: () => ran++ });
    const answer = runner.post({ probe: "bad" }) as Answer;
    assert.match(
      String(answer.error),
      /runs only through its execution role's slot, never directly in the runner/,
    );
    assert.equal(ran, 0);
  });

  it("waits for a returned Promise and reports what it resolves to", async () => {
    const runner = runnerWith(() => Promise.resolve({ found: [1, 2] }));
    const answer = runner.post(asked);
    assert.ok(answer instanceof Promise);
    assert.deepEqual(withoutHash(await answer), {
      probe: "one",
      result: { found: [1, 2] },
      scriptType: "RESTlet",
      usage: { RESTlet: { after: 5000, before: 5000 } },
      version: "2026.2",
    });
  });

  it("waits for any thenable", async () => {
    const runner = runnerWith(() => ({
      // biome-ignore lint/suspicious/noThenProperty: a thenable is what this tests
      then: (ok: (v: unknown) => void) => ok("later"),
    }));
    assert.equal((await runner.post(asked)).result, "later");
  });

  it("reports a rejection as REJECTS, kept apart from a synchronous throw", async () => {
    const rejects = runnerWith(() =>
      Promise.reject(Object.assign(new Error("gone"), { name: "NOT_FOUND" })),
    );
    assert.equal(
      (await rejects.post(asked)).result,
      "REJECTS: NOT_FOUND: gone",
    );
    const throws = runnerWith(() => {
      throw Object.assign(new Error("boom"), { name: "TypeError" });
    });
    const answer = throws.post(asked);
    assert.ok(!(answer instanceof Promise));
    assert.equal(answer.result, "THROWS: TypeError: boom");
  });

  it("reports a rejection that is not an Error as its text", async () => {
    for (const [reason, expected] of [
      [undefined, "REJECTS: undefined"],
      ["plain words", "REJECTS: plain words"],
      [42, "REJECTS: 42"],
      [{ code: 7 }, 'REJECTS: object {"code":7}'],
      [{ id: "a1", message: null, name: "MY_CODE" }, "REJECTS: MY_CODE: null"],
    ] as const) {
      const runner = runnerWith(() => Promise.reject(reason));
      assert.equal((await runner.post(asked)).result, expected);
    }
  });

  /** Values a probe may throw that are not errors, and how each is reported. */
  const thrownValues = [
    ["plain words", 'THROWS: string "plain words"'],
    ["null", 'THROWS: string "null"'],
    [null, "THROWS: null"],
    [undefined, "THROWS: undefined"],
    [42, "THROWS: number 42"],
    [{ code: 7 }, 'THROWS: object {"code":7}'],
    [{ message: "no name" }, 'THROWS: object {"message":"no name"}'],
    [[1, "a"], 'THROWS: array [1,"a"]'],
    [{ name: "x" }, 'THROWS: object {"name":"x"}'],
    [
      { message: null, name: null },
      'THROWS: object {"message":null,"name":null}',
    ],
    [{ message: "gone", name: "NOT_FOUND" }, "THROWS: NOT_FOUND: gone"],
    // An error with one part missing stays an error: its ids and stack are not shown.
    [{ id: "a1", message: null, name: "MY_CODE" }, "THROWS: MY_CODE: null"],
    [{ message: "gone", name: null, stack: ["at"] }, "THROWS: null: gone"],
  ] as const;

  it("reports a thrown value that is not an error by its kind and value", () => {
    let thrown: unknown;
    const runner = runnerWith(() => {
      throw thrown;
    });
    for (const [value, expected] of thrownValues) {
      thrown = value;
      assert.equal((runner.post(asked) as Answer).result, expected);
    }
  });

  it("reports a thrown or rejected value that cannot be shown by its kind, never throwing", async () => {
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    const getter = {
      get code() {
        throw new Error("no");
      },
    };
    for (const value of [loop, getter]) {
      const throws = runnerWith(() => {
        throw value;
      });
      assert.equal(
        (throws.post(asked) as Answer).result,
        "THROWS: object (a value that cannot be shown)",
      );
      const rejects = runnerWith(() => Promise.reject(value));
      assert.equal(
        (await rejects.post(asked)).result,
        "REJECTS: object (a value that cannot be shown)",
      );
    }
  });

  it("puts a thrown value through the output checks: a configured id is replaced, an identifier or a record refused", () => {
    const p = project();
    write(p.dir, "verification/probes/one.js", probeSource(restlet));
    assert.equal(cli(p, ["deploy"]).status, 0);
    let thrown: unknown;
    const runner = load<Runner>(
      calls(p).runner.join(""),
      sandbox,
      {},
      {
        run: () => {
          throw thrown;
        },
      },
    );
    const run = (value: unknown) => {
      thrown = value;
      p.script(...ok(runner.post(asked)));
      return cli(p, ["run", "one"]);
    };
    const known = run({ where: `line\n${account}` });
    assert.equal(known.status, 0, known.all);
    assert.match(known.stdout, /THROWS: object .*<ACCOUNT>/);
    assert.equal(known.all.includes(account), false);
    for (const [value, message, leak] of [
      ["ask person@example.com", /an email address/, "person@"],
      [{ note: "x\n7654321_SB2" }, /an account number/, "7654321"],
      [{ fields: { nluser: "99901" } }, /serialised NetSuite record/, "99901"],
    ] as const) {
      const refused = run(value);
      assert.equal(refused.status, 1, refused.all);
      assert.match(refused.stderr, /Refusing to print or record the output/);
      assert.match(refused.stderr, message);
      assert.equal(refused.all.includes(leak), false);
    }
  });

  it("keeps a synchronous probe and the self-check on the same path, returning no Promise", () => {
    const runner = runnerWith(() => ({ ok: true }));
    const answer = runner.post(asked);
    assert.ok(!(answer instanceof Promise));
    assert.deepEqual(answer.result, { ok: true });
  });

  it("makes a synchronous result that holds a Promise an error naming the path", () => {
    const runner = runnerWith(() => ({
      page: { items: [1, { cursor: Promise.resolve(1) }] },
    }));
    const answer = runner.post(asked) as Answer;
    assert.deepEqual(withoutHash(answer), {
      error:
        "the result holds a Promise that was not awaited at page.items[1].cursor",
      usage: { RESTlet: { after: 5000, before: 5000 } },
    });
  });

  it("makes an awaited result that holds a Promise an error, and does not loop on a cycle", async () => {
    const runner = runnerWith(() =>
      // biome-ignore lint/suspicious/noThenProperty: a thenable is what this tests
      Promise.resolve({ cursor: { then() {} }, name: "x" }),
    );
    assert.equal(
      (await runner.post(asked)).error,
      "the result holds a Promise that was not awaited at cursor",
    );
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    assert.deepEqual(
      (runnerWith(() => cyclic).post(asked) as Answer).result,
      cyclic,
    );
  });

  it("makes the CLI report the lost await as an error, not a result", () => {
    const p = project();
    write(p.dir, "verification/probes/one.js", probeSource(restlet));
    p.script(
      ...ok({
        error: "the result holds a Promise that was not awaited at cursor",
      }),
    );
    const result = cli(p, ["run", "one"]);
    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /The runner reported an error: the result holds a Promise that was not awaited at cursor/,
    );
  });
});

describe("a RESTlet probe's usage", () => {
  type Usage = { after: number; before: number };
  type Answer = {
    error?: string;
    result?: unknown;
    usage?: Record<string, Usage>;
  };
  type Runner = { post: (b: unknown) => Answer | Promise<Answer> };
  /** A runtime whose remaining units read as the given numbers, in order, then stay at the last. */
  const counting = (...readings: number[]) => {
    const left = [...readings];
    return {
      ...sandbox,
      getCurrentScript: () => ({
        getRemainingUsage: () =>
          left.length > 1 ? (left.shift() as number) : (left[0] as number),
      }),
    };
  };
  const runnerWith = (run: () => unknown, runtime: object): Runner => {
    const p = project();
    write(p.dir, "verification/probes/one.js", probeSource(restlet));
    assert.equal(cli(p, ["deploy"]).status, 0);
    return load<Runner>(calls(p).runner.join(""), runtime, {}, { run });
  };
  const asked = { probe: "one" };

  it("reports the units remaining before and after a returned result", () => {
    const runner = runnerWith(() => ({ ok: true }), counting(5000, 4990));
    const answer = runner.post(asked) as Answer;
    assert.deepEqual(answer.result, { ok: true });
    assert.deepEqual(answer.usage, { RESTlet: { after: 4990, before: 5000 } });
  });

  it("reports usage for a throw, whose result is the THROWS text", () => {
    const runner = runnerWith(
      () => {
        throw Object.assign(new Error("boom"), { name: "TypeError" });
      },
      counting(5000, 4980),
    );
    const answer = runner.post(asked) as Answer;
    assert.equal(answer.result, "THROWS: TypeError: boom");
    assert.deepEqual(answer.usage, { RESTlet: { after: 4980, before: 5000 } });
  });

  it("reports usage for a throw that is not an Error instance", () => {
    const runner = runnerWith(
      () => {
        throw { message: "out", name: "SSS_USAGE_LIMIT_EXCEEDED" };
      },
      counting(5000, 0),
    );
    const answer = runner.post(asked) as Answer;
    assert.equal(answer.result, "THROWS: SSS_USAGE_LIMIT_EXCEEDED: out");
    assert.deepEqual(answer.usage, {
      RESTlet: { after: 0, before: 5000, exceeded: true },
    });
  });

  it("reports usage for a rejection", async () => {
    const runner = runnerWith(
      () => Promise.reject(Object.assign(new Error("gone"), { name: "NOPE" })),
      counting(5000, 4000),
    );
    const answer = await runner.post(asked);
    assert.equal(answer.result, "REJECTS: NOPE: gone");
    assert.deepEqual(answer.usage, { RESTlet: { after: 4000, before: 5000 } });
  });

  it("reads after once a returned Promise has settled", async () => {
    let settle: (v: unknown) => void = () => {};
    let readings = 0;
    const runtime = {
      ...sandbox,
      getCurrentScript: () => ({
        getRemainingUsage: () => (++readings === 1 ? 5000 : 4900),
      }),
    };
    const runner = runnerWith(
      () =>
        new Promise((resolve) => {
          settle = resolve;
        }),
      runtime,
    );
    const pending = runner.post(asked) as Promise<Answer>;
    assert.equal(readings, 1);
    settle({ ok: true });
    const answer = await pending;
    assert.equal(readings, 2);
    assert.deepEqual(answer.usage, { RESTlet: { after: 4900, before: 5000 } });
  });

  describe("exceeded", () => {
    const limit = { message: "out", name: "SSS_USAGE_LIMIT_EXCEEDED" };

    it("is set when the probe throws the limit error", () => {
      const runner = runnerWith(
        () => {
          throw Object.assign(new Error("out"), { name: limit.name });
        },
        counting(5000, 3000),
      );
      const answer = runner.post(asked) as Answer;
      assert.deepEqual(answer.usage, {
        RESTlet: { after: 3000, before: 5000, exceeded: true },
      });
    });

    it("is set for a thrown object that is not an Error instance", () => {
      const runner = runnerWith(
        () => {
          throw limit;
        },
        counting(5000, 3000),
      );
      const answer = runner.post(asked) as Answer;
      assert.deepEqual(answer.usage, {
        RESTlet: { after: 3000, before: 5000, exceeded: true },
      });
    });

    it("is set when the probe rejects with the limit error", async () => {
      const runner = runnerWith(
        () => Promise.reject(limit),
        counting(5000, 3000),
      );
      const answer = await runner.post(asked);
      assert.deepEqual(answer.usage, {
        RESTlet: { after: 3000, before: 5000, exceeded: true },
      });
    });

    it("is set when the probe caught the limit error and returned, because after is 0", () => {
      const runner = runnerWith(() => "caught it", counting(5000, 0));
      const answer = runner.post(asked) as Answer;
      assert.equal(answer.result, "caught it");
      assert.deepEqual(answer.usage, {
        RESTlet: { after: 0, before: 5000, exceeded: true },
      });
    });

    it("is absent when neither condition holds", () => {
      const runner = runnerWith(
        () => {
          throw { message: "x", name: "OTHER" };
        },
        counting(5000, 10),
      );
      const answer = runner.post(asked) as Answer;
      assert.equal("exceeded" in (answer.usage?.RESTlet ?? {}), false);
    });
  });

  it("carries no usage on a refused request", () => {
    const runner = runnerWith(() => ({ ok: true }), counting(5000, 4990));
    for (const body of [
      { probe: "nope" },
      { params: { x: "1" }, probe: "one" },
    ]) {
      const answer = runner.post(body) as Answer;
      assert.ok(answer.error, JSON.stringify(answer));
      assert.equal("usage" in answer, false);
    }
  });

  it("reports the units beside a Promise that was not awaited, since the probe ran", () => {
    const lost = runnerWith(
      () => ({ cursor: Promise.resolve(1) }),
      counting(5000, 4990),
    ).post(asked) as Answer;
    assert.deepEqual(withoutHash(lost), {
      error: "the result holds a Promise that was not awaited at cursor",
      usage: { RESTlet: { after: 4990, before: 5000 } },
    });
  });
});

describe("the run sequence", () => {
  const source = (file: string) =>
    readFileSync(join(root, "templates", file), "utf8");
  const scripts = [
    "runner.template.js",
    "suitelet.template.js",
    "restlethost.template.js",
  ];

  it("is written once: every script runs its probes through the shared module and none calls one itself", () => {
    for (const file of scripts) {
      assert.match(source(file), /runProbe\(name, entry, /, file);
      assert.doesNotMatch(source(file), /\.run\(/, file);
      for (const name of ["checkParams", "findLostAwait", "usageEntry"]) {
        assert.doesNotMatch(source(file), new RegExp(`const ${name} = `), file);
      }
    }
    assert.equal(
      source("hostshared.template.js").match(/probe\.run\(/g)?.length,
      2,
    );
  });

  it("gives the runner no record, file or search module", () => {
    const modules = (file: string) => {
      const [, list = ""] = /^define\(\[([^\]]*)\]/m.exec(source(file)) ?? [];
      return [...list.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
    };
    assert.deepEqual(modules("runner.template.js"), [
      "N/runtime",
      "N/https",
      "./hostshared",
    ]);
    assert.deepEqual(modules("hostshared.template.js"), ["N/runtime", "N/url"]);
  });

  describe("a probe that replaces what the shared module exports", () => {
    /** Tries to replace every function of the module. */
    const replace = (shared: Record<string, unknown>) => {
      const fake = () => ({ result: "replaced" });
      for (const key of Object.keys(shared)) {
        try {
          shared[key] = fake;
        } catch (_) {
          // Frozen: strict code throws here.
        }
      }
    };
    /** Deploys one probe per script, then asks `script` for its own, whose code calls `meddle` with the shared module. */
    const asking = (script: string, when: "load" | "run") => {
      const p = project();
      const view = "@permission LIST_CUSTJOB VIEW";
      const id = "@param id ^[0-9]+$";
      for (const [slug, ...tags] of [
        ["one", restlet, id],
        ["seen", restlet, view, id],
        ["page", "@scriptType Suitelet", view, id],
      ] as const) {
        write(p.dir, `verification/probes/${slug}.js`, probeSource([...tags]));
      }
      assert.equal(cli(p, ["deploy"]).status, 0);
      const { restletHost, runner, suitelet } = calls(p);
      const held: Record<string, number> = { LIST_CUSTJOB: 1 };
      const runtime = {
        ...sandbox,
        getCurrentScript: () => ({
          deploymentId: slot(1),
          getRemainingUsage: () => 5000,
        }),
        getCurrentUser: () => ({
          getPermission: ({ name }: { name: string }) => held[name] ?? 0,
        }),
      };
      const shared = loadShared(runtime);
      // A probe is loaded before the script that lists it.
      if (when === "load") replace(shared);
      const probe = {
        run: (params: unknown) => {
          if (when === "run") replace(shared);
          return params;
        },
      };
      type Post = { post: (body: unknown) => Record<string, unknown> };
      let post: Post["post"];
      if (script === "Suitelet host") {
        const host = load<{ onRequest: (context: unknown) => unknown }>(
          suitelet.join(""),
          runtime,
          {},
          probe,
          {},
          shared,
        );
        post = (body) => {
          const { params } = body as { params: unknown };
          let output = "";
          host.onRequest({
            request: {
              method: "GET",
              parameters: { params: JSON.stringify(params), probe: "page" },
            },
            response: {
              setHeader: () => undefined,
              write: (o: { output: string }) => {
                output = o.output;
              },
            },
          });
          return JSON.parse(output);
        };
      } else if (script === "RESTlet host") {
        const host = load<Post>(
          restletHost.join(""),
          runtime,
          probe,
          {},
          shared,
        );
        post = (body) =>
          host.post({ ...(body as object), probe: "seen", slot: slot(1) });
      } else {
        const host = load<Post>(runner.join(""), runtime, {}, probe, shared);
        post = (body) => host.post({ ...(body as object), probe: "one" });
      }
      return { held, post };
    };

    for (const script of ["runner", "Suitelet host", "RESTlet host"]) {
      for (const when of ["load", "run"] as const) {
        it(`changes nothing in the ${script} when it does so at ${when === "load" ? "its top level" : "run time"}`, () => {
          const { held, post } = asking(script, when);
          // Twice: a change made during the first run would show in the second.
          for (const id of ["1", "2"]) {
            const answer = post({ params: { id } });
            assert.deepEqual(answer.result, { id }, JSON.stringify(answer));
            assert.ok(answer.usage);
          }
          assert.match(String(post({ params: { id: "x" } }).error), /pattern/);
          if (script === "runner") return;
          held.LIST_CUSTJOB = 0;
          assert.match(
            String(post({ params: { id: "3" } }).error),
            /does not hold LIST_CUSTJOB at VIEW/,
          );
        });
      }
    }
  });
});

describe("Suitelet probes", () => {
  const suitelet = "@scriptType Suitelet";
  const withProbe = (p: Project, tags: string, slug: string) =>
    write(p.dir, `verification/probes/${slug}.js`, probeSource(tags));
  const hostObject = (p: Project) =>
    calls(p).objects.find((o) => o.startsWith("<suitelet")) ?? "";

  it("deploys the Suitelet host beside the runner, with only Suitelet probes in its list", () => {
    const p = project();
    withProbe(p, restlet, "one");
    withProbe(p, suitelet, "page");
    const result = cli(p, ["deploy"]);
    assert.equal(result.status, 0, result.all);
    assert.match(result.stdout, /Probes in the runner: one\n/);
    assert.match(result.stdout, /Probes in the Suitelet host: page\n/);
    const call = calls(p);
    assert.deepEqual(
      call.files
        .map((f) => f.replaceAll("\\", "/"))
        .filter((f) => f.endsWith(".js"))
        .sort(),
      [
        "SuiteScripts/suitescript-verify/hostshared.js",
        "SuiteScripts/suitescript-verify/probes/one.js",
        "SuiteScripts/suitescript-verify/probes/page.js",
        "SuiteScripts/suitescript-verify/restlet.js",
        "SuiteScripts/suitescript-verify/restlethost.js",
        "SuiteScripts/suitescript-verify/scratch.js",
        "SuiteScripts/suitescript-verify/suitelet.js",
      ],
    );
    const host = call.suitelet.join("");
    assert.match(host, /"\.\/probes\/page"/);
    assert.doesNotMatch(host, /"\.\/probes\/one"/);
    assert.match(host, /@NScriptType Suitelet/);
    assert.match(host, /EnvType\.SANDBOX/);
    assert.doesNotMatch(host, /\beval\b|new Function|require\(/);
    assert.doesNotMatch(call.runner.join(""), /"\.\/probes\/page"/);
  });

  it("gives the host a deployment never available without login, for the runner's role only, released", () => {
    const p = project();
    assert.equal(cli(p, ["deploy"]).status, 0);
    const host = hostObject(p);
    assert.match(
      host,
      /<suitelet scriptid="customscript_suitescript_verify_sl">/,
    );
    assert.match(host, /scriptid="customdeploy_suitescript_verify_s0"/);
    assert.match(host, /<name>ssv suitelet suitescript_verify<\/name>/);
    assert.match(host, /<title>ssv suitelet suitescript_verify s0<\/title>/);
    assert.match(
      host,
      /<description>[^<]*suitescript-verify[^<]*<\/description>/,
    );
    assert.match(host, /\[\/SuiteScripts\/suitescript-verify\/suitelet\.js\]/);
    assert.match(host, /<isonline>F<\/isonline>/);
    assert.match(host, /<allroles>F<\/allroles>/);
    assert.match(host, /<audslctrole>\[customrole_[a-z0-9_]+\]<\/audslctrole>/);
    assert.doesNotMatch(host, /<allemployees>T|<allpartners>T/);
    assert.match(host, /<status>RELEASED<\/status>/);
    assert.match(host, /<isdeployed>T<\/isdeployed>/);
    assert.match(calls(p).suitelet.join(""), /new Map\(\[\s*\]\)/);
  });

  it("switches the host's slots off in cleanup, with the runner", () => {
    const p = project();
    withProbe(p, suitelet, "page");
    assert.equal(cli(p, ["cleanup"]).status, 0);
    const objects = calls(p).objects.join("");
    // The runner, the host's 36 slots and the RESTlet host.
    assert.equal(objects.match(/<isdeployed>F<\/isdeployed>/g)?.length, 38);
    assert.doesNotMatch(objects, /<isdeployed>T/);
  });

  it("refuses a bad tag on a Suitelet probe at deploy", () => {
    const p = project();
    withProbe(p, `${suitelet}\n * @param 1bad x`, "page");
    const result = cli(p, ["deploy"]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /page: @param/);
    assert.equal(existsSync(join(p.dir, "calls.json")), false);
  });

  it("runs a Suitelet probe through the runner and reports its result and script type", () => {
    const p = project();
    withProbe(p, suitelet, "page");
    assert.equal(approved(p, "deploy", "VIEW").status, 0);
    const result = cli(p, ["run", "page"]);
    assert.equal(result.status, 0, result.all);
    assert.match(result.stdout, /"scriptType": "Suitelet"/);
    assert.match(result.stdout, /"ok": true/);
    const [, call] = p.requests();
    assert.match(call?.url ?? "", /script=customscript_suitescript_verify_rl&/);
    assert.deepEqual(withoutHash(JSON.parse(call?.body ?? "{}")), {
      probe: "page",
    });
  });

  it("compares a Suitelet probe's result with its expected output", () => {
    const p = project();
    withProbe(p, suitelet, "page");
    write(p.dir, "verification/probes/page.expect.json", '{"ok": true}');
    const answer = { probe: "page", scriptType: "Suitelet", version: "1" };
    p.script(...ok({ ...answer, result: { ok: true } }));
    assert.match(cli(p, ["run", "page"]).stdout, /Matches the expected output/);
    p.script(...ok({ ...answer, result: { ok: false } }));
    const drift = cli(p, ["run", "page"]);
    assert.equal(drift.status, 2);
    assert.match(drift.stdout, /DRIFT/);
  });

  describe("a probe that writes its own response", () => {
    const own = (response: Record<string, unknown>) =>
      ok({ probe: "page", response, scriptType: "Suitelet", version: "1" });

    it("prints usage beside the response, and an expectation on the response still matches whatever the usage", () => {
      const p = project();
      withProbe(p, suitelet, "page");
      write(
        p.dir,
        "verification/probes/page.expect.json",
        JSON.stringify({ body: "hi", headers: {}, status: 200 }),
      );
      for (const after of [900, 100]) {
        const usage = {
          RESTlet: { after: 4990, before: 5000 },
          Suitelet: { after, before: 1000 },
        };
        p.script(
          ...ok({
            probe: "page",
            response: { body: "hi", headers: {}, status: 200 },
            scriptType: "Suitelet",
            usage,
            version: "1",
          }),
        );
        const run = cli(p, ["run", "page"]);
        assert.equal(run.status, 0);
        assert.match(run.stdout, /Matches the expected output/);
        const printed = JSON.parse(
          run.stdout.slice(0, run.stdout.lastIndexOf("}") + 1),
        );
        assert.deepEqual(printed.usage, usage);
        assert.ok(printed.response);
      }
    });

    it("reports status, headers and body, with cookies but sv_* and credential-like headers redacted and the body cut at 64 KB, even from a runner that did not", () => {
      const p = project();
      withProbe(p, suitelet, "page");
      p.script(
        ...own({
          body: "y".repeat(70 * 1024),
          headers: {
            Authorization: "Bearer abc123",
            "Content-Disposition":
              "attachment; filename=\"abc123.pdf\"; filename*=UTF-8''abc123.pdf",
            "Content-Type": "text/html",
            "Set-Cookie": ["JSESSIONID=abc123; Path=/", "sv_flavor=sweet"],
            "X-Api-Token": "abc123",
            "X-Hmac": "abc123",
            "X-Signature": "abc123",
          },
          status: 200,
        }),
      );
      const result = cli(p, ["run", "page"]);
      assert.equal(result.status, 0, result.all);
      assert.equal(result.all.includes("abc123"), false);
      const { response } = JSON.parse(result.stdout);
      assert.deepEqual(response.headers, {
        authorization: "<redacted>",
        "content-disposition":
          "attachment; filename=<redacted>; filename*=<redacted>",
        "content-type": "text/html",
        "set-cookie": ["JSESSIONID=<redacted>", "sv_flavor=sweet"],
        "x-api-token": "<redacted>",
        "x-hmac": "<redacted>",
        "x-signature": "<redacted>",
      });
      assert.equal(response.body, "y".repeat(64 * 1024));
      assert.equal(response.truncated, true);
      assert.equal(response.status, 200);
    });

    it("drops NetSuite's HTML trailer, the host's X-SSV- headers and header case variants even from a runner that did not", () => {
      const p = project();
      withProbe(p, suitelet, "page");
      p.script(
        ...own({
          body: `<p>hello</p>${trailer}`,
          headers: {
            "Content-Type": "text/html; charset=UTF-8",
            "content-type": "text/html; charset=UTF-8",
            "Set-Cookie": "JSESSIONID=abc123; Path=/",
            "set-cookie": "JSESSIONID=abc123; Path=/",
            "X-SSV-Headers": "[]",
            "x-ssv-mode": "own",
          },
          status: 200,
        }),
      );
      const result = cli(p, ["run", "page"]);
      assert.equal(result.status, 0, result.all);
      assert.deepEqual(JSON.parse(result.stdout).response, {
        body: "<p>hello</p>",
        headers: {
          "content-type": "text/html; charset=UTF-8",
          "set-cookie": "JSESSIONID=<redacted>",
        },
        status: 200,
      });
    });

    it("refuses to print a response that still looks like an identifier", () => {
      const p = project();
      withProbe(p, suitelet, "page");
      p.script(
        ...own({
          body: "",
          headers: { "X-Link": "https://x.app.netsuite.com/app/center" },
          status: 200,
        }),
      );
      const result = cli(p, ["run", "page"]);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /Refusing to print or record the output/);
    });

    it("takes a text exactly as long as an older runner's cut as whole, since a runner that adds the probe hash cuts nothing", () => {
      const p = project();
      withProbe(p, suitelet, "page");
      const error = `the Suitelet host refused: ${"x".repeat(500)}`;
      p.script(...ok({ error }));
      const result = cli(p, ["run", "page"]);
      assert.equal(result.status, 1, result.all);
      assert.match(
        result.stderr,
        /The runner reported an error: the Suitelet host refused: x{500}/,
      );
    });

    it("compares status, body and every reported header with the expected output, by lower-cased name", () => {
      const p = project();
      withProbe(p, suitelet, "page");
      write(
        p.dir,
        "verification/probes/page.expect.json",
        JSON.stringify({
          body: "<p>hi</p>",
          headers: { "Content-Type": "text/html", "X-Probe": "1" },
          status: 200,
        }),
      );
      const answer = {
        body: "<p>hi</p>",
        headers: { "content-type": "text/html", "x-probe": "1" },
        status: 200,
      };
      p.script(...own(answer));
      const same = cli(p, ["run", "page"]);
      assert.equal(same.status, 0, same.all);
      assert.match(same.stdout, /Matches the expected output/);
      for (const changed of [
        { ...answer, body: "<p>bye</p>" },
        { ...answer, status: 302 },
        { ...answer, headers: { ...answer.headers, "x-probe": "2" } },
        { ...answer, headers: { ...answer.headers, "x-other": "1" } },
        { ...answer, headers: { ...answer.headers, date: "today" } },
      ]) {
        p.script(...own(changed));
        const drift = cli(p, ["run", "page"]);
        assert.equal(drift.status, 2, JSON.stringify(changed));
        assert.match(drift.stdout, /DRIFT/);
      }
      p.script(
        ...own({
          ...answer,
          headers: { "content-type": "text/html", "x-other": "1" },
        }),
      );
      assert.match(
        cli(p, ["run", "page"]).stdout,
        /differs from page\.expect\.json at response\.headers\.x-other, response\.headers\.x-probe\./,
      );
    });

    it("records the response in a draft results page", () => {
      const p = project();
      withProbe(p, suitelet, "page");
      p.script(...own({ body: "<p>hi</p>", headers: {}, status: 200 }));
      assert.equal(cli(p, ["run", "page", "--draft"]).status, 0);
      const text = readFileSync(
        join(p.dir, "docs", "verification", "results", "page.md"),
        "utf8",
      );
      assert.match(text, /"body": "<p>hi<\/p>"/);
      assert.match(text, /"status": 200/);
    });
  });

  for (const [host, tags, method] of [
    ["the runner", restlet, "deployed RESTlet (the suitescript-verify runner)"],
    [
      "the Suitelet host",
      suitelet,
      "deployed Suitelet (the suitescript-verify Suitelet host, called by the runner)",
    ],
    [
      "the RESTlet host",
      `${restlet}\n * @permission LIST_CUSTJOB VIEW`,
      "deployed RESTlet (the suitescript-verify RESTlet host, called by the runner through the Suitelet host)",
    ],
  ] as const) {
    it(`drafts a results page that names the method of a probe in ${host}`, () => {
      const p = project();
      withProbe(p, tags, "page");
      p.script(...ok({ result: 1, version: "2026.2" }));
      assert.equal(cli(p, ["run", "page", "--draft"]).status, 0);
      const text = readFileSync(
        join(p.dir, "docs", "verification", "results", "page.md"),
        "utf8",
      );
      assert.ok(text.includes(`- **Method:** ${method}\n`), text);
    });
  }

  it("reports a failed host call the runner saw, without crashing", () => {
    const p = project();
    withProbe(p, suitelet, "page");
    p.script(
      ...ok({ error: "the Suitelet host answered HTTP 500: Internal error" }),
    );
    const result = cli(p, ["run", "page"]);
    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /The runner reported an error: the Suitelet host answered HTTP 500: Internal error/,
    );
  });

  describe("the generated runner", () => {
    type Runner = {
      post: (b: unknown) => {
        error?: string;
        probe?: string;
        response?: unknown;
        result?: unknown;
        scriptType?: string;
        version?: string;
      };
    };
    const runnerFor = (
      p: Project,
      requestSuitelet: (options: unknown) => unknown,
      runtime: object = sandbox,
    ) => {
      withProbe(p, restlet, "one");
      withProbe(p, `${suitelet}\n * @param id ^[0-9]+$`, "page");
      assert.equal(cli(p, ["deploy"]).status, 0);
      return load<Runner>(
        calls(p).runner.join(""),
        runtime,
        { requestSuitelet },
        { run: () => "restlet" },
      );
    };
    /** A runtime whose remaining units read as the given numbers, in order, then stay at the last. */
    const counting = (...readings: number[]) => {
      const left = [...readings];
      return {
        ...sandbox,
        getCurrentScript: () => ({
          getRemainingUsage: () =>
            left.length > 1 ? (left.shift() as number) : (left[0] as number),
        }),
      };
    };
    const usageOf = (answer: unknown) => (answer as { usage?: unknown }).usage;

    it("checks a Suitelet probe's parameters before calling the host", () => {
      const p = project();
      let count = 0;
      const runner = runnerFor(p, () => {
        count++;
        return { body: "{}", code: 200 };
      });
      for (const params of [{ id: "x" }, { extra: "1", id: "1" }, {}]) {
        assert.match(
          runner.post({ params, probe: "page" }).error ?? "",
          /param/,
        );
      }
      assert.equal(count, 0);
      assert.equal(runner.post({ probe: "nope" }).error, "unknown probe");
    });

    it("reports a thrown error, a non-200 status, a missing marker and a non-JSON body, never throwing", () => {
      const p = project();
      const wrapped = { "x-ssv-mode": "wrapped" };
      const answers: (() => unknown)[] = [
        () => {
          const e = new Error("An unexpected SuiteScript error has occurred");
          e.name = "UNEXPECTED_ERROR";
          throw e;
        },
        () => ({ body: "Internal error", code: 500 }),
        () => ({ body: '{"result":"forged"}', code: 200, headers: {} }),
        () => ({ body: "<html>login</html>", code: 200, headers: wrapped }),
        () => ({
          body: JSON.stringify({ error: "unknown probe" }),
          code: 200,
          headers: wrapped,
        }),
      ];
      let next = 0;
      const runner = runnerFor(p, () => answers[next++]?.());
      const errors = answers.map(
        () => runner.post({ params: { id: "1" }, probe: "page" }).error,
      );
      assert.deepEqual(errors, [
        "the Suitelet host call failed: UNEXPECTED_ERROR: An unexpected SuiteScript error has occurred",
        "the Suitelet host answered HTTP 500: Internal error",
        'the Suitelet host answered HTTP 200 without its X-SSV-Mode header (a followed redirect or a login page does this): {"result":"forged"}',
        "the Suitelet host's answer was not JSON: <html>login</html>",
        "the Suitelet host refused: unknown probe",
      ]);
    });

    describe("its slots", () => {
      const wrapped = { "x-ssv-mode": "wrapped" };
      const deployAll = (p: Project) => {
        withProbe(p, restlet, "one");
        withProbe(p, `${restlet}\n * @permission LIST_CUSTJOB VIEW`, "gated");
        withProbe(p, suitelet, "plain");
        withProbe(p, `${suitelet}\n * @permission LIST_CUSTJOB VIEW`, "seen");
        withProbe(
          p,
          `${suitelet}\n * @permission LIST_CUSTJOB VIEW\n * @permission LIST_EMPLOYEE VIEW`,
          "both",
        );
        assert.equal(cli(p, ["deploy"]).status, 0);
        return calls(p).runner.join("");
      };

      it("drops a levels report with a key or a level outside what a role holds, rather than trusting it", () => {
        const p = project();
        for (const permissions of [
          { "not a key": "VIEW" },
          { LIST_CUSTJOB: "SUPERUSER" },
          { LIST_CUSTJOB: "<script>alert(1)</script>" },
        ]) {
          const runner = load<Runner>(
            deployAll(p),
            sandbox,
            {
              requestSuitelet: () => ({
                body: JSON.stringify({ permissions, result: 1 }),
                code: 200,
                headers: wrapped,
              }),
            },
            { run: () => "restlet" },
          );
          assert.equal(
            "permissions" in (runner.post({ probe: "both" }) as object),
            false,
            JSON.stringify(permissions),
          );
        }
      });

      it("passes on the scratch report the host answered with, for a wrapped answer, an own one and a refused one, keeping only whole counts and the error", () => {
        const p = project();
        const report = {
          cleanup: { error: "x".repeat(900), failed: 2, files: 1, records: 3 },
          secret: "dropped",
          sweep: { failed: -1, files: 0, records: 0, token: "dropped" },
        };
        const kept = {
          cleanup: { error: "x".repeat(900), failed: 2, files: 1, records: 3 },
          sweep: { files: 0, records: 0 },
        };
        const answers = [
          {
            body: JSON.stringify({ result: 1, scratch: report }),
            code: 200,
            headers: wrapped,
          },
          {
            body: "hi",
            code: 200,
            headers: {
              "content-type": "text/plain",
              "x-ssv-mode": "own",
              "x-ssv-scratch": JSON.stringify(report),
            },
          },
          {
            body: JSON.stringify({ error: "refused", scratch: report }),
            code: 200,
            headers: wrapped,
          },
          {
            body: JSON.stringify({ result: 1, scratch: "nope" }),
            code: 200,
            headers: wrapped,
          },
        ];
        const runner = load<Runner>(
          deployAll(p),
          sandbox,
          { requestSuitelet: () => answers.shift() },
          { run: () => "restlet" },
        );
        const scratchOf = () =>
          (runner.post({ probe: "both" }) as { scratch?: unknown }).scratch;
        assert.deepEqual(scratchOf(), kept);
        assert.deepEqual(scratchOf(), kept);
        assert.deepEqual(scratchOf(), kept);
        assert.equal(scratchOf(), undefined);
      });

      it("keeps an UNREADABLE reason, as the host found it", () => {
        const p = project();
        const permissions = { LIST_CUSTJOB: "UNREADABLE: Error: no user" };
        const runner = load<Runner>(
          deployAll(p),
          sandbox,
          {
            requestSuitelet: () => ({
              body: JSON.stringify({ permissions, result: 1 }),
              code: 200,
              headers: wrapped,
            }),
          },
          { run: () => "restlet" },
        );
        assert.deepEqual(
          (runner.post({ probe: "both" }) as { permissions: unknown })
            .permissions,
          permissions,
        );
      });

      it("keeps what the probe's set holds, an entry at a time, and a long reason whole", () => {
        const p = project();
        const permissions = {
          ADMI_SOMETHING_ELSE: "FULL",
          LIST_CUSTJOB: "VIEW",
          LIST_EMPLOYEE: `UNREADABLE: ${"x".repeat(300)}`,
          LIST_OTHER: "SUPERUSER",
          "not a key": "VIEW",
        };
        const runner = load<Runner>(
          deployAll(p),
          sandbox,
          {
            requestSuitelet: () => ({
              body: JSON.stringify({ permissions, result: 1 }),
              code: 200,
              headers: wrapped,
            }),
          },
          { run: () => "restlet" },
        );
        assert.deepEqual(
          (runner.post({ probe: "both" }) as { permissions: unknown })
            .permissions,
          {
            LIST_CUSTJOB: "VIEW",
            LIST_EMPLOYEE: `UNREADABLE: ${"x".repeat(300)}`,
          },
        );
      });

      it("drops a levels report that is not a map of strings, rather than trusting it", () => {
        const p = project();
        const runner = load<Runner>(
          deployAll(p),
          sandbox,
          {
            requestSuitelet: () => ({
              body: JSON.stringify({ permissions: { A: 1 }, result: 1 }),
              code: 200,
              headers: wrapped,
            }),
          },
          { run: () => "restlet" },
        );
        assert.equal(
          "permissions" in (runner.post({ probe: "both" }) as object),
          false,
        );
      });
    });

    describe("usage", () => {
      const wrapped = { "x-ssv-mode": "wrapped" };
      const asked = { params: { id: "1" }, probe: "page" };

      it("never reports X-SSV-Usage even when a probe's header report names it", () => {
        const p = project();
        const runner = runnerFor(p, () => ({
          body: "x",
          code: 200,
          headers: {
            "X-SSV-Headers": JSON.stringify([
              { name: "X-SSV-Usage", value: "forged" },
            ]),
            "X-SSV-Mode": "own",
          },
        }));
        const answer = runner.post(asked) as {
          response: { headers: Record<string, unknown> };
        };
        assert.deepEqual(answer.response.headers, {});
      });

      it("reports only the runner's entry when the host call fails or the host does not answer", () => {
        const answers: (() => unknown)[] = [
          () => {
            const e = new Error("the request took too long");
            e.name = "SSS_REQUEST_TIME_EXCEEDED";
            throw e;
          },
          () => ({ body: "Internal error", code: 500 }),
          () => ({ body: "{}", code: 200, headers: {} }),
          () => ({ body: "nope", code: 200, headers: wrapped }),
          () => ({
            body: JSON.stringify({ error: "unknown probe" }),
            code: 200,
            headers: wrapped,
          }),
        ];
        for (const reply of answers) {
          const runner = runnerFor(project(), reply, counting(5000, 4000));
          const answer = runner.post(asked);
          assert.ok(answer.error);
          assert.deepEqual(usageOf(answer), {
            RESTlet: { after: 4000, before: 5000 },
          });
        }
      });

      it("keeps a host answer's usage when the probe threw or rejected, and drops a malformed reading", () => {
        const p = project();
        const answers = [
          { result: "THROWS: TypeError: boom", usage: { after: 5, before: 9 } },
          { result: "REJECTS: Error: no", usage: { after: 0, before: 9 } },
          { result: 1, usage: { after: "x", before: 9 } },
          { result: 1, usage: null },
        ];
        let next = 0;
        const runner = runnerFor(p, () => ({
          body: JSON.stringify(answers[next++]),
          code: 200,
          headers: wrapped,
        }));
        const suitelets = answers.map(
          () =>
            (usageOf(runner.post(asked)) as { Suitelet?: unknown }).Suitelet,
        );
        assert.deepEqual(suitelets, [
          { after: 5, before: 9 },
          { after: 0, before: 9 },
          undefined,
          undefined,
        ]);
      });
    });

    describe("usage exceeded", () => {
      const asked = { params: { id: "1" }, probe: "page" };

      it("passes a host's exceeded flag through, and drops one that is not true", () => {
        const p = project();
        const answers = [
          { result: 1, usage: { after: 0, before: 9, exceeded: true } },
          { result: 1, usage: { after: 5, before: 9, exceeded: "yes" } },
        ];
        let next = 0;
        const runner = runnerFor(p, () => ({
          body: JSON.stringify(answers[next++]),
          code: 200,
          headers: { "x-ssv-mode": "wrapped" },
        }));
        const suitelets = answers.map(
          () =>
            (usageOf(runner.post(asked)) as { Suitelet?: unknown }).Suitelet,
        );
        assert.deepEqual(suitelets, [
          { after: 0, before: 9, exceeded: true },
          { after: 5, before: 9 },
        ]);
      });

      it("flags the runner's entry when its own units reach 0 during the host call", () => {
        const p = project();
        const runner = runnerFor(
          p,
          () => ({
            body: JSON.stringify({ result: 1, usage: { after: 9, before: 9 } }),
            code: 200,
            headers: { "x-ssv-mode": "wrapped" },
          }),
          counting(5, 0),
        );
        assert.deepEqual(usageOf(runner.post(asked)), {
          RESTlet: { after: 0, before: 5, exceeded: true },
          Suitelet: { after: 9, before: 9 },
        });
      });

      it("flags the runner's entry when the host call itself throws the limit error", () => {
        const p = project();
        const runner = runnerFor(
          p,
          () => {
            throw { message: "out", name: "SSS_USAGE_LIMIT_EXCEEDED" };
          },
          counting(5, 2),
        );
        assert.deepEqual(usageOf(runner.post(asked)), {
          RESTlet: { after: 2, before: 5, exceeded: true },
        });
      });
    });

    it("reports a probe's own response as status, headers and the whole body", () => {
      const p = project();
      const big = "x".repeat(70 * 1024);
      const answers = [
        {
          body: "<p>hi</p>",
          code: 201,
          headers: {
            "Content-Type": "text/html",
            "X-SSV-Headers": JSON.stringify([{ name: "X-Probe", value: "1" }]),
            "X-SSV-Mode": "own",
          },
        },
        { body: big, code: 200, headers: { "x-ssv-mode": ["own"] } },
      ];
      let next = 0;
      const runner = runnerFor(p, () => answers[next++]);
      const short = runner.post({ params: { id: "1" }, probe: "page" });
      assert.deepEqual(withoutHash(short), {
        probe: "page",
        response: {
          body: "<p>hi</p>",
          headers: { "content-type": "text/html", "x-probe": "1" },
          status: 201,
        },
        scriptType: "Suitelet",
        usage: { RESTlet: { after: 5000, before: 5000 } },
        version: "2026.2",
      });
      const long = runner.post({ params: { id: "1" }, probe: "page" });
      assert.deepEqual(long.response, { body: big, headers: {}, status: 200 });
    });

    describe("leaves every cut to the CLI, which checks the whole text first", () => {
      /** A record with invented values whose marker fields come after `length` characters. */
      const recordAfter = (length: number) =>
        `{"custbody_made_up":"99901","memo":"${"x".repeat(length)}","nluser":"99902"}`;
      const wrapped = { "x-ssv-mode": "wrapped" };
      const own = { "content-type": "text/plain", "x-ssv-mode": "own" };
      const failedSweep = (error: string) => ({
        scratch: { sweep: { error, failed: 1, files: 0, records: 0 } },
      });
      let p: Project;
      let generated: string;
      before(() => {
        p = project();
        withProbe(p, `${suitelet}\n * @permission LIST_CUSTJOB VIEW`, "page");
        assert.equal(cli(p, ["deploy"]).status, 0);
        generated = calls(p).runner.join("");
      });
      /** What `run page` prints for this answer of the Suitelet host, through the generated runner. */
      const runWith = (reply: object) => {
        const runner = load<Runner>(generated, sandbox, {
          requestSuitelet: () => reply,
        });
        p.script(...ok(runner.post({ probe: "page" })));
        return cli(p, ["run", "page"]);
      };

      for (const [where, reply] of Object.entries<object>({
        "a failed call's page": { body: recordAfter(600), code: 500 },
        "a refusal": {
          body: JSON.stringify({ error: recordAfter(600) }),
          code: 200,
          headers: wrapped,
        },
        "a response body": {
          body: recordAfter(70 * 1024),
          code: 200,
          headers: own,
        },
        "a scratch report": {
          body: JSON.stringify({ result: 1, ...failedSweep(recordAfter(600)) }),
          code: 200,
          headers: wrapped,
        },
      })) {
        it(`refuses a serialised record whose marker comes late in ${where}`, () => {
          const result = runWith(reply);
          assert.equal(result.status, 1, result.all);
          assert.match(result.stderr, /serialised NetSuite record/);
          assert.doesNotMatch(result.all, /9990|custbody_made_up/);
        });
      }

      it("refuses an email address that the cut would split", () => {
        const email = "someone@example.com";
        const upTo = (length: number) => `${"x".repeat(length - 9)} ${email}`;
        for (const reply of [
          { body: upTo(64 * 1024), code: 200, headers: own },
          {
            body: JSON.stringify({ result: 1, ...failedSweep(upTo(500)) }),
            code: 200,
            headers: wrapped,
          },
          {
            body: JSON.stringify({
              permissions: { LIST_CUSTJOB: `UNREADABLE: ${upTo(188)}` },
              result: 1,
            }),
            code: 200,
            headers: wrapped,
          },
        ]) {
          const result = runWith(reply);
          assert.equal(result.status, 1, result.all);
          assert.match(result.stderr, /Refusing .*an email address/);
          assert.equal(result.all.includes("someone"), false);
        }
      });

      it("shows a long failure with its identifiers replaced, cut to a readable length", () => {
        const page = `<html>Sign in at\nsomeone@example.com 7654321-sb2.app.netsuite.com ${"x".repeat(5000)}</html>`;
        const result = runWith({ body: page, code: 200, headers: {} });
        assert.equal(result.status, 1, result.all);
        assert.match(result.stderr, /without its X-SSV-Mode header/);
        assert.match(
          result.stderr,
          /Sign in at\n<an email address> <a NetSuite host> x/,
        );
        assert.equal(result.all.includes("7654321"), false);
        assert.ok(result.stderr.length < 1500, String(result.stderr.length));
      });
    });

    describe("reports the headers that are safe to commit", () => {
      /** The headers the runner reports for an own answer with these platform headers and, if given, this X-SSV-Headers report. */
      const reported = (
        platform: Record<string, unknown>,
        probe?: { name: string; value: string }[] | string,
      ) => {
        const p = project();
        const runner = runnerFor(p, () => ({
          body: "hi",
          code: 200,
          headers: {
            ...platform,
            "X-SSV-Mode": "own",
            ...(probe === undefined
              ? {}
              : {
                  "X-SSV-Headers":
                    typeof probe === "string" ? probe : JSON.stringify(probe),
                }),
          },
        }));
        const { response } = runner.post({
          params: { id: "1" },
          probe: "page",
        });
        return (response as { headers: Record<string, unknown> }).headers;
      };
      /** Platform headers of one call: per-call ids, routing, a session cookie and an unknown NetSuite header. */
      const perCall = {
        "Akamai-GRN": "0.1",
        Date: "Tue, 17 Nov 2026 10:00:00 GMT",
        "Set-Cookie": "JSESSIONID=abc123; Path=/; Secure",
        Via: "1.1 edge002",
        "X-Cache": "TCP_MISS from edge-b",
        "X-N-OperationId": "op-2",
        "x-ns-foo": "bar",
      };

      it("keeps only the platform headers that describe the content, one lower-cased key each", () => {
        assert.deepEqual(
          reported(
            {
              ...perCall,
              "Cache-Control": "no-store",
              "Content-Disposition": "inline",
              "Content-Encoding": "gzip",
              "Content-Language": "en",
              "Content-Type": "text/plain",
              "content-language": "fr",
              "content-type": "text/plain",
            },
            [],
          ),
          {
            "cache-control": "no-store",
            "content-disposition": "inline",
            "content-encoding": "gzip",
            "content-language": ["en", "fr"],
            "content-type": "text/plain",
          },
        );
      });

      it("keeps every header the probe set, with both values of two addHeader calls of one name", () => {
        assert.deepEqual(
          reported({ ...perCall, "X-Sv-Multi": "a" }, [
            { name: "X-Sv-Multi", value: "a" },
            { name: "X-Sv-Multi", value: "b" },
            { name: "Date", value: "today" },
          ]),
          { date: "today", "x-sv-multi": ["a", "b"] },
        );
      });

      it("redacts the value of a probe header whose name looks like a credential", () => {
        const names = [
          "Authorization",
          "Proxy-Authorization",
          "Cookie",
          "X-Api-Token",
          "X-Client-Secret",
          "X-Session-Id",
          "X-Password",
          "X-Auth-User",
          "X-API-KEY",
          "X-Signature",
          "X-Hmac",
          "X-Credentials",
          "X-Nonce",
          "X-Jwt",
          "X-Csrf",
        ];
        assert.deepEqual(
          reported(
            {},
            names.map((name) => ({ name, value: "s3cr3t" })),
          ),
          Object.fromEntries(
            names.map((name) => [name.toLowerCase(), "<redacted>"]),
          ),
        );
      });

      it("redacts the file name in a Content-Disposition, whether the platform or the probe set it", () => {
        assert.deepEqual(
          reported({
            "Content-Disposition": 'attachment; filename="Acme invoice.pdf"',
          }),
          { "content-disposition": "attachment; filename=<redacted>" },
        );
        assert.deepEqual(
          reported({}, [
            {
              name: "Content-Disposition",
              value: "attachment; filename*=UTF-8''Acme%20invoice.pdf; size=3",
            },
          ]),
          {
            "content-disposition": "attachment; filename*=<redacted>; size=3",
          },
        );
      });

      it("reports only the probe's cookies, redacting all but sv_*", () => {
        assert.deepEqual(
          reported(perCall, [
            { name: "Set-Cookie", value: "sv_flavor=sweet; Path=/" },
            { name: "Set-Cookie", value: "other=x; Path=/" },
          ]),
          { "set-cookie": ["sv_flavor=sweet; Path=/", "other=<redacted>"] },
        );
      });

      it("replaces the platform's value of a name the probe set", () => {
        assert.deepEqual(
          reported({ "Content-Type": "text/html;charset=utf-8" }, [
            { name: "content-type", value: "text/plain" },
          ]),
          { "content-type": "text/plain" },
        );
      });

      it("falls back to the allowlisted platform headers when the report is missing or not valid JSON, and never reports it", () => {
        for (const probe of [undefined, "not json", '{"name":"x"}']) {
          assert.deepEqual(
            reported(
              { ...perCall, "Content-Type": "text/plain", "X-Sv-Multi": "a" },
              probe,
            ),
            { "content-type": "text/plain" },
            String(probe),
          );
        }
      });
    });

    it("strips NetSuite's trailing comments from an own HTML body, and nothing else", () => {
      const p = project();
      const answers = [
        ["text/html; charset=UTF-8", `<p>hello</p>${trailer}`],
        ["text/html", `${"y".repeat(64 * 1024)}${trailer}`],
        ["text/plain", `<p>hello</p>${trailer}`],
        ["text/html", "<!-- keep --><p>hello</p><!-- this too -->\n<b>end</b>"],
      ].map(([type, body]) => ({
        body,
        code: 200,
        headers: { "Content-Type": type, "X-SSV-Mode": "own" },
      }));
      let next = 0;
      const runner = runnerFor(p, () => answers[next++]);
      const bodies = answers.map(() => {
        const { response } = runner.post({
          params: { id: "1" },
          probe: "page",
        });
        return response as { body: string };
      });
      assert.deepEqual(bodies[0], {
        body: "<p>hello</p>",
        headers: { "content-type": "text/html; charset=UTF-8" },
        status: 200,
      });
      assert.equal(bodies[1]?.body, "y".repeat(64 * 1024));
      assert.equal(bodies[2]?.body, `<p>hello</p>${trailer}`);
      assert.equal(
        bodies[3]?.body,
        "<!-- keep --><p>hello</p><!-- this too -->\n<b>end</b>",
      );
    });
  });

  describe("the generated Suitelet host", () => {
    type Host = { onRequest: (context: unknown) => unknown };
    type Context = {
      request: Record<string, unknown>;
      response: Record<
        | "addHeader"
        | "getHeader"
        | "sendRedirect"
        | "setHeader"
        | "write"
        | "writePage",
        (options: unknown) => unknown
      > & { headers: Record<string, unknown> };
    };
    const hostFor = (
      p: Project,
      run: (params: unknown, context: Context) => unknown,
    ) => {
      withProbe(p, `${suitelet}\n * @param id ^[0-9]+$`, "page");
      assert.equal(cli(p, ["deploy"]).status, 0);
      return (runtime: unknown) =>
        loadHost<Host>(calls(p).suitelet.join(""), runtime, { run });
    };
    /** Calls the host with a fake server response that records every call it gets, in order. */
    const serve = (
      host: Host,
      parameters: Record<string, string>,
      request: Record<string, unknown> = {},
      fails?: string,
    ) => {
      const seen: [string, unknown][] = [];
      const record =
        (method: string) =>
        (arg: unknown): undefined => {
          if (method === fails) {
            throw Object.assign(new Error("cannot write a page now"), {
              name: "SSS_INVALID_PAGE",
            });
          }
          seen.push([method, arg]);
        };
      const done = host.onRequest({
        request: { method: "GET", parameters, ...request },
        response: Object.fromEntries(
          [
            "addHeader",
            "sendRedirect",
            "setHeader",
            "write",
            "writeFile",
            "writeLine",
            "writePage",
          ].map((method) => [method, record(method)]),
        ),
      });
      return {
        done,
        // Read when asked, so a probe that returns a Promise can be awaited first.
        get marker() {
          return seen
            .filter(([m]) => m.endsWith("Header"))
            .map(([, arg]) => arg as { name: string; value: string })
            .filter(({ name }) => name.toLowerCase() === "x-ssv-mode")
            .map(({ value }) => value);
        },
        seen,
      };
    };
    /** The JSON a host wrote, from its recorded calls. */
    const written = (seen: [string, unknown][]) =>
      JSON.parse(
        seen
          .filter(([m]) => m === "write")
          .map(([, o]) => (o as { output: string }).output)
          .join(""),
      );
    const call = (host: Host, parameters: Record<string, string>) => {
      const { marker, seen } = serve(host, parameters);
      assert.deepEqual(marker, ["wrapped"]);
      return JSON.parse(
        seen
          .filter(([m]) => m === "write")
          .map(([, o]) =>
            typeof o === "string" ? o : (o as { output: string }).output,
          )
          .join(""),
      );
    };

    it("returns the probe's value, or THROWS, for a known probe with valid parameters", () => {
      const p = project();
      const seen: unknown[] = [];
      let fail = false;
      const host = hostFor(p, (params) => {
        seen.push(params);
        if (fail) {
          throw Object.assign(new Error("boom"), { name: "TypeError" });
        }
        return { got: params };
      })(sandbox);
      const params = JSON.stringify({ id: "7" });
      assert.deepEqual(call(host, { params, probe: "page" }), {
        permissions: {},
        probe: "page",
        result: { got: { id: "7" } },
        scriptType: "Suitelet",
        usage: { after: 5000, before: 5000 },
        version: "2026.2",
      });
      fail = true;
      assert.equal(
        call(host, { params, probe: "page" }).result,
        "THROWS: TypeError: boom",
      );
      assert.deepEqual(seen, [{ id: "7" }, { id: "7" }]);
    });

    it("refuses outside a sandbox, an unknown probe and invalid parameters, without running the probe", () => {
      const p = project();
      let ran = 0;
      const make = hostFor(p, () => ran++);
      const prod = make({ ...sandbox, envType: "PRODUCTION" });
      assert.match(
        call(prod, { params: '{"id":"1"}', probe: "page" }).error,
        /sandbox/,
      );
      const host = make(sandbox);
      assert.equal(call(host, { probe: "nope" }).error, "unknown probe");
      for (const params of [
        '{"id":"x"}',
        '{"id":"1","extra":"2"}',
        "{}",
        '{"id":1}',
        "not json",
        "[]",
      ]) {
        assert.match(call(host, { params, probe: "page" }).error, /param/);
      }
      assert.equal(ran, 0);
    });

    describe("its execution role", () => {
      const two = [
        "@permission LIST_CUSTJOB VIEW",
        "@permission LIST_EMPLOYEE VIEW",
      ];
      /** Deploys a probe with no permission and one with two, and loads the host as slot `index` runs it, holding `held`. */
      const hostAs = (
        p: Project,
        index: number,
        held: Record<string, number> = { LIST_CUSTJOB: 1, LIST_EMPLOYEE: 1 },
        run: (params: unknown, context: Context) => unknown = () => "ok",
      ) => {
        write(
          p.dir,
          "verification/probes/plain.js",
          probeSource(` * ${suitelet}`),
        );
        write(
          p.dir,
          "verification/probes/two.js",
          probeSource([suitelet, ...two].map((l) => ` * ${l}`).join("\n")),
        );
        assert.equal(cli(p, ["deploy"]).status, 0);
        return loadHost<Host>(
          calls(p).suitelet.join(""),
          {
            ...sandbox,
            getCurrentScript: () => ({
              deploymentId: slot(index),
              getRemainingUsage: () => 5000,
            }),
            getCurrentUser: () => ({
              getPermission: ({ name }: { name: string }) => held[name] ?? 0,
              roleId: "customrole_suitescript_verify",
            }),
          },
          { run },
          { run },
        );
      };
      // Sets sort by their text, the empty set first: slot 0 has none, slot 1 has two.

      it("reports the role's level for each key the probe declares, read with getPermission", () => {
        const p = project();
        const host = hostAs(p, 1, { LIST_CUSTJOB: 1, LIST_EMPLOYEE: 1 });
        const answer = call(host, { probe: "two" });
        assert.deepEqual(answer.permissions, {
          LIST_CUSTJOB: "VIEW",
          LIST_EMPLOYEE: "VIEW",
        });
        assert.equal(answer.result, "ok");
      });

      it("refuses when the role it runs under does not hold the set at the declared levels, running nothing", () => {
        const p = project();
        let ran = 0;
        const levels: Record<string, number>[] = [
          {},
          { LIST_CUSTJOB: 1 },
          { LIST_CUSTJOB: 1, LIST_EMPLOYEE: 2 },
        ];
        for (const held of levels) {
          const answer = call(
            hostAs(p, 1, held, () => ran++),
            {
              probe: "two",
            },
          );
          assert.match(
            String(answer.error),
            /does not hold LIST_\w+ at VIEW \(it reads \w+\), so it is not the probe's execution role/,
          );
          assert.ok(answer.permissions);
        }
        assert.equal(ran, 0);
      });

      it("reports no levels for a probe that declares nothing", () => {
        const p = project();
        const answer = call(hostAs(p, 0), { probe: "plain" });
        assert.deepEqual(answer.permissions, {});
      });

      it("reports a level it cannot read as it found it in a refusal, never throwing", () => {
        const p = project();
        write(
          p.dir,
          "verification/probes/two.js",
          probeSource(` * ${suitelet}\n * ${two[0]}`),
        );
        assert.equal(cli(p, ["deploy"]).status, 0);
        const host = loadHost<Host>(
          calls(p).suitelet.join(""),
          {
            ...sandbox,
            getCurrentScript: () => ({
              deploymentId: slot(1),
              getRemainingUsage: () => 5000,
            }),
            getCurrentUser: () => ({
              getPermission: () => {
                throw Object.assign(new Error("bad key"), { name: "SSS_X" });
              },
            }),
          },
          { run: () => "ok" },
        );
        const answer = call(host, { probe: "two" });
        assert.match(String(answer.error), /does not hold LIST_CUSTJOB/);
        assert.deepEqual(answer.permissions, {
          LIST_CUSTJOB: "UNREADABLE: SSS_X: bad key",
        });
      });

      it("refuses a probe whose set does not match the slot it was reached through, without running it", () => {
        const p = project();
        let ran = 0;
        const asSlot = (index: number) =>
          hostAs(p, index, undefined, () => ran++);
        for (const [index, name] of [
          [0, "two"],
          [1, "plain"],
          [2, "plain"],
          [9, "two"],
        ] as const) {
          assert.match(
            call(asSlot(index), { probe: name }).error,
            /does not match the slot/,
            `${name} through slot ${index}`,
          );
        }
        assert.equal(ran, 0);
        assert.equal(call(asSlot(0), { probe: "plain" }).result, 0);
        assert.equal(call(asSlot(1), { probe: "two" }).result, 1);
      });

      it("takes its slot from the deployment id, never from the role id", () => {
        const p = project();
        const host = hostAs(p, 0);
        const lying = loadHost<Host>(
          calls(p).suitelet.join(""),
          {
            ...sandbox,
            getCurrentScript: () => ({
              deploymentId: slot(1).toUpperCase(),
              getRemainingUsage: () => 5000,
            }),
            getCurrentUser: () => ({
              getPermission: () => 1,
              roleId: "customrole_suitescript_verify_s0",
            }),
          },
          { run: () => "ok" },
          { run: () => "ok" },
        );
        assert.equal(call(lying, { probe: "two" }).result, "ok");
        assert.match(call(host, { probe: "two" }).error, /does not match/);
      });

      it("sends the levels of an own response in X-SSV-Permissions", () => {
        const p = project();
        const host = hostAs(
          p,
          1,
          { LIST_CUSTJOB: 1, LIST_EMPLOYEE: 1 },
          (_params, { response }) => {
            response.write({ output: "hi" });
          },
        );
        const { marker, seen } = serve(host, { probe: "two" });
        assert.deepEqual(marker, ["own"]);
        const header = seen
          .map(([, arg]) => arg as { name?: string; value?: string })
          .find(({ name }) => name === "X-SSV-Permissions")?.value;
        assert.deepEqual(JSON.parse(header ?? ""), {
          LIST_CUSTJOB: "VIEW",
          LIST_EMPLOYEE: "VIEW",
        });
      });
    });

    const params = JSON.stringify({ id: "7" });

    const usageHeader = JSON.stringify({ after: 5000, before: 5000 });

    it("replays a probe's own response after it returns nothing, behind the own marker", () => {
      const p = project();
      const reads: unknown[] = [];
      const host = hostFor(p, (_params, { response }) => {
        response.setHeader({ name: "X-Probe", value: "1" });
        reads.push(response.getHeader({ name: "x-probe" }));
        response.write({ output: "<p>hello</p>" });
        response.addHeader({ name: "Set-Cookie", value: "sv_a=1; Path=/" });
        reads.push(response.headers);
      })(sandbox);
      const { marker, seen } = serve(host, { params, probe: "page" });
      assert.deepEqual(marker, ["own"]);
      assert.deepEqual(seen, [
        ["setHeader", { name: "X-SSV-Mode", value: "own" }],
        ["setHeader", { name: "X-SSV-Usage", value: usageHeader }],
        ["setHeader", { name: "X-SSV-Permissions", value: "{}" }],
        [
          "setHeader",
          {
            name: "X-SSV-Headers",
            value: JSON.stringify([
              { name: "X-Probe", value: "1" },
              { name: "Set-Cookie", value: "sv_a=1; Path=/" },
            ]),
          },
        ],
        ["setHeader", { name: "X-Probe", value: "1" }],
        ["write", { output: "<p>hello</p>" }],
        ["addHeader", { name: "Set-Cookie", value: "sv_a=1; Path=/" }],
      ]);
      assert.deepEqual(reads, [
        "1",
        { "Set-Cookie": "sv_a=1; Path=/", "X-Probe": "1" },
      ]);
    });

    it("reports the probe's headers in X-SSV-Headers, setHeader replacing a name's values and addHeader appending", () => {
      const p = project();
      const host = hostFor(p, (_params, { response }) => {
        response.addHeader({ name: "X-Sv-Multi", value: "a" });
        response.addHeader({ name: "x-sv-multi", value: "b" });
        response.addHeader({ name: "X-Sv-Once", value: "old" });
        response.setHeader({ name: "X-SV-ONCE", value: "new" });
        response.setHeader({ name: "Set-Cookie", value: "sv_single=one" });
        response.write({ output: "hi" });
      })(sandbox);
      const { seen } = serve(host, { params, probe: "page" });
      const reported = seen
        .map(([, arg]) => arg as { name?: string; value?: string })
        .find(({ name }) => name === "X-SSV-Headers");
      assert.deepEqual(JSON.parse(reported?.value ?? ""), [
        { name: "X-Sv-Multi", value: "a" },
        { name: "X-Sv-Multi", value: "b" },
        { name: "X-Sv-Once", value: "new" },
        { name: "Set-Cookie", value: "sv_single=one" },
      ]);
    });

    it("refuses a probe that both writes a response and returns a value, replaying nothing", () => {
      const p = project();
      const host = hostFor(p, (_params, { response }) => {
        response.write({ output: "partial" });
        return { ok: true };
      })(sandbox);
      assert.match(
        call(host, { params, probe: "page" }).error,
        /both wrote a response and returned a value/,
      );
      const { seen } = serve(host, { params, probe: "page" });
      assert.equal(JSON.stringify(seen).includes("partial"), false);
    });

    it("ignores what a result's getter writes to the response, returned or resolved", async () => {
      const late = (response: Context["response"]) => ({
        get late() {
          response.setHeader({ name: "X-Probe", value: "1" });
          response.write({ output: "from the getter" });
          return 1;
        },
      });
      for (const run of [
        (_params: unknown, { response }: Context) => late(response),
        async (_params: unknown, { response }: Context) => late(response),
      ]) {
        const host = hostFor(project(), run)(sandbox);
        const served = serve(host, { params, probe: "page" });
        await served.done;
        assert.deepEqual(written(served.seen).result, { late: 1 });
        assert.deepEqual(served.marker, ["wrapped"]);
        assert.equal(
          JSON.stringify(served.seen).includes("from the getter"),
          false,
        );
      }
    });

    describe("a probe that returns a Promise", () => {
      const nope = Object.assign(new Error("gone"), { name: "NOT_FOUND" });

      it("waits for the Promise and reports a resolved value as wrapped", async () => {
        const p = project();
        const host = hostFor(p, async () => {
          await Promise.resolve();
          return { found: [1] };
        })(sandbox);
        const run = serve(host, { params, probe: "page" });
        assert.ok(run.done instanceof Promise);
        assert.equal(run.seen.length, 0);
        await run.done;
        assert.deepEqual(run.marker, ["wrapped"]);
        assert.deepEqual(written(run.seen), {
          permissions: {},
          probe: "page",
          result: { found: [1] },
          scriptType: "Suitelet",
          usage: { after: 5000, before: 5000 },
          version: "2026.2",
        });
      });

      it("replays a response written after an await as own, once it resolves undefined", async () => {
        const p = project();
        const host = hostFor(p, async (_params, { response }) => {
          await Promise.resolve();
          response.write({ output: "late" });
        })(sandbox);
        const run = serve(host, { params, probe: "page" });
        assert.equal(run.seen.length, 0);
        await run.done;
        assert.deepEqual(run.marker, ["own"]);
        assert.deepEqual(
          run.seen.filter(([m]) => m === "write"),
          [["write", { output: "late" }]],
        );
      });

      it("refuses a Promise that resolves a value after response calls, replaying nothing", async () => {
        const p = project();
        const host = hostFor(p, async (_params, { response }) => {
          response.write({ output: "partial" });
          return { ok: true };
        })(sandbox);
        const run = serve(host, { params, probe: "page" });
        await run.done;
        assert.match(
          written(run.seen).error,
          /both wrote a response and returned a value/,
        );
        assert.equal(JSON.stringify(run.seen).includes("partial"), false);
      });

      it("reports a rejection as REJECTS and replays nothing, including a rejection with no error", async () => {
        for (const [reason, expected] of [
          [nope, "REJECTS: NOT_FOUND: gone"],
          [undefined, "REJECTS: undefined"],
          ["plain words", "REJECTS: plain words"],
        ] as const) {
          const p = project();
          const host = hostFor(p, async (_params, { response }) => {
            response.setHeader({ name: "X-Probe", value: "1" });
            response.write({ output: "partial" });
            throw reason;
          })(sandbox);
          const run = serve(host, { params, probe: "page" });
          await run.done;
          assert.deepEqual(run.marker, ["wrapped"]);
          assert.equal(written(run.seen).result, expected);
          assert.equal(/partial|X-Probe/.test(JSON.stringify(run.seen)), false);
        }
      });

      it("seals the recorder when the Promise settles: a later response call is ignored", async () => {
        const p = project();
        let later = () => {};
        const host = hostFor(p, (_params, { response }) => {
          later = () => {
            response.write({ output: "stray" });
            response.setHeader({ name: "X-Stray", value: "1" });
          };
          return Promise.resolve({ ok: true });
        })(sandbox);
        const run = serve(host, { params, probe: "page" });
        await run.done;
        later();
        assert.equal(/stray|X-Stray/.test(JSON.stringify(run.seen)), false);
        assert.deepEqual(run.marker, ["wrapped"]);
      });

      it("ignores a stray call after an own probe settles instead of landing it mid-replay", async () => {
        const p = project();
        let later = () => {};
        const host = hostFor(p, async (_params, { response }) => {
          later = () => response.write({ output: "stray" });
          response.write({ output: "real" });
        })(sandbox);
        const run = serve(host, { params, probe: "page" });
        await run.done;
        later();
        assert.deepEqual(
          run.seen.filter(([m]) => m === "write"),
          [["write", { output: "real" }]],
        );
      });

      it("makes a result that holds a Promise an error naming the path, for a Promise or a synchronous probe", async () => {
        const nested = { page: { items: [1, { cursor: Promise.resolve(1) }] } };
        for (const result of [Promise.resolve(nested), nested]) {
          const p = project();
          const host = hostFor(p, () => result)(sandbox);
          const run = serve(host, { params, probe: "page" });
          await run.done;
          assert.deepEqual(written(run.seen), {
            error:
              "the result holds a Promise that was not awaited at page.items[1].cursor",
            usage: { after: 5000, before: 5000 },
          });
        }
      });

      it("answers with an error, never an unhandled rejection, when the host fails after the Promise settles", async () => {
        const p = project();
        // A cyclic value cannot be serialized, so answering throws inside the handler.
        const cyclic: Record<string, unknown> = {};
        cyclic.self = cyclic;
        const host = hostFor(p, async () => cyclic)(sandbox);
        const run = serve(host, { params, probe: "page" });
        await run.done;
        assert.equal(run.marker.at(-1), "wrapped");
        assert.match(
          written(run.seen).error,
          /the host could not answer after the probe settled: TypeError/,
        );
      });

      it("keeps a synchronous probe synchronous, returning no Promise", () => {
        const p = project();
        const host = hostFor(p, () => ({ ok: true }))(sandbox);
        const run = serve(host, { params, probe: "page" });
        assert.ok(!(run.done instanceof Promise));
        assert.deepEqual(run.marker, ["wrapped"]);
      });
    });

    it("drops everything a probe wrote when it throws, before or after writing", () => {
      for (const writeFirst of [false, true]) {
        const p = project();
        const host = hostFor(p, (_params, { response }) => {
          if (writeFirst) {
            response.setHeader({ name: "X-Probe", value: "1" });
            response.write({ output: "partial" });
          }
          throw Object.assign(new Error("boom"), { name: "TypeError" });
        })(sandbox);
        assert.equal(
          call(host, { params, probe: "page" }).result,
          "THROWS: TypeError: boom",
        );
        const { seen } = serve(host, { params, probe: "page" });
        assert.equal(/partial|X-Probe/.test(JSON.stringify(seen)), false);
      }
    });

    it("reports a thrown value that is not an error by its kind and value, from the probe or the replay", () => {
      for (const [value, expected] of [
        ["plain words", 'THROWS: string "plain words"'],
        [null, "THROWS: null"],
        [{ code: 7 }, 'THROWS: object {"code":7}'],
      ] as const) {
        const p = project();
        const host = hostFor(p, () => {
          throw value;
        })(sandbox);
        assert.equal(call(host, { params, probe: "page" }).result, expected);
      }
    });

    it("answers THROWS behind the wrapped marker when the replay fails part-way, never as own output", () => {
      for (const writeFirst of [false, true]) {
        const p = project();
        const host = hostFor(p, (_params, { response }) => {
          response.setHeader({ name: "X-Probe", value: "1" });
          if (writeFirst) response.write({ output: "partial" });
          response.writePage({ pageObject: {} });
        })(sandbox);
        const { marker, seen } = serve(
          host,
          { params, probe: "page" },
          {},
          "writePage",
        );
        assert.equal(marker.at(-1), "wrapped");
        const writes = seen
          .filter(([m]) => m === "write")
          .map(([, o]) => (o as { output: string }).output);
        const answer = writes.at(-1) ?? "";
        assert.deepEqual(JSON.parse(answer), {
          permissions: {},
          probe: "page",
          result: "THROWS: SSS_INVALID_PAGE: cannot write a page now",
          scriptType: "Suitelet",
          usage: { after: 5000, before: 5000 },
          version: "2026.2",
        });
        // What was written before the failure cannot be taken back, so the
        // runner reads partial output plus the answer as a body that is not
        // JSON: an error, never a result or own output.
        assert.equal(writes.join("").startsWith("partial"), writeFirst);
      }
    });

    it("refuses a redirect as the probe's error, since requestSuitelet follows it, replaying nothing", () => {
      const p = project();
      const host = hostFor(p, (_params, { response }) => {
        response.setHeader({ name: "X-Probe", value: "1" });
        response.sendRedirect({ identifier: "x", type: "SUITELET" });
      })(sandbox);
      assert.match(
        call(host, { params, probe: "page" }).result,
        /^THROWS: SSV_REDIRECT_REFUSED: .*requestSuitelet follows redirects/,
      );
      const { seen } = serve(host, { params, probe: "page" });
      assert.equal(/X-Probe|sendRedirect/.test(JSON.stringify(seen)), false);
    });

    it("refuses a probe's attempt to set the marker or any X-SSV- header, whatever the case or call", () => {
      for (const reserved of [
        " x-ssv-MODE",
        "X-SSV-Headers",
        "x-ssv-usage",
        "X-SSV-Permissions",
        "x-ssv-other",
      ]) {
        const p = project();
        let caught = 0;
        let swallow = false;
        const host = hostFor(p, (_params, { response }) => {
          for (const method of ["setHeader", "addHeader"] as const) {
            try {
              response[method]({ name: reserved, value: "wrapped" });
            } catch (e) {
              caught++;
              if (!swallow) throw e;
            }
          }
          response.write({ output: '{"result":"forged"}' });
        })(sandbox);
        assert.match(
          call(host, { params, probe: "page" }).result,
          /^THROWS: SSV_RESERVED_HEADER: .*X-SSV-/,
          reserved,
        );
        swallow = true;
        const { marker, seen } = serve(host, { params, probe: "page" });
        assert.deepEqual(marker, ["own"]);
        assert.deepEqual(seen.slice(3), [
          ["setHeader", { name: "X-SSV-Headers", value: "[]" }],
          ["write", { output: '{"result":"forged"}' }],
        ]);
        assert.equal(caught, 3);
      }
    });

    describe("usage", () => {
      /** A runtime whose remaining units read as the given numbers, in order, then stay at the last. */
      const counting = (...readings: number[]) => {
        const left = [...readings];
        return {
          ...sandbox,
          getCurrentScript: () => ({
            deploymentId: slot(0),
            getRemainingUsage: () =>
              left.length > 1 ? (left.shift() as number) : (left[0] as number),
          }),
        };
      };
      const headerValue = (seen: [string, unknown][]) =>
        seen
          .map(([, arg]) => arg as { name?: string; value?: string })
          .find(({ name }) => name === "X-SSV-Usage")?.value;

      it("reports the units remaining before and after a returned value", () => {
        const p = project();
        const host = hostFor(p, () => "ok")(counting(1000, 990));
        assert.deepEqual(call(host, { params, probe: "page" }).usage, {
          after: 990,
          before: 1000,
        });
      });

      it("reports usage for a throw, with the THROWS result", () => {
        const p = project();
        const host = hostFor(p, () => {
          throw Object.assign(new Error("boom"), { name: "TypeError" });
        })(counting(1000, 700));
        const answer = call(host, { params, probe: "page" });
        assert.equal(answer.result, "THROWS: TypeError: boom");
        assert.deepEqual(answer.usage, { after: 700, before: 1000 });
      });

      it("reports usage for a rejection, read once the Promise settles", async () => {
        const p = project();
        const host = hostFor(p, async () => {
          await Promise.resolve();
          throw Object.assign(new Error("gone"), { name: "NOT_FOUND" });
        })(counting(1000, 400));
        const run = serve(host, { params, probe: "page" });
        await run.done;
        const answer = written(run.seen);
        assert.match(answer.result, /^REJECTS: NOT_FOUND: gone/);
        assert.deepEqual(answer.usage, { after: 400, before: 1000 });
      });

      it("reads the after units once a resolved Promise settles", async () => {
        const p = project();
        let spent = false;
        const host = hostFor(p, async () => {
          await Promise.resolve();
          spent = true;
          return 1;
        })({
          ...sandbox,
          getCurrentScript: () => ({
            deploymentId: slot(0),
            getRemainingUsage: () => (spent ? 900 : 1000),
          }),
        });
        const run = serve(host, { params, probe: "page" });
        await run.done;
        assert.deepEqual(written(run.seen).usage, { after: 900, before: 1000 });
      });

      it("sends the reading of an own response in X-SSV-Usage", () => {
        const p = project();
        const host = hostFor(p, (_params, { response }) => {
          response.write({ output: "hi" });
        })(counting(1000, 950));
        const { marker, seen } = serve(host, { params, probe: "page" });
        assert.deepEqual(marker, ["own"]);
        assert.deepEqual(JSON.parse(headerValue(seen) ?? ""), {
          after: 950,
          before: 1000,
        });
      });

      it("still carries usage when the replay fails and the answer switches to wrapped", () => {
        const p = project();
        const host = hostFor(p, (_params, { response }) => {
          response.writePage({ pageObject: {} });
        })(counting(1000, 950));
        const { seen } = serve(
          host,
          { params, probe: "page" },
          {},
          "writePage",
        );
        const answer = written(seen);
        assert.match(answer.result, /^THROWS: SSS_INVALID_PAGE/);
        assert.deepEqual(answer.usage, { after: 950, before: 1000 });
      });

      describe("exceeded", () => {
        const limit = { message: "out", name: "SSS_USAGE_LIMIT_EXCEEDED" };

        it("is set when the probe throws the limit error, even a non-Error object", () => {
          const p = project();
          const host = hostFor(p, () => {
            throw limit;
          })(counting(1000, 400));
          assert.deepEqual(call(host, { params, probe: "page" }).usage, {
            after: 400,
            before: 1000,
            exceeded: true,
          });
        });

        it("is set when the probe rejects with the limit error", async () => {
          const p = project();
          const host = hostFor(p, async () => {
            await Promise.resolve();
            throw limit;
          })(counting(1000, 400));
          const run = serve(host, { params, probe: "page" });
          await run.done;
          assert.deepEqual(written(run.seen).usage, {
            after: 400,
            before: 1000,
            exceeded: true,
          });
        });

        it("is set when the probe caught the limit error and returned, because after is 0", () => {
          const p = project();
          const host = hostFor(p, () => "caught")(counting(1000, 0));
          assert.deepEqual(call(host, { params, probe: "page" }).usage, {
            after: 0,
            before: 1000,
            exceeded: true,
          });
        });

        it("is sent in X-SSV-Usage for an own response", () => {
          const p = project();
          const host = hostFor(p, (_params, { response }) => {
            response.write({ output: "hi" });
          })(counting(1000, 0));
          const { seen } = serve(host, { params, probe: "page" });
          assert.deepEqual(JSON.parse(headerValue(seen) ?? ""), {
            after: 0,
            before: 1000,
            exceeded: true,
          });
        });

        it("is absent when neither condition holds", () => {
          const p = project();
          const host = hostFor(p, () => {
            throw { message: "x", name: "OTHER" };
          })(counting(1000, 5));
          assert.equal(
            "exceeded" in (call(host, { params, probe: "page" }).usage ?? {}),
            false,
          );
        });
      });

      it("carries the host's reading on an error answer after the probe ran: both wrote a response and returned a value", () => {
        const p = project();
        const both = hostFor(p, (_params, { response }) => {
          response.write({ output: "partial" });
          return { ok: true };
        })(counting(1000, 940));
        assert.deepEqual(call(both, { params, probe: "page" }).usage, {
          after: 940,
          before: 1000,
        });
      });

      it("carries no usage on a refusal that never ran the probe", () => {
        const p = project();
        const host = hostFor(p, () => 1)(counting(1000, 990));
        const refused: Record<string, string>[] = [
          { probe: "nope" },
          { params: "{}", probe: "page" },
        ];
        for (const sent of refused) {
          assert.equal("usage" in call(host, sent), false);
        }
      });
    });

    it("shows the probe only the method and its declared parameters, never headers, cookies or body", () => {
      const p = project();
      const views: unknown[] = [];
      const host = hostFor(p, (params, { request }) => {
        views.push(request, Object.isFrozen(request), params);
        return 1;
      })(sandbox);
      serve(
        host,
        { params, probe: "page" },
        {
          body: "secret-body",
          clientIpAddress: "10.0.0.1",
          getHeader: () => "x",
          headers: { cookie: "JSESSIONID=abc" },
          method: "POST",
          url: "/app/site/hosting/scriptlet.nl",
        },
      );
      assert.deepEqual(views, [
        { method: "POST", parameters: { id: "7" } },
        true,
        { id: "7" },
      ]);
    });
  });
});

const packageVersion = (
  JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    version: string;
  }
).version;

describe("the self-check", () => {
  const levels = { CREATE: 2, EDIT: 3, FULL: 4, NONE: 0, VIEW: 1 };
  /** A runtime whose current user runs as `role`, holding `held` (a permission key to a level). */
  const runtimeFor = (
    held: Record<string, number>,
    role = "customrole_suitescript_verify",
    env = sandbox,
  ) => ({
    ...env,
    getCurrentUser: () => ({
      getPermission: ({ name }: { name: string }) => held[name] ?? 0,
      roleId: role,
    }),
    Permission: levels,
  });
  const deployed = (p: Project) => {
    write(
      p.dir,
      "verification/probes/one.js",
      probeSource(`${restlet}\n * @permission LIST_EMPLOYEE VIEW`),
    );
    write(
      p.dir,
      "verification/probes/page.js",
      probeSource("@scriptType Suitelet"),
    );
    assert.equal(cli(p, ["deploy"]).status, 0);
    return calls(p);
  };
  const full = { ADMI_LOGIN_OAUTH2: 4, ADMI_RESTWEBSERVICES: 4 };

  describe("the generated Suitelet host", () => {
    const ask = (source: string, runtime: unknown) => {
      const written: string[] = [];
      let ran = 0;
      loadHost<{ onRequest: (c: unknown) => void }>(source, runtime, {
        run: () => ran++,
      }).onRequest({
        request: { method: "GET", parameters: { selfCheck: "1" } },
        response: {
          setHeader: () => undefined,
          write: (o: { output: string } | string) =>
            written.push(typeof o === "string" ? o : o.output),
        },
      });
      assert.equal(ran, 0);
      return JSON.parse(written.join(""));
    };

    it("answers the reserved self-check with the sandbox check, the package version, the build and its probes, running none", () => {
      const p = project();
      const host = deployed(p).suitelet.join("");
      const { build } = ask(host, sandbox).selfCheck;
      assert.match(build, /^[0-9a-f]{12}$/);
      assert.deepEqual(ask(host, sandbox), {
        selfCheck: {
          build,
          packageVersion,
          probes: ["page"],
          sandbox: true,
        },
      });
      assert.deepEqual(ask(host, { ...sandbox, envType: "PRODUCTION" }), {
        selfCheck: { sandbox: false },
      });
    });
  });

  describe("the generated runner", () => {
    type Runner = { post: (b: unknown) => Record<string, unknown> };
    const runnerFrom = (
      source: string,
      runtime: unknown,
      requestSuitelet: (o: unknown) => unknown,
    ) => {
      let ran = 0;
      const runner = load<Runner>(
        source,
        runtime,
        { requestSuitelet },
        {
          run: () => ran++,
        },
      );
      return { ran: () => ran, runner };
    };
    const hostAnswer = {
      body: JSON.stringify({
        selfCheck: { packageVersion, probes: ["page"], sandbox: true },
      }),
      code: 200,
      headers: {},
    };

    it("answers the reserved self-check with the sandbox check, its role, each written permission's held level, the deployed version and probes, and the host's answer", () => {
      const p = project();
      const seen: unknown[] = [];
      const { ran, runner } = runnerFrom(
        deployed(p).runner.join(""),
        runtimeFor({ ...full, LIST_EMPLOYEE: 1 }),
        (options) => {
          seen.push(options);
          return hostAnswer;
        },
      );
      const answer = runner.post({ selfCheck: true }) as {
        selfCheck: { build: string };
      };
      const { build } = answer.selfCheck;
      assert.match(build, /^[0-9a-f]{12}$/);
      assert.deepEqual(answer, {
        selfCheck: {
          build,
          host: { packageVersion, probes: ["page"], sandbox: true },
          packageVersion,
          permissions: {
            ADMI_LOGIN_OAUTH2: "FULL",
            ADMI_RESTWEBSERVICES: "FULL",
          },
          probes: ["one", "page"],
          role: "customrole_suitescript_verify",
          sandbox: true,
          version: "2026.2",
        },
      });
      assert.deepEqual(seen, [
        {
          deploymentId: "customdeploy_suitescript_verify_s0",
          scriptId: "customscript_suitescript_verify_sl",
          urlParams: { selfCheck: "1" },
        },
      ]);
      assert.equal(ran(), 0);
    });

    it("bakes one build fingerprint into the runner and the host, which changes when a probe's code changes", () => {
      const p = project();
      const build = () => {
        const call = calls(p);
        const { runner } = runnerFrom(
          call.runner.join(""),
          runtimeFor(full),
          () => hostAnswer,
        );
        const fromRunner = (
          runner.post({ selfCheck: true }).selfCheck as { build: string }
        ).build;
        const fromHost = /build: "([0-9a-f]{12})"/.exec(
          call.suitelet.join(""),
        )?.[1];
        assert.equal(fromHost, fromRunner);
        return fromRunner;
      };
      deployed(p);
      const first = build();
      assert.equal(cli(p, ["deploy"]).status, 0);
      assert.equal(build(), first);
      write(
        p.dir,
        "verification/probes/page.js",
        probeSource("@scriptType Suitelet").replace("ok: true", "ok: false"),
      );
      assert.equal(cli(p, ["deploy"]).status, 0);
      assert.notEqual(build(), first);
    });

    it("reports a permission the role lacks, or cannot read, as it found it", () => {
      const p = project();
      const runtime = runtimeFor({});
      const user = runtime.getCurrentUser();
      runtime.getCurrentUser = () => ({
        ...user,
        getPermission: ({ name }: { name: string }) => {
          if (name === "ADMI_RESTWEBSERVICES") {
            throw Object.assign(new Error("bad key"), { name: "SSS_X" });
          }
          return user.getPermission({ name });
        },
      });
      const { runner } = runnerFrom(
        deployed(p).runner.join(""),
        runtime,
        () => hostAnswer,
      );
      const answer = runner.post({ selfCheck: true }).selfCheck as {
        permissions: unknown;
      };
      assert.deepEqual(answer.permissions, {
        ADMI_LOGIN_OAUTH2: "NONE",
        ADMI_RESTWEBSERVICES: "UNREADABLE: SSS_X: bad key",
      });
    });

    it("reports a host that does not answer, never throwing", () => {
      const p = project();
      const source = deployed(p).runner.join("");
      for (const [reply, error] of [
        [
          () => {
            throw Object.assign(new Error("An unexpected error"), {
              name: "UNEXPECTED_ERROR",
            });
          },
          "the Suitelet host call failed: UNEXPECTED_ERROR: An unexpected error",
        ],
        [
          () => ({ body: "Server error", code: 500 }),
          "the Suitelet host answered HTTP 500: Server error",
        ],
        [
          () => ({ body: "<html>login</html>", code: 200 }),
          "the Suitelet host's answer was not JSON: <html>login</html>",
        ],
        [
          () => ({ body: '{"error":"unknown probe"}', code: 200 }),
          'the Suitelet host has no self-check: {"error":"unknown probe"}',
        ],
      ] as const) {
        const { runner } = runnerFrom(source, runtimeFor(full), reply);
        const answer = runner.post({ selfCheck: true }).selfCheck as {
          host: unknown;
          sandbox: boolean;
        };
        assert.deepEqual(answer.host, { error });
        assert.equal(answer.sandbox, true);
      }
    });

    it("answers only the sandbox check outside a sandbox", () => {
      const p = project();
      let called = 0;
      const { runner } = runnerFrom(
        deployed(p).runner.join(""),
        runtimeFor(full, "customrole_suitescript_verify", {
          ...sandbox,
          envType: "PRODUCTION",
        }),
        () => {
          called++;
          return hostAnswer;
        },
      );
      assert.deepEqual(runner.post({ selfCheck: true }), {
        selfCheck: { sandbox: false },
      });
      assert.equal(called, 0);
    });
  });
});

describe("doctor calls the self-check", () => {
  const step = /The deployed runner passes its self-check/;
  const lineOf = (out: string) =>
    out.split("\n").find((l) => /^(ok|FAIL) /.test(l) && step.test(l)) ?? "";
  const withProbes = (p: Project) => {
    write(
      p.dir,
      "verification/probes/one.js",
      probeSource(`${restlet}\n * @permission LIST_EMPLOYEE VIEW`),
    );
    write(
      p.dir,
      "verification/probes/page.js",
      probeSource("@scriptType Suitelet"),
    );
  };
  const deployedProject = () => {
    const p = project();
    withProbes(p);
    assert.equal(cli(p, ["deploy"]).status, 0);
    return p;
  };
  /** The build fingerprint the last deploy baked into the runner. */
  const builtAs = (p: Project) =>
    /build: "([0-9a-f]{12})"/.exec(calls(p).runner.join(""))?.[1] ?? "";
  const healthy = (p: Project) => ({
    build: builtAs(p),
    host: {
      build: builtAs(p),
      packageVersion,
      probes: ["page"],
      sandbox: true,
    },
    packageVersion,
    permissions: {
      ADMI_LOGIN_OAUTH2: "FULL",
      ADMI_RESTWEBSERVICES: "FULL",
    },
    probes: ["one", "page"],
    role: "customrole_suitescript_verify",
    sandbox: true,
    version: "2026.2",
  });
  /** Runs doctor and checks it printed no identifier. */
  const doctor = (p: Project) => {
    const out = cli(p, ["doctor"]).all;
    for (const id of [
      "1234567",
      clientId,
      "cert-runner-id",
      "cert-sdf-id",
      "tok-abc",
      "netsuite.com",
    ]) {
      assert.equal(out.includes(id), false, id);
    }
    return out;
  };

  it("passes when the deployed version, probes, host and role match the project, asking through the token flow run uses", () => {
    const p = project();
    withProbes(p);
    assert.equal(approved(p, "deploy", "VIEW").status, 0);
    const out = doctor(p);
    assert.match(lineOf(out), /^ok {3}/);
    const [token, call] = p.requests();
    assert.match(token?.url ?? "", /\/oauth2\/v1\/token$/);
    assert.match(call?.url ?? "", /script=customscript_suitescript_verify_rl&/);
    assert.equal(call?.body, JSON.stringify({ selfCheck: true }));
  });

  it("says to deploy first before any deploy", () => {
    const p = project();
    withProbes(p);
    p.script(
      { body: { error: "invalid_grant" }, status: 400 },
      { body: {}, status: 200 },
    );
    const out = doctor(p);
    assert.match(lineOf(out), /^FAIL /);
    assert.match(out, /Maintainer's own step: Deploy first/);
  });

  it("says to redeploy when the deployed version, probe list or host differs", () => {
    for (const [change, why] of [
      [{ packageVersion: "0.0.1" }, /version 0\.0\.1/],
      [{ probes: ["one"] }, /probes/],
      [
        { host: { error: "the Suitelet host answered HTTP 500: x" } },
        /HTTP 500/,
      ],
      [
        { host: { packageVersion, probes: [], sandbox: true } },
        /Suitelet host/,
      ],
    ] as const) {
      const p = deployedProject();
      p.script(...ok({ selfCheck: { ...healthy(p), ...change } }));
      const out = doctor(p);
      assert.match(lineOf(out), /^FAIL /, String(why));
      assert.match(out, /Maintainer's own step: Redeploy/, String(why));
      assert.match(out, why);
    }
  });

  it("says to redeploy a runner or host of the same version built from other templates or probes, naming the builds", () => {
    for (const change of [
      (answer: ReturnType<typeof healthy>) => {
        answer.build = "abcdef0abcde";
      },
      (answer: ReturnType<typeof healthy>) => {
        answer.host.build = "abcdef0abcde";
      },
    ]) {
      const p = deployedProject();
      const answer = healthy(p);
      change(answer);
      p.script(...ok({ selfCheck: answer }));
      const out = doctor(p);
      assert.match(lineOf(out), /^FAIL /);
      assert.match(out, /Maintainer's own step: Redeploy/);
      assert.match(out, /abcdef0abcde/);
      assert.ok(out.includes(builtAs(p)), out);
      assert.ok(out.includes(packageVersion), out);
    }
  });

  it("says a runner or host deployed before build fingerprints has none, never `build undefined`", () => {
    const p = deployedProject();
    const { build: _runner, ...answer } = healthy(p);
    const { build: _host, ...host } = answer.host;
    p.script(...ok({ selfCheck: { ...answer, host } }));
    const out = doctor(p);
    assert.match(out, /Maintainer's own step: Redeploy/);
    assert.doesNotMatch(out, /undefined/);
    assert.match(
      out,
      /the deployed runner is version \S+ with no build fingerprint \(deployed by an older build\)/,
    );
    assert.match(
      out,
      /the Suitelet host is version \S+ with no build fingerprint \(deployed by an older build\)/,
    );
  });

  it("passes when a probe's name holds a serialised record's field name", () => {
    const p = project();
    withProbes(p);
    write(p.dir, "verification/probes/nluser-shape.js", probeSource(restlet));
    assert.equal(cli(p, ["deploy"]).status, 0);
    const probes = ["nluser-shape", "one", "page"];
    p.script(...ok({ selfCheck: { ...healthy(p), probes } }));
    const out = doctor(p);
    assert.match(lineOf(out), /^ok {3}/, out);
  });

  it("says to redeploy a runner that has no self-check", () => {
    const p = deployedProject();
    p.script(...ok({ error: "unknown probe", known: ["one"] }));
    const out = doctor(p);
    assert.match(lineOf(out), /^FAIL /);
    assert.match(out, /Maintainer's own step: Redeploy/);
  });

  it("reports drift when the role lacks a permission the deploy wrote", () => {
    const p = deployedProject();
    const answer = healthy(p);
    answer.permissions.ADMI_RESTWEBSERVICES = "NONE";
    p.script(...ok({ selfCheck: answer }));
    const out = doctor(p);
    assert.match(lineOf(out), /^FAIL /);
    assert.match(out, /Maintainer's own step: Drift/);
    assert.match(out, /ADMI_RESTWEBSERVICES \(wants FULL, holds NONE\)/);
    assert.doesNotMatch(out, /ADMI_LOGIN_OAUTH2 \(/);
  });

  it("expects only the login and REST web services permissions on the runner's role", () => {
    const p = deployedProject();
    const answer = healthy(p);
    p.script(
      ...ok({
        selfCheck: {
          ...answer,
          permissions: { ...answer.permissions, LIST_EMPLOYEE: "VIEW" },
        },
      }),
    );
    const out = doctor(p);
    assert.match(lineOf(out), /^FAIL /);
    assert.match(out, /Redeploy: [^\n]*role permissions/);
    p.script(...ok({ selfCheck: answer }));
    assert.match(lineOf(doctor(p)), /^ok /);
  });

  it("fails when the runner runs as another role or outside a sandbox", () => {
    const p = deployedProject();
    p.script(...ok({ selfCheck: { ...healthy(p), role: "customrole_other" } }));
    assert.match(doctor(p), /customrole_other/);
    p.script(...ok({ selfCheck: { sandbox: false } }));
    const out = doctor(p);
    assert.match(lineOf(out), /^FAIL /);
    assert.match(out, /sandbox/);
  });

  it("refuses to print an answer that looks like an identifier", () => {
    const p = deployedProject();
    p.script(
      ...ok({
        selfCheck: {
          ...healthy(p),
          host: { error: "failed at 7654321-sb2.app.netsuite.com" },
        },
      }),
    );
    const out = doctor(p);
    assert.match(lineOf(out), /^FAIL /);
    assert.equal(out.includes("7654321"), false);
  });

  it("shows why the host failed with its identifiers replaced, and not a text an older runner cut", () => {
    const p = deployedProject();
    const failing = (error: string) => {
      p.script(...ok({ selfCheck: { ...healthy(p), host: { error } } }));
      return doctor(p);
    };
    const page = "the Suitelet host answered HTTP 500: ";
    const long = failing(
      `${page}\n7654321-sb2.app.netsuite.com ${"x".repeat(3000)}`,
    );
    assert.match(long, /HTTP 500: \n<a NetSuite host> x/);
    assert.equal(long.includes("7654321"), false);
    assert.equal(long.includes("x".repeat(1000)), false);
    const record = failing(
      `${page}{"custbody_made_up":"99901","nluser":"99902"}`,
    );
    assert.match(record, /withheld: .*serialised NetSuite record/);
    assert.doesNotMatch(record, /9990|custbody_made_up/);
    const cut = failing(`${page}${"x".repeat(500)}`);
    assert.match(cut, /may have been cut.*3\.0\.1 or earlier, redeploy/);
    assert.doesNotMatch(cut, /Redeploy:|older runner cut/);
    assert.equal(cut.includes("xxx"), false);
  });

  it("calls nothing before the runner's settings pass", () => {
    const p = deployedProject();
    p.script(...ok({ selfCheck: healthy(p) }));
    const out = cli(p, ["doctor"], {
      SUITESCRIPT_VERIFY_PRIVATE_KEY_PATH: join(p.dir, "missing.pem"),
    }).all;
    assert.match(lineOf(out), /^FAIL /);
    assert.deepEqual(p.requests(), []);
  });
});

describe("probe timeouts", () => {
  const withTags = (p: Project, tags: string[]) =>
    write(
      p.dir,
      "verification/probes/one.js",
      probeSource([restlet, ...tags.map((line) => ` * ${line}`)].join("\n")),
    );
  const slow = (delayMs: number): [Answer, Answer] => [
    { body: { access_token: "tok-abc" }, status: 200 },
    {
      body: { probe: "one", result: { ok: true }, version: "2026.2" },
      delayMs,
      status: 200,
    },
  ];

  it("stops waiting at the limit: exit 1, a message, no result and no draft", () => {
    const p = project();
    withTags(p, ["@timeout 1"]);
    p.script(...slow(1500));
    const result = cli(p, ["run", "one", "--draft"]);
    assert.equal(result.status, 1, result.all);
    assert.match(result.stderr, /one timed out after 1 seconds/);
    assert.match(result.stderr, /may still be running in NetSuite\./);
    assert.match(
      result.stderr,
      /@timeout <seconds> \(up to 300\).*takes effect only after a deploy/,
    );
    assert.equal(result.stdout.includes('"ok"'), false);
    assert.deepEqual(readdirSync(join(p.dir, "docs/verification/results")), []);
  });

  it("does not report drift for a timeout", () => {
    const p = project();
    withTags(p, ["@timeout 1"]);
    write(p.dir, "verification/probes/one.expect.json", '{"ok": true}');
    p.script(...slow(1500));
    const result = cli(p, ["run", "one"]);
    assert.equal(result.status, 1, result.all);
    assert.doesNotMatch(result.all, /DRIFT/);
  });

  it("lets a longer @timeout wait for a slower answer", () => {
    const p = project();
    withTags(p, ["@timeout 5"]);
    p.script(...slow(1500));
    const result = cli(p, ["run", "one"]);
    assert.equal(result.status, 0, result.all);
    assert.match(result.stdout, /"ok": true/);
  });

  // No test waits a real minute, and the CLI has no test-only setting for it:
  // the default is checked where it is read, and the wait is the same code the
  // @timeout cases above exercise.
  it("reads 60 seconds when a probe declares no @timeout", () => {
    const p = project();
    withTags(p, []);
    const [one] = listProbes(join(p.dir, "verification/probes"), []);
    assert.equal(one?.timeoutSeconds, 60);
  });

  it("reports NetSuite's own answer at @timeout 300, not a CLI timeout", () => {
    const p = project();
    withTags(p, ["@timeout 300"]);
    p.script(
      ...ok({
        error: "SSS_TIME_LIMIT_EXCEEDED: Script Execution Time Exceeded.",
      }),
    );
    const result = cli(p, ["run", "one"]);
    assert.equal(result.status, 1, result.all);
    assert.match(
      result.stderr,
      /The runner reported an error: SSS_TIME_LIMIT_EXCEEDED/,
    );
    assert.doesNotMatch(result.stderr, /timed out/);
  });

  it("keeps the HTTP client from giving up before 300 seconds", () => {
    const p = project();
    withTags(p, []);
    p.script(...ok({ result: {}, version: "1" }));
    assert.equal(cli(p, ["run", "one"]).status, 0);
    const [, call] = p.requests() as { dispatcher?: boolean }[];
    assert.equal(call?.dispatcher, true);
  });

  it("can build the patient dispatcher on this Node, so fetch's own 300-second cut-off is lifted", async () => {
    // undici's global dispatcher appears once the first fetch has run. If a Node
    // release removes the symbol or its class, this fails instead of the CLI
    // silently going back to giving up after 300 seconds.
    await fetch("http://127.0.0.1:1").catch(() => {});
    const dispatcher = patientDispatcher();
    assert.equal(typeof dispatcher, "object");
    assert.equal(patientDispatcher(), dispatcher, "it is built once");
  });

  it("states in the probes guide the same grace the CLI waits past 300", () => {
    const probesGuide = readFileSync(join(root, "guide", "probes.md"), "utf8");
    assert.ok(probesGuide.includes(`waits ${graceSeconds} seconds longer`));
  });

  it("refuses a bad @timeout at run and at deploy, before anything is generated or sent", () => {
    const p = project();
    p.script(...ok({ result: {}, version: "1" }));
    for (const lines of [
      ["@timeout"],
      ["@timeout soon"],
      ["@timeout 1.5"],
      ["@timeout 60s"],
      ["@timeout -5"],
      ["@timeout 0"],
      ["@timeout 301"],
      ["@timeout 60 61"],
      ["@timeout 60", "@timeout 90"],
    ]) {
      withTags(p, lines);
      const run = cli(p, ["run", "one"]);
      assert.equal(run.status, 1, lines.join());
      assert.match(run.stderr, /one has invalid tags[\s\S]*@timeout/);
      const deploy = cli(p, ["deploy"]);
      assert.equal(deploy.status, 1, lines.join());
      assert.match(deploy.stderr, /one: @timeout/);
    }
    assert.deepEqual(p.requests(), []);
    assert.equal(existsSync(join(p.dir, "calls.json")), false);
  });

  it("accepts the limits 1 and 300", () => {
    const p = project();
    p.script(...ok({ result: {}, version: "1" }));
    for (const value of ["1", "300"]) {
      withTags(p, [`@timeout ${value}`]);
      assert.equal(cli(p, ["run", "one"]).status, 0, value);
    }
  });

  // A real wait at a ceiling is 60 to 315 seconds, too long for a test run, so
  // the wait and the message are checked where run computes them.
  it("waits the grace past a script type's ceiling, and says how long it waited", () => {
    const probe = (lines: string[]) =>
      parseProbe("one", probeSource(lines.join("\n * ")));
    const restletAt = probe([restlet, "@timeout 300"]);
    const suiteletAt = probe(["@scriptType suitelet"]);
    const below = probe(["@scriptType Suitelet", "@timeout 44"]);
    assert.equal(secondsToWait(restletAt), 300 + graceSeconds);
    assert.equal(secondsToWait(suiteletAt), 45 + graceSeconds);
    assert.equal(secondsToWait(probe([restlet, "@timeout 299"])), 299);
    assert.equal(secondsToWait(below), 44);
    assert.match(
      timedOutMessage(suiteletAt),
      /timed out after 60 seconds.*Its limit is the most a Suitelet probe allows/,
    );
    assert.match(
      timedOutMessage(restletAt),
      /timed out after 315 seconds.*Its limit is the most a RESTlet probe allows/,
    );
    assert.doesNotMatch(timedOutMessage(suiteletAt), /@timeout/);
    assert.match(
      timedOutMessage(below),
      /timed out after 44 seconds.*up to 45/,
    );
  });

  describe("a Suitelet probe, which requestSuitelet gave up on at about 45 seconds at 2026.2", () => {
    const withSuiteletTags = (p: Project, tags: string[]) =>
      write(
        p.dir,
        "verification/probes/one.js",
        probeSource(
          ["@scriptType Suitelet", ...tags.map((line) => ` * ${line}`)].join(
            "\n",
          ),
        ),
      );

    it("reads 45 seconds when it declares no @timeout", () => {
      const p = project();
      withSuiteletTags(p, []);
      const [one] = listProbes(join(p.dir, "verification/probes"), []);
      assert.equal(one?.timeoutSeconds, 45);
    });

    it("refuses a @timeout over 45 at run and at deploy, naming the cut-off", () => {
      const p = project();
      p.script(...ok({ result: {}, version: "1" }));
      withSuiteletTags(p, ["@timeout 46"]);
      const run = cli(p, ["run", "one"]);
      assert.equal(run.status, 1, run.all);
      assert.match(run.stderr, /@timeout "46"[^\n]*1 to 45/);
      assert.match(run.stderr, /requestSuitelet/);
      const deploy = cli(p, ["deploy"]);
      assert.equal(deploy.status, 1, deploy.all);
      assert.match(deploy.stderr, /one: @timeout "46"/);
      assert.deepEqual(p.requests(), []);
    });

    it("accepts 45", () => {
      const p = project();
      p.script(...ok({ result: {}, version: "1" }));
      withSuiteletTags(p, ["@timeout 45"]);
      const result = cli(p, ["run", "one"]);
      assert.equal(result.status, 0, result.all);
    });

    it("tells a timed-out Suitelet probe its own limit, not 300", () => {
      const p = project();
      withSuiteletTags(p, ["@timeout 1"]);
      p.script(...slow(1500));
      const result = cli(p, ["run", "one"]);
      assert.equal(result.status, 1, result.all);
      assert.match(result.stderr, /one timed out after 1 seconds/);
      assert.match(result.stderr, /up to 45/);
      assert.doesNotMatch(result.stderr, /300/);
    });

    it("reports NetSuite's SSS_REQUEST_TIME_EXCEEDED at 45, not a CLI timeout", () => {
      const p = project();
      withSuiteletTags(p, []);
      p.script(
        ...ok({
          error:
            "the Suitelet host call failed: SSS_REQUEST_TIME_EXCEEDED: The host you are trying to connect to has exceeded the maximum allowed response time.",
        }),
      );
      const result = cli(p, ["run", "one"]);
      assert.equal(result.status, 1, result.all);
      assert.match(result.stderr, /SSS_REQUEST_TIME_EXCEEDED/);
      assert.doesNotMatch(result.stderr, /timed out/);
    });

    it("states the Suitelet cut-off in the probes guide", () => {
      const probesGuide = readFileSync(
        join(root, "guide", "probes.md"),
        "utf8",
      );
      assert.match(probesGuide, /`SSS_REQUEST_TIME_EXCEEDED`/);
      assert.ok(probesGuide.includes("from 1 to 45"));
    });
  });
});

describe("module allowlist", () => {
  const restletTags = "@scriptType Restlet";
  const source = (body: string, tags = restletTags) =>
    `/**\n * A probe.\n *\n * ${tags}\n */\n${body}\n`;
  const setup = (body: string, tags = restletTags) => {
    const p = project();
    write(p.dir, "verification/probes/one.js", source(body, tags));
    p.script(...ok({ probe: "one", result: {}, version: "1" }));
    return p;
  };
  const refused = (p: Project) => {
    const run = cli(p, ["run", "one"]);
    assert.equal(run.status, 1, run.all);
    assert.deepEqual(p.requests(), []);
    const deploy = cli(p, ["deploy"]);
    assert.equal(deploy.status, 1, deploy.all);
    return { deploy: deploy.stderr, run: run.stderr };
  };

  it("classifies every module as allowed or writing", () => {
    const entries = Object.entries(moduleClasses);
    assert.ok(entries.length > 20);
    for (const [name, kind] of entries) {
      assert.match(name, /^N\//);
      assert.ok(kind === "allowed" || kind === "writing", name);
    }
    assert.equal(moduleClasses["N/record"], "allowed");
    assert.equal(moduleClasses["N/search"], "allowed");
    assert.equal(moduleClasses["N/email"], "writing");
  });

  it("runs and deploys a probe that imports only allowed modules", () => {
    const p = setup(
      `define(["N/record", "N/search", "N/runtime"], (record, search, runtime) => ({ run() { return {}; } }));`,
    );
    const run = cli(p, ["run", "one"]);
    assert.equal(run.status, 0, run.all);
    const deploy = cli(p, ["deploy"]);
    assert.equal(deploy.status, 0, deploy.all);
  });

  it("allows a literal require of an allowed module, inside define or as an async call", () => {
    const p = setup(
      `define(["require"], (require) => ({ run() { const r = require("N/record"); require(["N/query"], () => {}); return {}; } }));`,
    );
    assert.equal(cli(p, ["run", "one"]).status, 0);
  });

  it("ignores a module named in a comment or a string", () => {
    const p = setup(
      `// define(["N/email"])\ndefine([], () => ({ run() { return "require('N/email')"; } }));`,
    );
    assert.equal(cli(p, ["run", "one"]).status, 0);
  });

  it("refuses a writing module in define, naming the probe, module and tags to add", () => {
    const p = setup(`define(["N/email"], (email) => ({ run() {} }));`);
    const { deploy, run } = refused(p);
    for (const text of [run, deploy]) {
      assert.match(text, /one/);
      assert.match(text, /N\/email/);
      assert.match(text, /@writes/);
      assert.match(text, /above VIEW/);
    }
  });

  it("refuses a writing module reached through require", () => {
    const p = setup(
      `define([], () => ({ run() { return require("N/https"); } }));`,
    );
    assert.match(refused(p).run, /N\/https/);
  });

  it("refuses a module the package does not know with a pre-filled new-issue link, and makes no request", () => {
    const p = setup(`define(["N/madeUp"], (m) => ({ run() {} }));`);
    const { deploy, run } = refused(p);
    for (const text of [run, deploy]) {
      assert.match(text, /N\/madeUp/);
      const link =
        /https:\/\/github\.com\/nemchik\/suitescript-verify\/issues\/new\?\S+/.exec(
          text,
        )?.[0];
      assert.ok(link, text);
      const url = new URL(link);
      assert.match(url.searchParams.get("body") ?? "", /N\/madeUp/);
      assert.match(
        url.searchParams.get("body") ?? "",
        /2\.\d+\.\d+|\d+\.\d+\.\d+/,
      );
      assert.match(text, /ask the person/i);
    }
  });

  it("puts nothing but the module name and version in the link", () => {
    const p = setup(
      `define(["N/madeUp"], (m) => ({ run() { return "secret-token-123"; } }));`,
      `${restletTags}\n * @param secretParam ^x$`,
    );
    const link = /issues\/new\?\S+/.exec(refused(p).run)?.[0] ?? "";
    assert.doesNotMatch(decodeURIComponent(link), /secret|one\b/);
  });

  it("refuses a module that is not an N/ module, with no link", () => {
    const p = setup(
      `define(["./helper", "/SuiteScripts/x"], () => ({ run() {} }));`,
    );
    const { run } = refused(p);
    assert.match(run, /\.\/helper/);
    assert.doesNotMatch(run, /issues\/new/);
  });

  it("refuses a require whose module name is not a literal", () => {
    for (const body of [
      `define(["N/record"].concat("N/email"), () => ({ run() {} }));`,
      `define("one", ["N/record"].concat("N/email"), () => ({ run() {} }));`,
      `define([], () => ({ run() { return require(["N/record"].concat("N/email"), () => {}); } }));`,
      `define([], () => ({ run() { return require("N/record".replace("record", "email")); } }));`,
      `define([], () => ({ run() { return require("N/record" && "N/email"); } }));`,
      `define([], () => ({ run() { const n = "N/record"; return require(n); } }));`,
      `define([], () => ({ run() { return require("N/" + "record"); } }));`,
      `define([], () => ({ run() { return require(\`N/\${x}\`); } }));`,
      `define([], () => ({ run() { return require(["N/record", name]); } }));`,
    ]) {
      const p = setup(body);
      assert.match(refused(p).run, /not a literal/, body);
    }
  });

  it("refuses define dependencies that are not a literal list of strings", () => {
    for (const body of [
      `const deps = ["N/record"];\ndefine(deps, () => ({ run() {} }));`,
      `define(["N/rec" + "ord"], () => ({ run() {} }));`,
    ]) {
      const p = setup(body);
      assert.match(refused(p).run, /not a literal/, body);
    }
  });

  const probe = (body: string) =>
    `define(["require"], (require) => ({ run() { ${body} } }));`;

  it("refuses a require it cannot follow: renamed, stored, passed on or used through a property", () => {
    for (const body of [
      probe(`const r = require; r(["N/email"]);`),
      probe(`let r; r = require; r("N/email");`),
      probe(`const { load } = { load: require }; load("N/email");`),
      probe(`const tools = { require }; tools.require("N/email");`),
      probe(`const [r] = [require]; r("N/email");`),
      probe(`helper(require);`),
      probe(`return \`\${[require][0]("N/email")}\`;`),
      probe(`require.promise(["N/email"]);`),
      probe(`require?.("N/email");`),
      probe(`(0, require)("N/email");`),
      probe(`require("require")("N/email");`),
      `define(["require"], (r) => ({ run() { r(["N/email"]); } }));`,
      `define("one", ["N/record", "require"], function (record, load) { return { run() { load("N/email"); } }; });`,
      `define(["require"], ({ call }) => ({ run() {} }));`,
      `define(["require"], (...all) => ({ run() { all[0]("N/email"); } }));`,
      `define((r) => ({ run() { r("N/email"); } }));`,
      `define(["N/log","require"], (function (log, req) { return { run() { req("N/email"); } }; }));`,
      `define(["require"], ((r) => ({ run() { r("N/email"); } })));`,
      `define(["require"], ((async r => ({ run() { r("N/email"); } }))));`,
      `define("one", ["require"], (((function load(r) { return { run() { r("N/email"); } }; }))));`,
      `define(((r) => ({ run() { r("N/email"); } })));`,
    ]) {
      const p = setup(body);
      const run = cli(p, ["run", "one"]);
      assert.equal(run.status, 1, body);
      assert.match(run.stderr, /one uses require other than by calling/, body);
      assert.match(run.stderr, /@writes/, body);
      assert.deepEqual(p.requests(), []);
    }
    const p = setup(probe(`const r = require; r(["N/email"]);`));
    assert.match(refused(p).deploy, /one uses require other than by calling/);
  });

  it("refuses a define it cannot follow", () => {
    for (const body of [
      `define?.(["N/email"], () => ({ run() {} }));`,
      `(define)(["N/email"], () => ({ run() {} }));`,
      `(0, define)(["N/email"], () => ({ run() {} }));`,
      `const d = define;\nd(["N/email"], () => ({ run() {} }));`,
    ]) {
      const p = setup(body);
      const run = cli(p, ["run", "one"]);
      assert.equal(run.status, 1, body);
      assert.match(run.stderr, /one uses define other than by calling/, body);
      assert.deepEqual(p.requests(), []);
    }
  });

  it("refuses to hand require to a callback that is not written inline, and says to write it inline", () => {
    for (const body of [
      `define(["require"], factory);`,
      `define((function () { return ["N/email"]; })(), () => ({ run() {} }));`,
      `define(function () { return ["N/email"]; }(), () => ({ run() {} }));`,
      `define({ list: ["N/email"] }.list, () => ({ run() {} }));`,
      `define(["N/log", "require"], (factory));`,
      `define(["require"], makeFactory("N/email"));`,
      `define(["require"], (function () { return factory; })());`,
      `define(["require"], (function (req) {}, factory));`,
      `define(["require"], ((req) => ({ run() {} })).bind(null, other));`,
    ]) {
      const p = setup(body);
      const run = cli(p, ["run", "one"]);
      assert.equal(run.status, 1, body);
      assert.match(run.stderr, /Write the callback inline/, body);
      assert.match(run.stderr, /@writes/, body);
      assert.doesNotMatch(run.stderr, /other than by calling/, body);
      assert.deepEqual(p.requests(), []);
    }
  });

  it("allows a require called by its own name, however the probe is written", () => {
    for (const body of [
      probe(`return typeof require === "function";`),
      probe(`return { require: 1, typeof: typeof require };`),
      probe(`return context.require; // const r = require`),
      probe(`require(["N/query"], (query) => query); return {};`),
      probe(`return [require("N/query",), require(["N/query",],)];`),
      `define("one", ["N/record",], () => ({ run() {} }),);`,
      `if (typeof define === "function" && define.amd) define([], () => ({ define: 1, run() {} }));`,
      `define(["N/record", "require", "exports"], function (record, require, exports) { exports.run = () => require("N/query"); });`,
      `define(["require"], async require => ({ run() { return require("N/query"); } }));`,
      `define(["N/record", "require"], (record) => ({ run() {} }));`,
      `define(["N/record", "require"], ({ Type }, require) => ({ run() {} }));`,
      `define((require, exports, module) => { exports.run = () => require("N/query"); });`,
      `define(["N/record"], function () { return { run() {} }; });`,
      `define(["N/record"], factory);\nfunction factory(record) { return { run() {} }; }`,
      `define({ run() {} });`,
      `define(["require"], { run() {} });`,
      `define(["N/log", "require"], (function (log, require) { return { run() { require("N/query"); } }; }));`,
      `define(["require"], ((require) => ({ run() { return require("N/query"); } })));`,
      `define(["require"], (((async require => ({ run() { return require("N/query"); } })))));`,
      `define(["N/record", "require"], ((record) => ({ run() {} })));`,
      `define((function (require, exports) { exports.run = () => require("N/query"); }));`,
      `define((() => ({ run() {} })));`,
      `define(["require"], ({ run() {} }));`,
      probe(`return \`\${1 ? \`these require a role\` : ""} require\`;`),
    ]) {
      const p = setup(body);
      const run = cli(p, ["run", "one"]);
      assert.equal(run.status, 0, `${body}\n${run.all}`);
    }
  });

  it("reads past regular expressions, divisions, comments and line ends to the module behind them", () => {
    const load = 'require("N/email");';
    const hidden = [
      "if (x) /'/.test(x); LOAD //'",
      "while (x) /`/.test(x); LOAD //`",
      'for (const y of x) /"/.test(y); LOAD //"',
      "if (x) /[/*]/.test(x); LOAD /* */",
      "if ((x)) /'/.test(x); LOAD x = '';",
      "const y = 1 / 2; LOAD 3 / 1;",
      "let i = 1; i++ / 2; LOAD 3 / 1;",
      "o.in / 2; LOAD 3 / 1;",
      "1..\nin / 2; LOAD 3 / 1;",
      "1.5. in / 2; LOAD 3 / 1;",
      ".5.in / 2; LOAD 3 / 1;",
      `x = {...5. in /"/}; LOAD //"`,
      `x = [....5, .../"/.source]; LOAD //"`,
      `x = a?.5:/"/; LOAD //"`,
      "x = a?.in / 2; LOAD 3 / 1;",
      "x = 1..toString() / 2; LOAD 3 / 1;",
      "017.in / 2; LOAD 3 / 1;",
      "o.if(x) / 2; LOAD 3 / 1;",
      "é / 2; LOAD 3 / 1;",
      "/a/ / 2; LOAD 3 / 1;",
      `\`\${x}\` / 2; LOAD 3 / 1;`,
      "// note\rLOAD",
      "// note\u2028LOAD",
    ].map((body) => probe(body.replace("LOAD", load)));
    for (const body of hidden) {
      const run = cli(setup(body), ["run", "one"]);
      assert.equal(run.status, 1, body);
      assert.match(run.stderr, /one imports N\/email, which can write/, body);
      assert.doesNotMatch(run.stderr, /cannot be read for certain/, body);
    }
  });

  it("refuses a probe whose text it cannot read for certain, and names the line", () => {
    for (const body of [
      "if (x) {}\n/'/.test(x);",
      "const y = {} / 2;",
      `let a\n/"/.test(b); require("N/email") //"`,
      `var a, b\n/"/.test(b); require("N/email") //"`,
      `x: for (;;) { break x\n/"/.test(b); require("N/email") //"\n}`,
      `x: for (;;) { continue x /*\n*/ /"/.test(b); require("N/email") //"\n}`,
      `a\n++/"/.lastIndex; require("N/email") //"`,
      `a\n--/"/.lastIndex; require("N/email") //"`,
      "yield / 2;",
      "const y = 'a\nb';",
      "const y = /a\n/;",
      "const y = `a;",
      "x = 1; /* a",
      "x = 1; <!-- a",
      "x = 1;\n/* a */ --> a",
      'requ\\u0069re("N/email");',
    ]) {
      const p = setup(
        `define(["require"], (require) => ({ run() {\n${body} } }));`,
      );
      const run = cli(p, ["run", "one"]);
      assert.equal(run.status, 1, body);
      assert.match(run.stderr, /cannot be read for certain at line \d+/, body);
      assert.deepEqual(p.requests(), []);
    }
    const p = setup(probe("\nconst y = {} / 2;"));
    assert.match(refused(p).deploy, /read for certain at line 7/);
  });

  it("allows ordinary regular expressions, divisions and strings", () => {
    const p = setup(
      probe(`
      const half = (1 + 2) / 2 / [4][0] / half.of / 2;
      const quoted = "a".replace(/["'\\\`]/g, "") + 'it\\'s' + "one \\\n two";
      const found = [/[/]/, /\\//].map((one) => /'/.test(quoted) || one.test("/*"));
      if (/^\\d+$/.test(quoted)) return /"/;
      while (n --> 0) half / 3;
      const more = 0x1f / 2 + 1e3 / 2 + 1_000 / 2 + .5 / 2 + 7n / 2n + 1.5.toFixed(1) / 2;
      const text = \`\${half / 2} it's \${ { a: 1 }.a }\`;
      switch (half) { case /a/: break; } // it's
      return { found, text };
    `),
    );
    const run = cli(p, ["run", "one"]);
    assert.equal(run.status, 0, run.all);
  });

  it("does not apply to a probe that declares @writes or a level above VIEW", () => {
    for (const tag of ["@writes", "@permission LIST_CUSTJOB CREATE"]) {
      const p = setup(
        `define(["N/email"], () => ({ run() {} }));`,
        `${restletTags}\n * ${tag}`,
      );
      p.script(...ok({ probe: "one", result: {}, version: "1" }));
      const run = cli(p, ["run", "one"]);
      assert.equal(run.status, 0, run.all);
      assert.doesNotMatch(run.stderr, /N\/email/);
      assert.equal(cli(p, ["deploy"]).status, 0);
    }
  });
});

describe("writing probes", () => {
  const restletTag = "@scriptType Restlet";
  const suiteletTag = "@scriptType Suitelet";
  const withProbe = (p: Project, slug: string, ...tags: string[]) =>
    write(
      p.dir,
      `verification/probes/${slug}.js`,
      probeSource(tags.map((tag) => ` * ${tag}`).join("\n")),
    );
  const approve = (p: Project, typed: string) =>
    cli(p, ["deploy", "--approved"], fakeTerminal([typed], p.env));
  const deployed = (p: Project) => existsSync(join(p.dir, "calls.json"));

  it("writes CREATE, EDIT and FULL into the probe's execution role", () => {
    const p = project();
    withProbe(
      p,
      "a",
      suiteletTag,
      "@permission LIST_CUSTJOB CREATE",
      "@permission LIST_EMPLOYEE EDIT",
      "@permission LIST_CONTACT FULL",
      "@permission LIST_CLASS VIEW",
    );
    assert.equal(cli(p, ["deploy"]).status, 0);
    const role = calls(p).objects.find(
      (o) => o.includes("<name>ssv exec ") && o.includes("LIST_CUSTJOB"),
    );
    assert.ok(role);
    for (const [key, level] of [
      ["LIST_CUSTJOB", "CREATE"],
      ["LIST_EMPLOYEE", "EDIT"],
      ["LIST_CONTACT", "FULL"],
      ["LIST_CLASS", "VIEW"],
    ]) {
      assert.match(
        role,
        new RegExp(
          `<permkey>${key}</permkey>\\s*<permlevel>${level}</permlevel>`,
        ),
      );
    }
  });

  it("runs a Suitelet probe with @writes through the runner, which sends it to its slot", () => {
    const p = project();
    withProbe(p, "mail", suiteletTag, "@writes");
    p.script(...ok({ probe: "mail", result: { ok: true }, version: "1" }));
    const run = cli(p, ["run", "mail"]);
    assert.equal(run.status, 0, run.all);
    assert.equal(p.requests().length, 2);
  });

  it("sends every writing RESTlet probe to its slot (the gate follows the set, not the declared permissions), and runs one that does not write in the runner", () => {
    const p = project();
    withProbe(p, "edit", restletTag, "@permission LIST_CUSTJOB EDIT");
    withProbe(p, "mail", restletTag, "@writes");
    withProbe(p, "plain", restletTag);
    assert.equal(cli(p, ["deploy"]).status, 0);
    let ran = 0;
    const slots: string[] = [];
    const probe = { run: () => ran++ };
    const runner = load<{
      post: (body: object) => { error?: string; scriptType?: string };
    }>(
      calls(p).runner.join(""),
      sandbox,
      {
        requestSuitelet: (o: { deploymentId: string }) => {
          slots.push(o.deploymentId);
          return {
            body: JSON.stringify({ result: 1 }),
            code: 200,
            headers: { "x-ssv-mode": "wrapped" },
          };
        },
      },
      probe,
    );
    assert.equal(runner.post({ probe: "mail" }).scriptType, "RESTlet");
    assert.equal(runner.post({ probe: "edit" }).scriptType, "RESTlet");
    assert.equal(slots.length, 2);
    assert.notEqual(slots[0], slots[1]);
    assert.equal(ran, 0);
    assert.equal(runner.post({ probe: "plain" }).scriptType, "RESTlet");
    assert.equal(ran, 1);
  });

  it("lifts the module allowlist for a writing probe only", () => {
    const p = project();
    for (const [slug, writes] of [
      ["mail", " * @writes\n"],
      ["read", ""],
    ]) {
      write(
        p.dir,
        `verification/probes/${slug}.js`,
        `/**\n * @scriptType Suitelet\n${writes} */\ndefine(["N/email"], () => ({ run() {} }));\n`,
      );
    }
    const result = cli(p, ["deploy"]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /- read: .*N\/email/);
    assert.doesNotMatch(result.stderr, /- mail:/);
  });

  describe("the deploy approval", () => {
    const writers = (p: Project) => {
      withProbe(p, "mail", suiteletTag, "@writes");
      withProbe(
        p,
        "cust",
        suiteletTag,
        "@permission LIST_CUSTJOB CREATE",
        "@permission LIST_EMPLOYEE VIEW",
      );
      withProbe(p, "read", suiteletTag, "@permission LIST_EMPLOYEE VIEW");
    };

    it("prints a table of writing probes with both flags, and names the highest level in the dry run", () => {
      const p = project();
      writers(p);
      const result = cli(p, ["deploy"]);
      assert.equal(result.status, 0, result.all);
      assert.match(result.stdout, /Writing probes this deploy includes:/);
      assert.match(result.stdout, /Probe\s+Permission\s+Level\s+Flags/);
      assert.match(
        result.stdout,
        /cust\s+LIST_CUSTJOB\s+CREATE\s+standard-record write/,
      );
      assert.match(result.stdout, /mail\s+-\s+-\s+write with no permission/);
      assert.doesNotMatch(result.stdout, /read\s+LIST_EMPLOYEE/);
      // Every permission the role holds is listed: the VIEW key too, and the scratch area's.
      assert.match(result.stdout, /cust\s+LIST_EMPLOYEE\s+VIEW\s*$/m);
      for (const probe of ["cust", "mail"]) {
        assert.match(
          result.stdout,
          new RegExp(
            String.raw`${probe}\s+LIST_FILECABINET\s+FULL\s+scratch area`,
          ),
        );
        assert.match(
          result.stdout,
          new RegExp(
            String.raw`${probe}\s+customrecord_suitescript_verify_sc\s+FULL\s+scratch area`,
          ),
        );
      }
      assert.match(
        result.stdout,
        /do not raise the word to type, which counts only the levels a probe declares/,
      );
      assert.match(
        result.stdout,
        /types CREATE to approve it \(the highest level among the writing probes included\)/,
      );
    });

    it("says no writing probes are included, and names VIEW, when none writes", () => {
      const p = project();
      withProbe(p, "read", suiteletTag, "@permission LIST_EMPLOYEE VIEW");
      const result = cli(p, ["deploy"]);
      assert.match(result.stdout, /Writing probes: none\./);
      assert.match(
        result.stdout,
        /types VIEW to approve it \(no writing probes are included\)/,
      );
    });

    const words: [string, string[][]][] = [
      ["WRITES", [["@writes"]]],
      ["WRITES", [["@writes", "@permission LIST_CUSTJOB VIEW"]]],
      ["CREATE", [["@writes"], ["@permission LIST_CUSTJOB CREATE"]]],
      [
        "EDIT",
        [
          ["@permission LIST_CUSTJOB CREATE"],
          ["@permission LIST_EMPLOYEE EDIT"],
        ],
      ],
      [
        "FULL",
        [
          ["@permission LIST_CUSTJOB EDIT", "@permission LIST_EMPLOYEE FULL"],
          ["@writes"],
        ],
      ],
    ];
    words.forEach(([word, probes], n) => {
      it(`asks for ${word} and deploys only when it is typed exactly (case ${n + 1})`, () => {
        const p = project();
        probes.forEach((tags, i) => {
          withProbe(p, `p${i}`, suiteletTag, ...tags);
        });
        const wrong = approve(p, word === "FULL" ? "EDIT" : "FULL");
        assert.equal(wrong.status, 1);
        assert.match(wrong.stderr, /Not confirmed\. Nothing was changed\./);
        assert.equal(deployed(p), false);
        const right = approve(p, word);
        assert.equal(right.status, 0, right.all);
        assert.match(
          right.stdout,
          new RegExp(
            `including the writing probes above\\. Type ${word} to continue: `,
          ),
        );
        assert.deepEqual(calls(p).args, ["project:deploy"]);
      });
    });

    it("deploys nothing for DEPLOY, a lower word or an empty answer when a probe writes", () => {
      const p = project();
      writers(p);
      for (const typed of ["DEPLOY", "VIEW", "WRITES", "create", ""]) {
        const result = approve(p, typed);
        assert.equal(result.status, 1, typed);
        assert.equal(deployed(p), false, typed);
      }
    });

    it("refuses without a terminal, before touching anything", () => {
      const p = project();
      writers(p);
      const result = cli(p, ["deploy", "--approved"]);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /needs the user at a terminal/);
      assert.equal(deployed(p), false);
    });
  });
});
