import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { fakeAccount, scratchFolder } from "./fixtures/fake-account.ts";
import { load } from "./fixtures/load.ts";
import { fakeTerminal } from "./fixtures/terminal.ts";

/**
 * Cleanup's reserved emptying action, the inactive execution roles, the
 * footprint inventory and doctor's count line and warnings. Driven through the
 * built CLI in a temporary project with a fake SuiteCloud CLI (which answers
 * `object:list` and `file:list` from canned text) and a fake NetSuite.
 */
const root = join(import.meta.dirname, "..");
const bin = join(root, "dist", "bin", "suitescript-verify.js");
const fake = pathToFileURL(
  join(import.meta.dirname, "fixtures", "fake-netsuite.mjs"),
).href;
const temps: string[] = [];
after(() => {
  for (const dir of temps) rmSync(dir, { force: true, recursive: true });
});

const write = (dir: string, file: string, text: string) => {
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), text);
};

const probeSource = (tags: string[]) =>
  `/**\n * A probe.\n *\n * @NApiVersion 2.1\n${tags.map((t) => ` * ${t}`).join("\n")}\n */\ndefine([], () => ({ run() { return { ok: true }; } }));\n`;

/** The fake SuiteCloud CLI: listings answer from `objects.txt` and `files.json`; a deploy records what it saw, and how many NetSuite requests came before it. */
const fakeCli = (dir: string) => `const fs = require("node:fs");
const path = require("node:path");
const dir = ${JSON.stringify(dir)};
const command = process.argv[2];
const read = (f) => (fs.existsSync(path.join(dir, f)) ? fs.readFileSync(path.join(dir, f), "utf8") : "");
if (command === "object:list" || command === "file:list") {
  fs.appendFileSync(path.join(dir, "lists.log"), JSON.stringify(process.argv.slice(2)) + "\\n");
  if (command === "object:list") process.stdout.write(read("objects.txt"));
  else {
    const folder = process.argv[process.argv.indexOf("--folder") + 1];
    process.stdout.write(JSON.parse(read("files.json") || "{}")[folder] ?? "");
  }
  process.exit(0);
}
const cabinet = path.join(process.cwd(), "src", "FileCabinet");
const objects = path.join(process.cwd(), "src", "Objects");
const list = (d) =>
  fs.existsSync(d) ? fs.readdirSync(d, { recursive: true }).map(String) : [];
const read2 = (suffix) => list(cabinet)
  .filter((f) => f.endsWith(suffix))
  .map((f) => fs.readFileSync(path.join(cabinet, f), "utf8"));
const dry = process.argv.includes("--dryrun");
process.stdout.write([
  dry ? "PREVIEW SUMMARY" : "DEPLOY SUMMARY",
  "Account: Example Co",
  "Account ID: TSTDRV0000000",
  "Project: suitescript-verify",
  "",
].join("\\n"));
fs.writeFileSync(path.join(dir, "calls.json"), JSON.stringify({
  args: process.argv.slice(2),
  objects: list(objects).map((f) => fs.readFileSync(path.join(objects, f), "utf8")),
  requestsBefore: read("requests.log").split("\\n").filter(Boolean).length,
  restletHost: read2("restlethost.js"),
  runner: read2("restlet.js"),
  scratch: read2("scratch.js"),
  suitelet: read2("suitelet.js"),
}));
process.exit(Number(process.env.FAKE_DEPLOY_STATUS || 0));`;

type Project = {
  dir: string;
  env: Record<string, string>;
  requests: () => { body: string; url: string }[];
  script: (answers: object) => void;
};

