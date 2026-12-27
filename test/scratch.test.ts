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
import { fakeAccount } from "./fixtures/fake-account.ts";
import { fakeNetSuite, load } from "./fixtures/load.ts";
import { installSuitecloud } from "./fixtures/suitecloud.ts";
import { fakeTerminal } from "./fixtures/terminal.ts";

/**
 * The scratch area: what a deploy writes for it, the permissions writing
 * probes get, and what the generated hosts do with it. Driven through the
 * built CLI in a temporary project with a fake SuiteCloud CLI and fake `N/`
 * modules, like run-probe.test.ts.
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

const fakeCli = (dir: string) => `const fs = require("node:fs");
const path = require("node:path");
const cabinet = path.join(process.cwd(), "src", "FileCabinet");
const objects = path.join(process.cwd(), "src", "Objects");
const list = (d) =>
  fs.existsSync(d) ? fs.readdirSync(d, { recursive: true }).map(String) : [];
const read = (suffix) => list(cabinet)
  .filter((f) => f.endsWith(suffix))
  .map((f) => fs.readFileSync(path.join(cabinet, f), "utf8"));
fs.writeFileSync(${JSON.stringify(join(dir, "calls.json"))}, JSON.stringify({
  files: list(cabinet),
  objects: list(objects).map((f) => fs.readFileSync(path.join(objects, f), "utf8")),
  restletHost: read("restlethost.js"),
  scratch: read("scratch.js"),
  runner: read("restlet.js"),
  suitelet: read("suitelet.js"),
}));`;

type Project = {
  dir: string;
  env: Record<string, string>;
  requests: () => { body: string; url: string }[];
  script: (token: unknown, restlet: unknown) => void;
};

function project(): Project {
  const dir = mkdtempSync(join(tmpdir(), "suitescript-verify-scratch-"));
  temps.push(dir);
  installSuitecloud(dir, fakeCli(dir));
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
    script: (token, restlet) =>
      writeFileSync(scriptFile, JSON.stringify({ restlet, token })),
  };
}

function cli(p: Project, args: string[], env: Record<string, string> = {}) {
  const base: NodeJS.ProcessEnv = { ...process.env };
  delete base.SUITECLOUD_CLI_ACCEPT_LICENSE;
  for (const name of Object.keys(base)) {
    if (name.startsWith("SUITESCRIPT_VERIFY_")) delete base[name];
  }
  const result = spawnSync(process.execPath, [bin, ...args], {
    cwd: p.dir,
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

const calls = (p: Project) =>
  JSON.parse(readFileSync(join(p.dir, "calls.json"), "utf8")) as {
    files: string[];
    objects: string[];
    restletHost: string[];
    scratch: string[];
    runner: string[];
    suitelet: string[];
  };

const suitelet = "@scriptType Suitelet";
const restlet = "@scriptType Restlet";
const recordType = "customrecord_suitescript_verify_sc";
const slot = (index: number) => `customdeploy_suitescript_verify_s${index}`;
const runtimeAt = (deploymentId: string) => ({
  EnvType: { PRODUCTION: "PRODUCTION", SANDBOX: "SANDBOX" },
  envType: "SANDBOX",
  getCurrentScript: () => ({ deploymentId, getRemainingUsage: () => 5000 }),
  // The role holds every permission of the set at FULL (the scratch area's), as a writing probe's role does.
  getCurrentUser: () => ({ getPermission: () => 4 }),
  Permission: { CREATE: 2, EDIT: 3, FULL: 4, NONE: 0, VIEW: 1 },
  version: "2026.2",
});

const hex = "[0-9a-f]{8}";
const prefixPattern = new RegExp(`^ssv-[0-9a-z]{8}${hex}-$`);
/** A scratch item's name for a run that started `ageMs` ago. */
const runName = (ageMs: number, rest: string) =>
  `ssv-${(Date.now() - ageMs).toString(36).padStart(8, "0")}${"0".repeat(8)}-${rest}`;

