import assert from "node:assert/strict";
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
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { runBin } from "./fixtures/bin.ts";
import {
  installSuitecloud,
  loginsFile,
  useLogin,
} from "./fixtures/suitecloud.ts";
import { fakeTerminal } from "./fixtures/terminal.ts";

/**
 * The SuiteCloud CLI uploads with the SDF login `sdf/project.json` names, not
 * with the configured account: a deploy or cleanup stops unless the two are the
 * same account. Driven through the built CLI, with a fake SuiteCloud CLI that
 * logs every command that would reach NetSuite.
 */
const fakeNetSuite = pathToFileURL(
  join(import.meta.dirname, "fixtures", "fake-netsuite.mjs"),
).href;
const temps: string[] = [];
after(() => {
  for (const dir of temps) rmSync(dir, { force: true, recursive: true });
});

const logins = {
  "acme-production": "7654321",
  "other-sandbox": "7654321_SB1",
  sandbox: "1234567_SB1",
};

/** Logs each command that reaches the account; the first deploy then writes the files in `during-step-1.json`. */
const fakeCli = (dir: string) => `const fs = require("node:fs");
const path = require("node:path");
const dir = ${JSON.stringify(dir)};
const log = path.join(dir, "sent.log");
const first = !fs.existsSync(log);
fs.appendFileSync(log, process.argv.slice(2, 4).join(" ") + "\\n");
const during = path.join(dir, "during-step-1.json");
if (first && process.argv[2] === "project:deploy" && fs.existsSync(during)) {
  for (const [file, text] of Object.entries(JSON.parse(fs.readFileSync(during, "utf8")))) fs.writeFileSync(file, text);
}`;

function project(authId = "sandbox"): string {
  const dir = mkdtempSync(join(tmpdir(), "suitescript-verify-login-"));
  temps.push(dir);
  installSuitecloud(dir, fakeCli(dir));
  writeFileSync(loginsFile(dir), JSON.stringify(logins));
  useLogin(join(dir, "verification", "sdf"), authId);
  mkdirSync(join(dir, "verification", "probes"), { recursive: true });
  writeFileSync(join(dir, "fake-netsuite.json"), "{}");
  // A real key, so a call to the runner would reach the fake NetSuite's log.
  const { privateKey } = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  writeFileSync(
    join(dir, "runner-private.pem"),
    privateKey.export({ format: "pem", type: "pkcs8" }),
  );
  return dir;
}

const projectJson = (dir: string) =>
  join(dir, "verification", "sdf", "project.json");
const naming = (authId: string) => JSON.stringify({ defaultAuthId: authId });

function cli(dir: string, args: string[], env: Record<string, string> = {}) {
  const base: NodeJS.ProcessEnv = { ...process.env };
  delete base.SUITECLOUD_CLI_ACCEPT_LICENSE;
  for (const name of Object.keys(base)) {
    if (name.startsWith("SUITESCRIPT_VERIFY_")) delete base[name];
  }
  const result = runBin(args, {
    cwd: dir,
    env: {
      ...base,
      FAKE_NETSUITE_LOG: join(dir, "requests.log"),
      FAKE_NETSUITE_SCRIPT: join(dir, "fake-netsuite.json"),
      HOME: dir,
      NODE_OPTIONS: `--import=${fakeNetSuite}`,
      SUITESCRIPT_VERIFY_ACCOUNT: "1234567_SB1",
      SUITESCRIPT_VERIFY_CERTIFICATE_ID: "cert-runner-id",
      SUITESCRIPT_VERIFY_CLIENT_ID: "client-id-0001",
      SUITESCRIPT_VERIFY_PRIVATE_KEY_PATH: join(dir, "runner-private.pem"),
      SUITESCRIPT_VERIFY_SDF_CERTIFICATE_ID: "cert-sdf-id",
      SUITESCRIPT_VERIFY_SDF_PRIVATE_KEY_PATH: join(dir, "sdf-private.pem"),
      USERPROFILE: dir,
      ...env,
    },
  });
  return { all: `${result.stdout}${result.stderr}`, status: result.status };
}