function project(): Project {
  const dir = mkdtempSync(join(tmpdir(), "suitescript-verify-cleanup-"));
  temps.push(dir);
  write(
    dir,
    "node_modules/@oracle/suitecloud-cli/src/suitecloud.js",
    fakeCli(dir),
  );
  const { privateKey } = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  const keyPath = join(dir, "runner-private.pem");
  writeFileSync(keyPath, privateKey.export({ format: "pem", type: "pkcs8" }));
  const scriptFile = join(dir, "fake-netsuite.json");
  const logFile = join(dir, "requests.log");
  writeFileSync(scriptFile, "{}");
  for (const sub of ["verification/sdf", "verification/probes"]) {
    mkdirSync(join(dir, sub), { recursive: true });
  }
  write(dir, "verification/sdf/project.json", '{"defaultAuthId":"x"}');
  return {
    dir,
    env: {
      FAKE_NETSUITE_LOG: logFile,
      FAKE_NETSUITE_SCRIPT: scriptFile,
      NODE_OPTIONS: `--import=${fake}`,
      SUITESCRIPT_VERIFY_ACCOUNT: "1234567_SB1",
      SUITESCRIPT_VERIFY_CERTIFICATE_ID: "cert-runner-id",
      SUITESCRIPT_VERIFY_CLIENT_ID: "client-id-0001",
      SUITESCRIPT_VERIFY_PRIVATE_KEY_PATH: keyPath,
      SUITESCRIPT_VERIFY_SDF_CERTIFICATE_ID: "cert-sdf-id",
      SUITESCRIPT_VERIFY_SDF_PRIVATE_KEY_PATH: join(dir, "sdf-private.pem"),
    },
    requests: () =>
      existsSync(logFile)
        ? readFileSync(logFile, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line))
        : [],
    script: (answers) => writeFileSync(scriptFile, JSON.stringify(answers)),
  };
}

function cli(
  p: Project,
  args: string[],
  env: Record<string, string> = {},
  cwd = p.dir,
) {
  const base: NodeJS.ProcessEnv = { ...process.env };
  delete base.SUITECLOUD_CLI_ACCEPT_LICENSE;
  for (const name of Object.keys(base)) {
    if (name.startsWith("SUITESCRIPT_VERIFY_")) delete base[name];
  }
  const result = spawnSync(process.execPath, [bin, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...base, ...p.env, ...env },
    input: "",
  });
  return {
    all: `${result.stdout}${result.stderr}`,
    status: result.status,
    stderr: result.stderr,
    stdout: result.stdout,
  };
}

/** Runs the command at a fake terminal that types CLEANUP. */
const approvedCleanup = (p: Project, extra: Record<string, string> = {}) =>
  cli(p, ["cleanup", "--approved"], {
    ...fakeTerminal(["CLEANUP"], { NODE_OPTIONS: p.env.NODE_OPTIONS ?? "" }),
    ...extra,
  });

const calls = (p: Project) =>
  JSON.parse(readFileSync(join(p.dir, "calls.json"), "utf8")) as {
    args: string[];
    objects: string[];
    requestsBefore: number;
    restletHost: string[];
    runner: string[];
    scratch: string[];
    suitelet: string[];
  };

const token = { body: { access_token: "tok-abc" }, status: 200 };
const runnerId = "suitescript_verify";
const folder = "/SuiteScripts/suitescript-verify";
const slot = (i: number) => `customdeploy_${runnerId}_s${i}`;

