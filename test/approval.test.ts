import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { installSuitecloud } from "./fixtures/suitecloud.ts";
import { fakeTerminal } from "./fixtures/terminal.ts";

/**
 * What a person approves is what a deploy uploads: files that change while the
 * prompt waits, or between the two SDF deploys, are not in either. Driven
 * through the built CLI at a fake terminal, with a fake SuiteCloud CLI that
 * records every file it would upload.
 */
const root = join(import.meta.dirname, "..");
const bin = join(root, "dist", "bin", "suitescript-verify.js");
const fakeNetSuite = pathToFileURL(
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

const probe = (tags: string[], result = "original") =>
  `/**\n * A probe.\n *\n * @NApiVersion 2.1\n${["@scriptType Restlet", ...tags].map((t) => ` * ${t}`).join("\n")}\n */\ndefine([], () => ({ run() { return "${result}"; } }));\n`;

/**
 * Each `project:deploy` appends the files under `src/` (following links) to `uploads.jsonl`. The first one then writes the files in
 * `during-step-1.json`, after it has read its own; with `null` for the text, an
 * empty folder takes the file's place, so that the next build stops there.
 */
const fakeCli = (dir: string) => `const fs = require("node:fs");
const path = require("node:path");
const dir = ${JSON.stringify(dir)};
if (process.argv[2] !== "project:deploy") process.exit(0);
const files = {};
const walk = (at, name) => {
  for (const entry of fs.readdirSync(at)) {
    const file = path.join(at, entry);
    if (fs.statSync(file).isDirectory()) walk(file, name + entry + "/");
    else files[name + entry] = fs.readFileSync(file, "utf8");
  }
};
walk(path.join(process.cwd(), "src"), "");
const log = path.join(dir, "uploads.jsonl");
const first = !fs.existsSync(log);
fs.appendFileSync(log, JSON.stringify(files) + "\\n");
const during = path.join(dir, "during-step-1.json");
if (first && fs.existsSync(during)) {
  for (const [file, text] of Object.entries(JSON.parse(fs.readFileSync(during, "utf8")))) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (text === null) {
      fs.rmSync(file);
      fs.mkdirSync(file);
    } else fs.writeFileSync(file, text);
  }
}`;

function project(probes: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "suitescript-verify-approval-"));
  temps.push(dir);
  installSuitecloud(dir, fakeCli(dir));
  mkdirSync(join(dir, "verification", "sdf"), { recursive: true });
  for (const [slug, text] of Object.entries(probes)) {
    write(dir, `verification/probes/${slug}.js`, text);
  }
  return dir;
}

/** Files by project path, as the fixtures take them: by full path. */
const inProject = (dir: string, files: Record<string, string | null>) =>
  JSON.stringify(
    Object.fromEntries(
      Object.entries(files).map(([file, text]) => [join(dir, file), text]),
    ),
  );

/** Runs `command --approved` at a terminal that types `word`; `whileWaiting` is written before it does. */
function run(
  dir: string,
  command: string,
  word: string,
  whileWaiting: Record<string, string> = {},
  cli = bin,
) {
  const base: NodeJS.ProcessEnv = { ...process.env };
  delete base.SUITECLOUD_CLI_ACCEPT_LICENSE;
  for (const name of Object.keys(base)) {
    if (name.startsWith("SUITESCRIPT_VERIFY_")) delete base[name];
  }
  write(dir, "fake-netsuite.json", "{}");
  return spawnSync(process.execPath, [cli, command, "--approved"], {
    cwd: dir,
    encoding: "utf8",
    env: {
      ...base,
      FAKE_NETSUITE_LOG: join(dir, "requests.log"),
      FAKE_NETSUITE_SCRIPT: join(dir, "fake-netsuite.json"),
      FAKE_TERMINAL_WRITES: inProject(dir, whileWaiting),
      SUITESCRIPT_VERIFY_ACCOUNT: "1234567_SB1",
      SUITESCRIPT_VERIFY_CERTIFICATE_ID: "cert-runner-id",
      SUITESCRIPT_VERIFY_CLIENT_ID: "client-id-0001",
      SUITESCRIPT_VERIFY_PRIVATE_KEY_PATH: join(dir, "runner-private.pem"),
      SUITESCRIPT_VERIFY_SDF_CERTIFICATE_ID: "cert-sdf-id",
      SUITESCRIPT_VERIFY_SDF_PRIVATE_KEY_PATH: join(dir, "sdf-private.pem"),
      ...fakeTerminal([word], { NODE_OPTIONS: `--import=${fakeNetSuite}` }),
    },
  });
}