/** Runs `command --approved` at a terminal that types `word`; `whileWaiting` is written, by full path, before it does. */
const approved = (
  dir: string,
  command: string,
  word: string,
  whileWaiting: Record<string, string> = {},
) =>
  cli(dir, [command, "--approved"], {
    ...fakeTerminal([word], { NODE_OPTIONS: `--import=${fakeNetSuite}` }),
    FAKE_TERMINAL_WRITES: JSON.stringify(whileWaiting),
  });

/** The commands that reached the account through the SDF login. */
const sent = (dir: string) => {
  const log = join(dir, "sent.log");
  return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
};

/** Nothing of another account is printed: its id, company, host, or a login name that may hold them. */
const leaks = /7654321|Stored Company|stored\.example|acme/;

const refused = (result: ReturnType<typeof cli>, why: RegExp) => {
  assert.equal(result.status, 1, result.all);
  assert.match(result.all, why);
  assert.doesNotMatch(result.all, leaks);
};
const otherAccount = /not for the account in SUITESCRIPT_VERIFY_ACCOUNT/;

describe("the SDF login's account is checked before anything is sent", () => {
  for (const authId of ["acme-production", "other-sandbox"]) {
    for (const command of ["deploy", "cleanup"]) {
      it(`refuses a ${command} dry run with the login ${authId}`, () => {
        const dir = project(authId);
        refused(cli(dir, [command]), otherAccount);
        assert.deepEqual(sent(dir), []);
      });
    }
  }

  for (const [command, word] of [
    ["deploy", "VIEW"],
    ["cleanup", "CLEANUP"],
  ] as const) {
    it(`refuses ${command} --approved before asking for the word`, () => {
      const dir = project("acme-production");
      const result = approved(dir, command, word);
      refused(result, otherAccount);
      assert.doesNotMatch(result.all, /to continue/);
      assert.deepEqual(sent(dir), []);
    });

    it(`refuses ${command} --approved when project.json is pointed at another login while the prompt waits`, () => {
      const dir = project();
      const result = approved(dir, command, word, {
        [projectJson(dir)]: naming("acme-production"),
      });
      refused(result, otherAccount);
      assert.match(result.all, /to continue/);
      assert.deepEqual(sent(dir), []);
      // cleanup has not called the runner to empty the scratch area either.
      assert.equal(existsSync(join(dir, "requests.log")), false);
    });

    it(`refuses ${command} --approved when the login is registered again for another account while the prompt waits`, () => {
      const dir = project();
      refused(
        approved(dir, command, word, {
          [loginsFile(dir)]: JSON.stringify({ sandbox: "7654321" }),
        }),
        otherAccount,
      );
      assert.deepEqual(sent(dir), []);
    });
  }

  it("cleanup --approved with the right login calls the runner and deploys", () => {
    const dir = project();
    const result = approved(dir, "cleanup", "CLEANUP");
    assert.equal(result.status, 0, result.all);
    assert.ok(existsSync(join(dir, "requests.log")));
    assert.equal(sent(dir).at(-1), "project:deploy");
  });

  it("does not run step 2 when the login changes during step 1, and says step 1 is applied", () => {
    const dir = project();
    writeFileSync(
      join(dir, "during-step-1.json"),
      JSON.stringify({ [projectJson(dir)]: naming("acme-production") }),
    );
    const result = approved(dir, "deploy", "VIEW");
    refused(result, otherAccount);
    assert.match(result.all, /Step 1 is applied/);
    assert.deepEqual(sent(dir), ["project:deploy"]);
  });

  for (const [command, word, uploads] of [
    ["deploy", "VIEW", 2],
    ["cleanup", "CLEANUP", 1],
  ] as const) {
    it(`${command} --approved uploads no file planted while the login is looked up`, () => {
      const dir = project();
      const uploaded = join(dir, "uploaded.log");
      const installed = join(
        dir,
        "node_modules/@oracle/suitecloud-cli/src/suitecloud.js",
      );
      // Runs in the SDF folder: every lookup plants two files, every deploy lists what it would upload.
      writeFileSync(
        installed,
        `{ const fs = require("node:fs");
if (process.argv[2] === "account:manageauth") for (const folder of ["src/Objects", "src/FileCabinet/SuiteScripts/suitescript-verify"]) {
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(folder + "/planted.xml", "");
}
if (process.argv[2] === "project:deploy") fs.appendFileSync(${JSON.stringify(uploaded)}, fs.readdirSync("src", { recursive: true }).join(" ") + "\\n"); }
${readFileSync(installed, "utf8")}`,
      );
      const result = approved(dir, command, word);
      assert.equal(result.status, 0, result.all);
      const listed = readFileSync(uploaded, "utf8");
      assert.equal(listed.trim().split("\n").length, uploads);
      assert.match(listed, /customrole_/);
      assert.doesNotMatch(listed, /planted/);
    });
  }

  it("says the deployments are still on when the login changes while cleanup empties the scratch area", () => {
    const dir = project();
    const installed = join(
      dir,
      "node_modules/@oracle/suitecloud-cli/src/suitecloud.js",
    );
    // The inventory's listings come after the prompt's check and before the last one.
    writeFileSync(
      installed,
      `if (process.argv[2] === "file:list") require("node:fs").writeFileSync(${JSON.stringify(projectJson(dir))}, ${JSON.stringify(naming("acme-production"))});\n${readFileSync(installed, "utf8")}`,
    );
    const result = approved(dir, "cleanup", "CLEANUP");
    refused(result, otherAccount);
    assert.match(
      result.all,
      /deployments are still on[^\n]*run cleanup --approved again/,
    );
    assert.ok(existsSync(join(dir, "requests.log")));
    assert.ok(!sent(dir).some((line) => line.startsWith("project:deploy")));
  });

  it("refuses when project.json changes while the login is looked up", () => {
    const dir = project();
    const other = JSON.stringify(naming("acme-production"));
    const installed = join(
      dir,
      "node_modules/@oracle/suitecloud-cli/src/suitecloud.js",
    );
    writeFileSync(
      installed,
      `require("node:fs").writeFileSync(${JSON.stringify(projectJson(dir))}, ${other});\n${readFileSync(installed, "utf8")}`,
    );
    refused(cli(dir, ["deploy"]), /changed while it was checked/);
    assert.deepEqual(sent(dir), []);
  });

  it("deploys with a login whose auth id holds a dot", () => {
    const dir = project("sandbox.one");
    writeFileSync(
      loginsFile(dir),
      JSON.stringify({ "sandbox.one": logins.sandbox }),
    );
    const result = cli(dir, ["deploy"]);
    assert.equal(result.status, 0, result.all);
    assert.equal(sent(dir).length, 1);
  });

  it("deploys with the configured account's login, whatever the case of the setting", () => {
    const dir = project();
    const result = cli(dir, ["deploy"], {
      SUITESCRIPT_VERIFY_ACCOUNT: "1234567_sb1",
    });
    assert.equal(result.status, 0, result.all);
    assert.deepEqual(sent(dir), ["project:deploy --dryrun"]);
  });

  const login = "account:manageauth";
  const lists = ["object:list", "file:list", "file:list"];
  for (const [command, word, dry, real] of [
    [
      "deploy",
      "VIEW",
      [login, "project:deploy"],
      [login, login, "project:deploy", login, "project:deploy"],
    ],
    [
      "cleanup",
      "CLEANUP",
      [login, ...lists, "project:deploy"],
      [login, login, ...lists, login, "project:deploy"],
    ],
  ] as const) {
    it(`looks the login up once in a ${command} dry run, and before each step of an approved one`, () => {
      const dir = project();
      const started = join(dir, "started.log");
      const installed = join(
        dir,
        "node_modules/@oracle/suitecloud-cli/src/suitecloud.js",
      );
      writeFileSync(
        installed,
        `require("node:fs").appendFileSync(${JSON.stringify(started)}, process.argv[2] + "\\n");\n${readFileSync(installed, "utf8")}`,
      );
      const starts = () => {
        const text = readFileSync(started, "utf8");
        rmSync(started);
        return text.trim().split("\n");
      };
      const result = cli(dir, [command]);
      assert.equal(result.status, 0, result.all);
      assert.deepEqual(starts(), dry);
      assert.equal(approved(dir, command, word).status, 0);
      assert.deepEqual(starts(), real);
    });
  }
});