describe("cleanup's emptying action", () => {
  it("is called before the deploy that switches everything off, and the answer is reported", () => {
    const p = project();
    p.script({
      restlet: {
        body: { emptyScratch: { files: 2, records: 3 } },
        status: 200,
      },
      token,
    });
    const result = approvedCleanup(p);
    assert.equal(result.status, 0, result.all);
    assert.match(
      result.stdout,
      /3 record\(s\), 2 file\(s\) and 0 folder\(s\) deleted/,
    );
    const sent = p.requests().filter((r) => !r.url.includes("/oauth2/"));
    assert.equal(sent.length, 1);
    assert.deepEqual(JSON.parse(sent[0]?.body ?? ""), { emptyScratch: true });
    // The request was already made when the deploy ran.
    assert.equal(calls(p).requestsBefore >= 2, true);
    assert.deepEqual(calls(p).args, ["project:deploy"]);
  });

  it("is never sent in a dry run, which still lists the footprint", () => {
    const p = project();
    assert.equal(cli(p, ["cleanup"]).status, 0);
    assert.equal(p.requests().length, 0);
    assert.deepEqual(calls(p).args, ["project:deploy", "--dryrun"]);
  });

  it("warns, then still switches everything off, when the runner cannot empty the area (a runner that predates the action)", () => {
    const p = project();
    p.script({
      restlet: { body: { error: "unknown probe", known: [] }, status: 200 },
      token,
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
    p.script({
      restlet: {
        body: { emptyScratch: { error: "file 5: Error: locked", failed: 1 } },
        status: 200,
      },
      token,
    });
    const result = approvedCleanup(p);
    assert.equal(result.status, 0, result.all);
    assert.match(
      result.stdout,
      /WARNING: Could not empty .*file 5: Error: locked/,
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
        p.script({ restlet: { body, status: 200 }, token });
        const result = approvedCleanup(p);
        assert.equal(result.status, 0, result.all);
        assert.match(result.stdout, shown);
        assert.doesNotMatch(result.all, /someone|7654321|99901/);
      }
    }
  });

  it("exits non-zero only when the switch-off deploy itself fails", () => {
    const p = project();
    p.script({
      restlet: { body: { error: "unknown probe", known: [] }, status: 200 },
      token,
    });
    const result = approvedCleanup(p, { FAKE_DEPLOY_STATUS: "1" });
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

  it("is the runner's reserved body, answered through the scratch-only slot", () => {
    const p = project();
    assert.equal(cli(p, ["deploy"]).status, 0);
    const scratchSlot =
      /scratchDeploymentId: "([^"]+)"/.exec(calls(p).runner.join(""))?.[1] ??
      "";
    const seen: string[] = [];
    const runner = load<{ post: (b: object) => unknown }>(
      calls(p).runner.join(""),
      {
        EnvType: { SANDBOX: "SANDBOX" },
        envType: "SANDBOX",
        getCurrentScript: () => ({ getRemainingUsage: () => 5000 }),
        version: "2026.2",
      },
      {
        requestSuitelet: (o: { deploymentId: string; urlParams: object }) => {
          seen.push(`${o.deploymentId} ${JSON.stringify(o.urlParams)}`);
          return {
            body: JSON.stringify({ emptyScratch: { files: 0, records: 1 } }),
            code: 200,
            headers: {},
          };
        },
      },
    );
    assert.deepEqual(runner.post({ emptyScratch: true }), {
      emptyScratch: { files: 0, records: 1 },
    });
    assert.deepEqual(seen, [`${scratchSlot} {"emptyScratch":"1"}`]);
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
    p.script({
      restlet: {
        body: { emptyScratch: { files: 0, records: 0 } },
        status: 200,
      },
      token,
    });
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
    p.script({
      restlet: {
        body: { emptyScratch: { files: 0, records: 0 } },
        status: 200,
      },
      token,
    });
    const done = approvedCleanup(p);
    assert.equal(done.status, 0, done.all);
    assert.match(done.all, /DEPLOY SUMMARY/);
    assert.doesNotMatch(done.all, leaks);
  });

  it("reports the folders the emptying deleted", () => {
    const p = project();
    p.script({
      restlet: {
        body: { emptyScratch: { files: 2, folders: 1, records: 3 } },
        status: 200,
      },
      token,
    });
    const result = approvedCleanup(p);
    assert.match(
      result.stdout,
      /3 record\(s\), 2 file\(s\) and 1 folder\(s\) deleted/,
    );
  });
});

describe("doctor's footprint lines", () => {
  /** A project whose deployed runner passes its self-check, as the fake NetSuite answers it. */
  function healthy(suiteql: object[]) {
    const p = project();
    assert.equal(cli(p, ["deploy"]).status, 0);
    const runner = calls(p).runner.join("");
    const build = /build: "([0-9a-f]{12})"/.exec(runner)?.[1];
    const packageVersion = /packageVersion: "([^"]+)"/.exec(runner)?.[1];
    p.script({
      restlet: {
        body: {
          selfCheck: {
            build,
            host: { build, packageVersion, probes: [], sandbox: true },
            packageVersion,
            permissions: {
              ADMI_LOGIN_OAUTH2: "FULL",
              ADMI_RESTWEBSERVICES: "FULL",
            },
            probes: [],
            role: "customrole_suitescript_verify",
            sandbox: true,
          },
        },
        status: 200,
      },
      suiteql,
      token,
    });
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
        [`${folder}/probes`]: `${folder}/probes/gone.js\n${folder}/probes/old.js\n`,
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
    assert.equal(cli(p, ["deploy"]).status, 0);
    p.script({
      restlet: {
        body: {
          "o:errorDetails": [{ "o:errorCode": "SSS_INVALID_SCRIPTLET_ID" }],
        },
        status: 404,
      },
      token,
    });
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
    p.script({
      restlet: { body: { title: "gone" }, status: 404 },
      token,
    });
    write(
      p.dir,
      "files.json",
      JSON.stringify({
        [`${folder}/probes`]: `${folder}/probes/gone.js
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