describe("deploy writes the scratch area", () => {
  it("writes a scratch record type with permission-list access, the scratch folder's marker file and the scratch module", () => {
    const p = project();
    assert.equal(cli(p, ["deploy"]).status, 0);
    const call = calls(p);
    const record = call.objects.find((o) => o.startsWith("<customrecordtype"));
    assert.ok(record);
    assert.match(
      record,
      new RegExp(`<customrecordtype scriptid="${recordType}">`),
    );
    assert.match(record, /<accesstype>USEPERMISSIONLIST<\/accesstype>/);
    assert.doesNotMatch(record, /enablemailmerge/);
    // The scratch-only role is always planned, so even with no writing probe the record type names it.
    assert.equal((record.match(/<permittedrole>/g) ?? []).length, 1);
    const files = call.files.map((f) => f.replaceAll("\\", "/"));
    assert.ok(
      files.includes("SuiteScripts/suitescript-verify/scratch/readme.txt"),
      files.join(),
    );
    assert.ok(files.includes("SuiteScripts/suitescript-verify/scratch.js"));
    const module = call.scratch.join("");
    assert.match(module, new RegExp(recordType));
    assert.match(
      module,
      /\/SuiteScripts\/suitescript-verify\/scratch\/readme\.txt/,
    );
  });

  it("keeps the record type's id within 40 characters for the longest runner id, and drops another runner id's", () => {
    const p = project();
    const id = "a".repeat(24);
    const result = cli(p, ["deploy"], { SUITESCRIPT_VERIFY_RUNNER_ID: id });
    assert.equal(result.status, 0, result.all);
    const record = calls(p).objects.find((o) =>
      o.startsWith("<customrecordtype"),
    );
    const scriptId = /scriptid="([^"]+)"/.exec(record ?? "")?.[1] ?? "";
    assert.equal(scriptId, `customrecord_${id}_sc`);
    assert.ok(scriptId.length <= 40);
    assert.equal(cli(p, ["deploy"]).status, 0);
    const records = calls(p).objects.filter((o) =>
      o.startsWith("<customrecordtype"),
    );
    assert.equal(records.length, 1);
    assert.match(records[0] ?? "", new RegExp(recordType));
  });

  const perms = (xml: string) =>
    [...xml.matchAll(/<permkey>([^<]+)<\/permkey>\s*<permlevel>([^<]+)</g)]
      .map((m) => `${m[1]?.replace(/^\[(.*)\]$/, "$1")} ${m[2]}`)
      .join(", ");
  const executionRoles = (p: Project) =>
    calls(p)
      .objects.filter(
        (o) => o.startsWith("<role ") && o.includes("<name>ssv exec "),
      )
      .map(perms)
      .sort();

  it("gives every writing probe's execution role FULL on the scratch record type and folder, and no other role", () => {
    const p = project();
    write(
      p.dir,
      "verification/probes/mail.js",
      probeSource([suitelet, "@writes"]),
    );
    write(
      p.dir,
      "verification/probes/edit.js",
      probeSource([suitelet, "@permission LIST_CUSTJOB EDIT"]),
    );
    write(
      p.dir,
      "verification/probes/low.js",
      probeSource([suitelet, "@permission LIST_CUSTJOB VIEW"]),
    );
    write(p.dir, "verification/probes/plain.js", probeSource([suitelet]));
    assert.equal(cli(p, ["deploy"]).status, 0);
    assert.deepEqual(
      executionRoles(p),
      [
        "",
        "LIST_CUSTJOB VIEW",
        `LIST_CUSTJOB EDIT, LIST_FILECABINET FULL, ${recordType} FULL`,
        `LIST_FILECABINET FULL, ${recordType} FULL`,
      ].sort(),
    );
  });

  const recordXml = (p: Project) =>
    calls(p).objects.find((o) => o.startsWith("<customrecordtype")) ?? "";
  const roleIdOf = (xml: string) =>
    /<role scriptid="([^"]+)">/.exec(xml)?.[1] ?? "";

  it("names the scratch record type by reference in each writing role, and the record type names exactly those roles back at FULL", () => {
    const p = project();
    write(
      p.dir,
      "verification/probes/mail.js",
      probeSource([suitelet, "@writes"]),
    );
    write(
      p.dir,
      "verification/probes/edit.js",
      probeSource([suitelet, "@permission LIST_CUSTJOB EDIT"]),
    );
    write(
      p.dir,
      "verification/probes/low.js",
      probeSource([suitelet, "@permission LIST_CUSTJOB VIEW"]),
    );
    assert.equal(cli(p, ["deploy"]).status, 0);
    const writing = calls(p).objects.filter(
      (o) =>
        o.startsWith("<role ") &&
        o.includes("<name>ssv exec ") &&
        o.includes(`<permkey>[${recordType}]</permkey>`),
    );
    assert.equal(writing.length, 2);
    assert.doesNotMatch(
      calls(p).objects.join(""),
      new RegExp(`<permkey>${recordType}</permkey>`),
    );
    const record = recordXml(p);
    const named = [
      ...record.matchAll(/<permittedrole>\[([^\]]+)\]<\/permittedrole>/g),
    ].map((m) => m[1]);
    assert.deepEqual(named, writing.map(roleIdOf).sort());
    assert.equal((record.match(/<permittedlevel>FULL</g) ?? []).length, 2);
  });

  it("writes a retired writing role inactive without its scratch permission, and the record type does not name it", () => {
    const p = project();
    write(
      p.dir,
      "verification/probes/edit.js",
      probeSource([suitelet, "@permission LIST_CUSTJOB EDIT"]),
    );
    write(
      p.dir,
      "verification/probes/mail.js",
      probeSource([suitelet, "@writes"]),
    );
    assert.equal(
      cli(p, ["deploy", "--approved"], fakeTerminal(["EDIT"], p.env)).status,
      0,
    );
    const old = calls(p).objects.find(
      (o) => o.includes("LIST_CUSTJOB") && o.includes("<name>ssv exec "),
    );
    assert.ok(old);
    write(
      p.dir,
      "verification/probes/edit.js",
      probeSource([suitelet, "@permission LIST_EMPLOYEE VIEW"]),
    );
    assert.equal(
      cli(p, ["deploy", "--approved"], fakeTerminal(["WRITES"], p.env)).status,
      0,
    );
    const retired = calls(p).objects.find((o) => o.includes(roleIdOf(old)));
    assert.ok(retired);
    assert.match(retired, /<isinactive>T<\/isinactive>/);
    assert.doesNotMatch(retired, new RegExp(recordType));
    assert.match(retired, /LIST_FILECABINET/);
    assert.doesNotMatch(recordXml(p), new RegExp(roleIdOf(old)));
    assert.match(recordXml(p), /<permittedrole>/);
  });

  it("leaves out the permissions element of a role with no permissions", () => {
    const p = project();
    assert.equal(cli(p, ["deploy"]).status, 0);
    const empty = calls(p).objects.filter(
      (o) => o.startsWith("<role ") && !o.includes("<permkey>"),
    );
    assert.ok(empty.length >= 1);
    for (const xml of empty) assert.doesNotMatch(xml, /<permissions>/);
  });

  it("joins a RESTlet host audience of several roles with |", () => {
    const p = project();
    write(
      p.dir,
      "verification/probes/one.js",
      probeSource([restlet, "@permission LIST_CUSTJOB VIEW"]),
    );
    write(
      p.dir,
      "verification/probes/two.js",
      probeSource([restlet, "@permission LIST_EMPLOYEE VIEW"]),
    );
    assert.equal(cli(p, ["deploy"]).status, 0);
    const host = calls(p).objects.find((o) => o.startsWith("<restlet")) ?? "";
    const audience =
      /<audslctrole>([^<]*)<\/audslctrole>/.exec(host)?.[1] ?? "";
    assert.match(
      audience,
      /^\[customrole_[a-z0-9_]+\]\|\[customrole_[a-z0-9_]+\]$/,
    );
  });

  it("lifts a lower level a writing probe declares for a scratch key to FULL", () => {
    const p = project();
    write(
      p.dir,
      "verification/probes/mail.js",
      probeSource([suitelet, "@writes", "@permission LIST_FILECABINET VIEW"]),
    );
    assert.equal(cli(p, ["deploy"]).status, 0);
    assert.ok(
      executionRoles(p).includes(`LIST_FILECABINET FULL, ${recordType} FULL`),
      executionRoles(p).join(" | "),
    );
  });
});