/** What a run that succeeds has uploaded: the files of each `project:deploy` in this project so far. */
function approved(...args: Parameters<typeof run>) {
  const [dir] = args;
  const result = run(...args);
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  return readFileSync(join(dir, "uploads.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, string>);
}

/** What the same project uploads when nothing changes. */
const undisturbed = (probes: Record<string, string>) =>
  approved(project(probes), "deploy", "VIEW");

const one = { one: probe([]) };
const reader = { reader: probe(["@permission LIST_CUSTJOB VIEW"]) };
const sneak = {
  "verification/probes/sneak.js": probe(["@permission LIST_CUSTJOB FULL"]),
};

describe("deploy --approved uploads what the person was shown", () => {
  it("leaves out a probe added while the prompt waits", () => {
    assert.deepEqual(
      approved(project(one), "deploy", "VIEW", sneak),
      undisturbed(one),
    );
  });

  it("deploys the level it showed when a probe's level is raised while the prompt waits", () => {
    assert.deepEqual(
      approved(project(reader), "deploy", "VIEW", {
        "verification/probes/reader.js": probe(
          ["@permission LIST_CUSTJOB FULL"],
          "edited",
        ),
      }),
      undisturbed(reader),
    );
  });

  it("deploys the same probes in step 2 when one is edited and one added during step 1", () => {
    const dir = project(one);
    write(
      dir,
      "during-step-1.json",
      inProject(dir, {
        ...sneak,
        "verification/probes/one.js": probe([], "edited"),
      }),
    );
    const uploads = approved(dir, "deploy", "VIEW");
    assert.equal(uploads.length, 2);
    assert.deepEqual(uploads, undisturbed(one));
  });

  it("leaves out objects and roles put in the generated folder while the prompt waits or during step 1", () => {
    const role = "customrole_suitescript_verify_0badc0de";
    const planted = (name: string) => ({
      "verification/sdf/applied-roles.json": JSON.stringify({ roles: [role] }),
      [`verification/sdf/src/Objects/${role}.xml`]: `<role scriptid="${role}"><name>ssv exec planted</name><permissions><permission><permkey>LIST_CUSTJOB</permkey><permlevel>FULL</permlevel></permission></permissions></role>`,
      [`verification/sdf/src/Objects/${name}.xml`]: "<planted/>",
      [`verification/sdf/src/Objects/sub/${name}.xml`]: "<planted/>",
    });
    const dir = project(one);
    write(
      dir,
      "during-step-1.json",
      inProject(dir, planted("customscript_later")),
    );
    assert.deepEqual(
      approved(dir, "deploy", "VIEW", planted("customscript_early")),
      undisturbed(one),
    );
  });

  it("removes a link left in the generated folder, and leaves what it points to alone", () => {
    const dir = project(one);
    write(dir, "elsewhere/customscript_linked.xml", "<linked/>");
    mkdirSync(join(dir, "verification/sdf/src/Objects"), { recursive: true });
    for (const link of ["Objects/linked", "FileCabinet"]) {
      symlinkSync(
        join(dir, "elsewhere"),
        join(dir, "verification/sdf/src", link),
        "junction",
      );
    }
    assert.deepEqual(approved(dir, "deploy", "VIEW"), undisturbed(one));
    assert.ok(existsSync(join(dir, "elsewhere/customscript_linked.xml")));
  });

  it("generates every step from the package's templates as they were before the prompt", () => {
    const dir = project(one);
    for (const part of ["dist", "templates", "package.json"]) {
      cpSync(join(root, part), join(dir, "package", part), { recursive: true });
    }
    const changed = Object.fromEntries(
      ["runner.template.js", "sdf/deploy-roles.xml"].map((name) => [
        `package/templates/${name}`,
        "changed",
      ]),
    );
    const cli = join(dir, "package/dist/bin/suitescript-verify.js");
    assert.deepEqual(
      approved(dir, "deploy", "VIEW", changed, cli),
      undisturbed(one),
    );
  });

  it("still retires a role step 1 applied when the build of step 2 was interrupted", () => {
    const dir = project(reader);
    const manifest = "verification/sdf/src/manifest.xml";
    write(dir, "during-step-1.json", inProject(dir, { [manifest]: null }));
    assert.notEqual(run(dir, "deploy", "VIEW").status, 0);
    rmSync(join(dir, manifest), { recursive: true });
    write(dir, "verification/probes/reader.js", probe([]));
    const uploads = approved(dir, "deploy", "VIEW");
    assert.equal(uploads.length, 3);
    const retired = Object.values(uploads[2] ?? {}).filter((text) =>
      text.includes("<isinactive>T</isinactive>"),
    );
    assert.equal(retired.length, 1);
    assert.match(retired[0] ?? "", /LIST_CUSTJOB/);
  });
});

describe("cleanup --approved uploads the project as it was before the prompt", () => {
  it("leaves out a probe and an object added while the prompt waits", () => {
    assert.deepEqual(
      approved(project(one), "cleanup", "CLEANUP", {
        ...sneak,
        "verification/sdf/src/Objects/customscript_early.xml": "<planted/>",
      }),
      approved(project(one), "cleanup", "CLEANUP"),
    );
  });

  // Windows refuses to delete a folder that is a process's working directory.
  it("switches everything off while another process is in a folder of Objects", async () => {
    const dir = project(one);
    const held = "verification/sdf/src/Objects/held";
    write(dir, `${held}/customscript_mine.xml`, "<mine/>");
    const other = spawn(
      process.execPath,
      ["-e", "setInterval(() => {}, 1e3)"],
      {
        cwd: join(dir, held),
        stdio: "ignore",
      },
    );
    try {
      assert.deepEqual(
        approved(dir, "cleanup", "CLEANUP"),
        approved(project(one), "cleanup", "CLEANUP"),
      );
    } finally {
      const exited = once(other, "exit");
      other.kill();
      await exited;
    }
  });

  it("starts no record of applied roles when the person declines", () => {
    const dir = project(one);
    assert.notEqual(run(dir, "cleanup", "no").status, 0);
    assert.equal(
      existsSync(join(dir, "verification/sdf/applied-roles.json")),
      false,
    );
  });
});