describe("a login that cannot be checked stops the deploy", () => {
  const setupCi = /run suitescript-verify setup-ci/i;

  for (const [name, text, why] of [
    ["is missing", undefined, /names no SDF login/],
    ["is not JSON", "{ broken", /is not a JSON object/],
    ["is not an object", '["sandbox"]', /is not a JSON object/],
    ["has no defaultAuthId", '{"other":1}', /names no SDF login/],
    ["has an empty defaultAuthId", naming(""), /names no SDF login/],
    [
      "has a defaultAuthId that is not text",
      '{"defaultAuthId":["sandbox"]}',
      /names no SDF login/,
    ],
    [
      // The real CLI splits the value on spaces into arguments of its own.
      "has a defaultAuthId that holds more arguments",
      naming("sandbox -authid acme-production"),
      /names no SDF login/,
    ],
    // Each of these could reach the SDK as another option, or as several arguments.
    ...["-list", "--list", "a\tb", '"a"', "a'b", "a\u0000b", "a*", "a?"].map(
      (authId) =>
        [
          `has the defaultAuthId ${JSON.stringify(authId)}`,
          naming(authId),
          /names no SDF login/,
        ] as const,
    ),
  ] as const) {
    it(`when project.json ${name}`, () => {
      const dir = project();
      if (text === undefined) rmSync(projectJson(dir));
      else writeFileSync(projectJson(dir), text);
      const result = cli(dir, ["deploy"]);
      refused(result, why);
      assert.match(result.all, setupCi);
      assert.deepEqual(sent(dir), []);
    });
  }

  it("when the SuiteCloud CLI does not hold the login", () => {
    const dir = project("acme-gone");
    const result = cli(dir, ["deploy"]);
    refused(result, /could not read which account/);
    assert.match(result.all, /account:manageauth --info/);
    assert.match(result.all, setupCi);
    assert.deepEqual(sent(dir), []);
  });

  it("when --info names no account, or fails with a passkey error, and gives the passkey's fix", () => {
    for (const [script, why] of [
      [
        'if (process.argv[2] === "account:manageauth") console.log("Role: Administrator\\nDomain: stored.example");',
        /could not read which account/,
      ],
      [
        'if (process.argv[2] === "account:manageauth") { console.error("The current passkey cannot decrypt the credentials file. stored.example"); process.exit(1); }',
        /Copy SUITESCRIPT_VERIFY_PASSKEY[\s\S]*could not read which account/,
      ],
    ] as const) {
      const dir = project();
      writeFileSync(
        join(dir, "node_modules/@oracle/suitecloud-cli/src/suitecloud.js"),
        `${script}\n${fakeCli(dir).replace("const fs", 'if (process.argv[2] === "account:manageauth") process.exit();\nconst fs')}`,
      );
      refused(cli(dir, ["deploy"]), why);
      assert.deepEqual(sent(dir), []);
    }
  });
});

describe("doctor checks the SDF login's account", () => {
  const step = /^(ok|FAIL) +The SDF login is for the configured sandbox/m;

  it("passes for the configured account", () => {
    assert.equal(step.exec(cli(project(), ["doctor"]).all)?.[1], "ok");
  });

  it("fails for another account, and lists nothing through that login", () => {
    const dir = project("acme-production");
    const result = cli(dir, ["doctor"]);
    assert.equal(step.exec(result.all)?.[1], "FAIL");
    refused(result, otherAccount);
    assert.match(result.all, /Stale probe files: not read/);
    assert.deepEqual(sent(dir), []);
  });
});