describe("the Suitelet host's scratch area", () => {
  type Host = { onRequest: (c: unknown) => unknown };
  type Ctx = {
    scratch?: { folderId: number; prefix: string; recordType: string };
  };
  type Account = ReturnType<typeof fakeAccount>;
  const setup = (run: (context: Ctx, account: Account) => unknown) => {
    const p = project();
    write(p.dir, "verification/probes/plain.js", probeSource([suitelet]));
    write(
      p.dir,
      "verification/probes/page.js",
      probeSource([suitelet, "@writes"]),
    );
    assert.equal(cli(p, ["deploy"]).status, 0);
    const account = fakeAccount();
    const scratch = load<unknown>(
      calls(p).scratch.join(""),
      ...account.modules,
    );
    // Slot 0 runs as no permissions (plain); slot 1 is the writing probe's set.
    const probes = [
      { run: (_a: unknown, c: Ctx) => run(c, account) },
      { run: () => "plain" },
    ];
    const host = (index: number, runtime: object = runtimeAt(slot(index))) =>
      load<Host>(calls(p).suitelet.join(""), runtime, {}, ...probes, scratch);
    return { account, host };
  };
  const ask = async (host: Host, probe: string) => {
    const written: string[] = [];
    await host.onRequest({
      request: { method: "GET", parameters: { probe } },
      response: {
        addHeader: () => undefined,
        setHeader: () => undefined,
        write: (o: { output: string }) => written.push(o.output),
      },
    });
    return JSON.parse(written.join(""));
  };

  it("hands a writing probe context.scratch with the record type, the folder id and a prefix unique to each run", async () => {
    const seen: Ctx[] = [];
    const { host } = setup((context) => {
      seen.push(context);
      return "ok";
    });
    const h = host(1);
    await ask(h, "page");
    await ask(h, "page");
    assert.equal(seen.length, 2);
    for (const { scratch } of seen) {
      assert.equal(scratch?.recordType, recordType);
      assert.equal(scratch?.folderId, 77);
      assert.match(scratch?.prefix ?? "", prefixPattern);
    }
    assert.notEqual(seen[0]?.scratch?.prefix, seen[1]?.scratch?.prefix);
  });

  it("gives a probe that does not write no scratch context, and never opens the scratch area", async () => {
    const { account, host } = setup(() => "unused");
    account.add(recordType, runName(3_600_000, "old"));
    const answer = await ask(host(0), "plain");
    assert.equal(answer.result, "plain");
    assert.equal("scratch" in answer, false);
    // Not even the sweep ran: the old item is still there.
    assert.equal(account.items.length, 1);
  });

  it("deletes the run's prefixed records and files after the probe returns, and leaves other items", async () => {
    const { account, host } = setup(({ scratch }, a) => {
      const prefix = scratch?.prefix ?? "";
      a.add(recordType, `${prefix}one`);
      a.add(recordType, `${prefix}two`);
      a.add("file", `${prefix}note.txt`, 77);
      a.add("file", `${prefix}elsewhere.txt`, 5);
      a.add(recordType, "not the run's");
      return "ok";
    });
    const answer = await ask(host(1), "page");
    assert.deepEqual(answer.scratch.cleanup, { files: 1, records: 2 });
    assert.deepEqual(
      account.items.map((i) => i.name.replace(/^ssv-\w+-/, "")).sort(),
      ["elsewhere.txt", "not the run's"],
    );
  });

  it("deletes them when the probe throws, and when it rejects", async () => {
    let how = "throw";
    const { account, host } = setup(({ scratch }, a) => {
      a.add(recordType, `${scratch?.prefix}x`);
      if (how === "throw") throw new Error("boom");
      if (how === "null") throw null;
      return Promise.reject(new Error("nope"));
    });
    const h = host(1);
    const thrown = await ask(h, "page");
    assert.equal(thrown.result, "THROWS: Error: boom");
    assert.equal(account.items.length, 0);
    how = "null";
    assert.equal((await ask(h, "page")).result, "THROWS: null");
    assert.equal(account.items.length, 0);
    how = "reject";
    const rejected = await ask(h, "page");
    assert.equal(rejected.result, "REJECTS: Error: nope");
    assert.equal(account.items.length, 0);
    assert.deepEqual(rejected.scratch.cleanup, { files: 0, records: 1 });
  });

  it("sweeps items older than the longest timeout plus the margin at the start of a write run, and leaves newer ones", async () => {
    const { account, host } = setup(() => "ok");
    account.add(recordType, runName(10 * 60_000, "old-record"));
    account.add(recordType, runName(60_000, "new-record"));
    account.add("file", runName(10 * 60_000, "old-file"), 77);
    account.add("file", runName(60_000, "new-file"), 77);
    // Named like no run's, with no created date to go by: not the sweep's to judge.
    account.add(recordType, "ssv-not-a-run-name");
    const answer = await ask(host(1), "page");
    assert.deepEqual(answer.scratch.sweep, { files: 1, records: 1 });
    assert.deepEqual(
      account.items.map((i) => i.name.replace(/^ssv-\w{16}-/, "")).sort(),
      ["new-file", "new-record", "ssv-not-a-run-name"],
    );
  });

  it("sweeps an item whose name carries no run time by its created date, and never the marker file", async () => {
    const { account, host } = setup(() => "ok");
    const day = 24 * 3_600_000;
    const dated = (
      kind: string,
      name: string,
      ageMs: number,
      folder?: number,
    ) => {
      const item = account.add(kind, name, folder);
      item.created = new Date(Date.now() - ageMs).toISOString();
      return item;
    };
    dated(recordType, "old by date", 3 * day);
    dated(recordType, "new by date", 60_000);
    // Inside the day the time zone may add.
    dated(recordType, "a few hours", 3 * 3_600_000);
    dated("file", "old-file.txt", 3 * day, 77);
    dated("file", "new-file.txt", 60_000, 77);
    dated("file", "elsewhere.txt", 3 * day, 5);
    // The marker file is old and unprefixed, and must stay.
    dated("file", "readme.txt", 30 * day, 77).id = "marker";
    const answer = await ask(host(1), "page");
    assert.deepEqual(answer.scratch.sweep, { files: 1, records: 1 });
    assert.deepEqual(account.items.map((i) => i.name).sort(), [
      "a few hours",
      "elsewhere.txt",
      "new by date",
      "new-file.txt",
      "readme.txt",
    ]);
  });

  it("still deletes the run's items when reading usage throws after the probe has run", async () => {
    const { account, host } = setup(({ scratch }, a) => {
      a.add(recordType, `${scratch?.prefix}x`);
      return "ok";
    });
    // The first usage reading, before the probe, works; the second, after it, throws.
    let readings = 0;
    const runtime = {
      ...runtimeAt(slot(1)),
      getCurrentScript: () => ({
        deploymentId: slot(1),
        getRemainingUsage: () => {
          if (++readings > 1) throw new Error("no usage");
          return 5000;
        },
      }),
    };
    await assert.rejects(ask(host(1, runtime), "page"), /no usage/);
    assert.equal(account.items.length, 0);
  });

  it("reports a delete that fails without replacing the probe's answer", async () => {
    const { account, host } = setup(({ scratch }, a) => {
      a.add(recordType, `${scratch?.prefix}x`);
      return "ok";
    });
    // The platform refuses every delete.
    const real = account.modules[1] as { delete: (o: never) => void };
    real.delete = () => {
      throw Object.assign(new Error("in use"), { name: "RCRD_IN_USE" });
    };
    const answer = await ask(host(1), "page");
    assert.equal(answer.result, "ok");
    assert.match(answer.scratch.cleanup.error, /RCRD_IN_USE: in use/);
  });
});

describe("the RESTlet host's scratch area", () => {
  it("sends a @writes RESTlet probe through its slot to the RESTlet host, which gives it context.scratch and cleans up", async () => {
    const p = project();
    write(
      p.dir,
      "verification/probes/mail.js",
      probeSource([restlet, "@writes"]),
    );
    write(p.dir, "verification/probes/plain.js", probeSource([restlet]));
    assert.equal(cli(p, ["deploy"]).status, 0);
    // The runner sends the writing probe to its slot and never runs it itself.
    let ran = 0;
    let slots = 0;
    const runner = load<{ post: (b: object) => { scriptType?: string } }>(
      calls(p).runner.join(""),
      runtimeAt(slot(0)),
      {
        requestSuitelet: () => {
          slots++;
          return {
            body: JSON.stringify({ result: 1, scriptType: "RESTlet" }),
            code: 200,
            headers: { "x-ssv-mode": "wrapped" },
          };
        },
      },
      { run: () => ran++ },
    );
    runner.post({ probe: "mail" });
    assert.equal(slots, 1);
    assert.equal(ran, 0);
    // The RESTlet host runs it with the scratch area.
    const account = fakeAccount();
    const scratch = load<unknown>(
      calls(p).scratch.join(""),
      ...account.modules,
    );
    let seen: Ctx | undefined;
    type Ctx = { scratch?: { prefix: string; recordType: string } };
    const host = load<{ post: (b: object) => unknown }>(
      calls(p).restletHost.join(""),
      // The role holds every permission of the set (the scratch area's, FULL).
      {
        ...runtimeAt(slot(1)),
        getCurrentUser: () => ({ getPermission: () => 4 }),
      },
      {
        run: (_params: unknown, context: Ctx) => {
          seen = context;
          account.add(recordType, `${context.scratch?.prefix}r`);
          return "ok";
        },
      },
      scratch,
    );
    const answer = (await host.post({ probe: "mail", slot: slot(1) })) as {
      error?: string;
      result?: unknown;
      scratch?: { cleanup: unknown };
    };
    assert.equal(answer.error, undefined);
    assert.equal(answer.result, "ok");
    assert.equal(seen?.scratch?.recordType, recordType);
    assert.match(seen?.scratch?.prefix ?? "", prefixPattern);
    assert.deepEqual(answer.scratch?.cleanup, { files: 0, records: 1 });
    assert.equal(account.items.length, 0);
    // Even when reading usage throws after the probe, the items go.
    let readings = 0;
    const failing = load<{ post: (b: object) => unknown }>(
      calls(p).restletHost.join(""),
      {
        ...runtimeAt(slot(1)),
        getCurrentScript: () => ({
          getRemainingUsage: () => {
            if (++readings > 1) throw new Error("no usage");
            return 5000;
          },
        }),
        getCurrentUser: () => ({ getPermission: () => 4 }),
      },
      {
        run: (_params: unknown, context: Ctx) => {
          account.add(recordType, `${context.scratch?.prefix}r`);
          return "ok";
        },
      },
      scratch,
    );
    assert.throws(
      () => failing.post({ probe: "mail", slot: slot(1) }),
      /no usage/,
    );
    assert.equal(account.items.length, 0);
  });

  it("has run warn about a failed cleanup and sweep, beside a result and beside an error", () => {
    const p = project();
    write(
      p.dir,
      "verification/probes/mail.js",
      probeSource([restlet, "@writes"]),
    );
    assert.equal(cli(p, ["deploy"]).status, 0);
    const { restletHost, runner, scratch, suitelet: slotHost } = calls(p);
    /** What `run` prints when the probe returns `result` and the platform refuses every delete: each generated script answers the next. */
    const runWith = (result: unknown) => {
      const account = fakeAccount();
      account.add(recordType, runName(3_600_000, "old"));
      const real = account.modules[1] as { delete: (o: never) => void };
      real.delete = () => {
        throw Object.assign(new Error("in use"), { name: "RCRD_IN_USE" });
      };
      const inner = load<{ post: (b: object) => unknown }>(
        restletHost.join(""),
        runtimeAt("customdeploy_suitescript_verify_rh"),
        {
          run: (_params: unknown, context: { scratch: { prefix: string } }) => {
            account.add(recordType, `${context.scratch.prefix}new`);
            return result;
          },
        },
        load<unknown>(scratch.join(""), ...account.modules),
      );
      const requestRestlet = ({ body }: { body: string }) => ({
        body: JSON.stringify(inner.post(JSON.parse(body))),
        code: 200,
      });
      const requestSuitelet = (o: {
        deploymentId: string;
        urlParams: Record<string, string>;
      }) => {
        const headers: Record<string, string> = {};
        let body = "";
        load<{ onRequest: (c: object) => void }>(
          slotHost.join(""),
          runtimeAt(o.deploymentId),
          { requestRestlet },
        ).onRequest({
          request: { method: "GET", parameters: o.urlParams },
          response: {
            setHeader: ({ name, value }: { name: string; value: string }) => {
              headers[name] = value;
            },
            write: ({ output }: { output: string }) => {
              body += output;
            },
          },
        });
        return { body, code: 200, headers };
      };
      const answer = load<{ post: (b: object) => object }>(
        runner.join(""),
        runtimeAt("customdeploy_suitescript_verify_rl"),
        { requestSuitelet },
      ).post({ probe: "mail" });
      p.script(
        { body: { access_token: "t" }, status: 200 },
        { body: answer, status: 200 },
      );
      return cli(p, ["run", "mail"]);
    };
    const warned = (text: string) => {
      assert.match(
        text,
        /WARNING: the scratch cleanup after this run failed, so 1 scratch item\(s\).*RCRD_IN_USE: in use/,
      );
      assert.match(
        text,
        /WARNING: the scratch sweep before this run failed, so 1 scratch item\(s\).*RCRD_IN_USE: in use/,
      );
    };
    const fine = runWith("ok");
    assert.equal(fine.status, 0, fine.all);
    assert.match(fine.stdout, /"result": "ok"/);
    warned(fine.stdout);
    // The RESTlet host answers a lost Promise with an error.
    const refused = runWith({ later: Promise.resolve(1) });
    assert.equal(refused.status, 1, refused.all);
    assert.match(refused.stderr, /not awaited at later/);
    warned(refused.stderr);
    // Output that the CLI refuses still leaves the items behind, but shows no text from the account.
    const unsafe = runWith("ask person@example.com");
    assert.equal(unsafe.status, 1, unsafe.all);
    assert.match(unsafe.stderr, /Refusing to print or record the output/);
    assert.doesNotMatch(unsafe.all, /person@|RCRD_IN_USE/);
    for (const step of ["cleanup after", "sweep before"]) {
      assert.match(
        unsafe.stderr,
        new RegExp(
          `WARNING: the scratch ${step} this run failed, so 1 scratch item\\(s\\).*the reason is withheld`,
        ),
      );
    }
  });

  it("warns without the reason when the reason itself is why the output is refused", () => {
    const p = project();
    write(p.dir, "verification/probes/one.js", probeSource([restlet]));
    for (const [error, leak] of [
      ["file 1: X: ask person@example.com", "person@"],
      ['file 1: X: {"nluser":"99901"}', "99901"],
    ] as const) {
      p.script(
        { body: { access_token: "t" }, status: 200 },
        {
          body: {
            result: "ok",
            scratch: { cleanup: { error, failed: 2, files: 0, records: 0 } },
            version: "2026.2",
          },
          status: 200,
        },
      );
      const result = cli(p, ["run", "one"]);
      assert.equal(result.status, 1, result.all);
      assert.match(result.stderr, /Refusing to print or record the output/);
      assert.match(
        result.stderr,
        /WARNING: the scratch cleanup after this run failed, so 2 scratch item\(s\)/,
      );
      assert.match(result.stderr, /the reason is withheld/);
      assert.equal(result.all.includes(leak), false);
    }
  });
});

describe("the level check of a writing probe", () => {
  type Levels = Record<string, string>;
  type Answer = { error?: string; permissions?: Levels; result?: unknown };
  const setup = () => {
    const p = project();
    write(
      p.dir,
      "verification/probes/page.js",
      probeSource([suitelet, "@writes"]),
    );
    write(
      p.dir,
      "verification/probes/mail.js",
      probeSource([restlet, "@writes"]),
    );
    // Slot 0 runs as no permissions (plain); slot 1 is the writing probes' set.
    write(p.dir, "verification/probes/plain.js", probeSource([suitelet]));
    assert.equal(cli(p, ["deploy"]).status, 0);
    const scratch = load<unknown>(
      calls(p).scratch.join(""),
      ...fakeAccount().modules,
    );
    const runtimeHolding = (held: Record<string, number>, index: number) => ({
      ...runtimeAt(slot(index)),
      getCurrentUser: () => ({
        getPermission: ({ name }: { name: string }) => held[name] ?? 0,
      }),
    });
    /** Both hosts' answers to the writing probes, the role holding `held` (by script id, as a test describes a role). */
    const ask = async (held: Record<string, number>): Promise<Answer[]> => {
      const suiteletHost = load<{ onRequest: (c: unknown) => unknown }>(
        calls(p).suitelet.join(""),
        runtimeHolding(held, 1),
        {},
        { run: () => "ok" },
        { run: () => "plain" },
        scratch,
      );
      const written: string[] = [];
      await suiteletHost.onRequest({
        request: { method: "GET", parameters: { probe: "page" } },
        response: {
          addHeader: () => undefined,
          setHeader: () => undefined,
          write: (o: { output: string }) => written.push(o.output),
        },
      });
      const restletHost = load<{ post: (b: object) => unknown }>(
        calls(p).restletHost.join(""),
        runtimeHolding(held, 1),
        { run: () => "ok" },
        scratch,
      );
      return [
        JSON.parse(written.join("")),
        (await restletHost.post({ probe: "mail", slot: slot(1) })) as Answer,
      ];
    };
    return ask;
  };
  const full = { LIST_FILECABINET: 4, [recordType]: 4 };

  it("runs on both hosts when the platform knows the record type only by its internal id", async () => {
    const ask = setup();
    for (const answer of await ask(full)) {
      assert.equal(answer.error, undefined);
      assert.equal(answer.result, "ok");
      assert.deepEqual(answer.permissions, {
        LIST_FILECABINET: "FULL",
        [recordType]: "FULL",
      });
    }
  });

  it("refuses with the key, the level it read and the level expected, and every key of the set it checked", async () => {
    const ask = setup();
    for (const answer of await ask({ ...full, [recordType]: 1 })) {
      assert.equal(
        answer.error,
        `refused: the role this host runs under does not hold ${recordType} at FULL (it reads VIEW), so it is not the probe's execution role`,
      );
      assert.deepEqual(answer.permissions, {
        LIST_FILECABINET: "FULL",
        [recordType]: "VIEW",
      });
    }
  });

  it("keeps a refusal's levels whole in the runner, and a result's to the declared keys", () => {
    const p = project();
    write(
      p.dir,
      "verification/probes/page.js",
      probeSource([suitelet, "@writes", "@permission LIST_CUSTJOB VIEW"]),
    );
    assert.equal(cli(p, ["deploy"]).status, 0);
    const levels = {
      LIST_CUSTJOB: "VIEW",
      LIST_FILECABINET: "FULL",
      [recordType]: "NONE",
      NOT_IN_THE_SET: "FULL",
    };
    const post = (answer: object) =>
      load<{ post: (b: object) => { permissions?: Levels } }>(
        calls(p).runner.join(""),
        runtimeAt(slot(0)),
        {
          requestSuitelet: () => ({
            body: JSON.stringify(answer),
            code: 200,
            headers: { "x-ssv-mode": "wrapped" },
          }),
        },
      ).post({ probe: "page" });
    assert.deepEqual(
      post({ error: "refused: x", permissions: levels }).permissions,
      {
        LIST_CUSTJOB: "VIEW",
        LIST_FILECABINET: "FULL",
        [recordType]: "NONE",
      },
    );
    assert.deepEqual(post({ permissions: levels, result: 1 }).permissions, {
      LIST_CUSTJOB: "VIEW",
    });
  });

  describe("when the record type's internal id cannot be found", () => {
    const lookupFails = async <T>(run: () => Promise<T>) => {
      fakeNetSuite.lookupFails = true;
      try {
        return await run();
      } finally {
        fakeNetSuite.lookupFails = false;
      }
    };

    it("leaves the record type out of the check and reports it as not checked", async () => {
      const ask = setup();
      const answers = await lookupFails(() => ask({ LIST_FILECABINET: 4 }));
      for (const answer of answers) {
        assert.equal(answer.error, undefined);
        assert.equal(answer.result, "ok");
        assert.match(
          String(answer.permissions?.[recordType]),
          /^NOT CHECKED: /,
        );
        assert.equal(answer.permissions?.LIST_FILECABINET, "FULL");
      }
    });

    it("still refuses a role without LIST_FILECABINET at FULL", async () => {
      const ask = setup();
      const answers = await lookupFails(() =>
        ask({ LIST_FILECABINET: 3, [recordType]: 4 }),
      );
      for (const answer of answers) {
        assert.match(
          String(answer.error),
          /does not hold LIST_FILECABINET at FULL \(it reads EDIT\)/,
        );
        assert.match(
          String(answer.permissions?.[recordType]),
          /^NOT CHECKED: /,
        );
      }
    });
  });
});

describe("cleanup names no execution role", () => {
  const runnerRole = "customrole_suitescript_verify";
  const ofKind = (p: Project, start: string) =>
    calls(p).objects.filter((o) => o.startsWith(start));
  const writingProbe = (p: Project) => {
    write(
      p.dir,
      "verification/probes/mail.js",
      probeSource([suitelet, "@writes"]),
    );
    write(
      p.dir,
      "verification/probes/rest.js",
      probeSource([restlet, "@permission LIST_CUSTJOB VIEW"]),
    );
  };

  it("leaves the scratch record type out of the project, even after a deploy wrote it", () => {
    const p = project();
    writingProbe(p);
    assert.equal(cli(p, ["deploy"]).status, 0);
    assert.equal(ofKind(p, "<customrecordtype").length, 1);
    assert.equal(cli(p, ["cleanup"]).status, 0);
    assert.equal(ofKind(p, "<customrecordtype").length, 0);
  });

  it("writes every execution role inactive without its scratch permission", () => {
    const p = project();
    writingProbe(p);
    assert.equal(cli(p, ["cleanup"]).status, 0);
    const found = ofKind(p, "<role ").filter((o) =>
      o.includes("<name>ssv exec "),
    );
    assert.ok(found.length >= 3);
    for (const xml of found) {
      assert.match(xml, /<isinactive>T<\/isinactive>/);
      assert.doesNotMatch(xml, new RegExp(recordType));
    }
  });

  it("points every slot's runasrole and the RESTlet host's audience at the runner's role, and switches every deployment off", () => {
    const p = project();
    writingProbe(p);
    assert.equal(cli(p, ["cleanup"]).status, 0);
    const host = ofKind(p, "<suitelet").join("");
    const runAs = [...host.matchAll(/<runasrole>([^<]*)<\/runasrole>/g)];
    assert.ok(runAs.length > 0);
    for (const match of runAs) assert.equal(match[1], `[${runnerRole}]`);
    const restletHost = ofKind(p, "<restlet").join("");
    assert.match(
      restletHost,
      new RegExp(String.raw`<audslctrole>\[${runnerRole}\]</audslctrole>`),
    );
    const all = calls(p).objects.join("");
    assert.doesNotMatch(all, /<isdeployed>T<\/isdeployed>/);
    // The only roles cleanup's project refers to are the runner's.
    const roleRefs = [
      ...(host + restletHost).matchAll(/<(?:runasrole|audslctrole)>([^<]*)</g),
    ];
    assert.deepEqual(
      new Set(roleRefs.map((m) => m[1])),
      new Set([`[${runnerRole}]`]),
    );
  });
});
