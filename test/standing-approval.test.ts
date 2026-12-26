import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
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
import { fakeTerminal } from "./fixtures/terminal.ts";

const bin = join(
  import.meta.dirname,
  "..",
  "dist",
  "bin",
  "suitescript-verify.js",
);
const temps: string[] = [];
after(() => {
  for (const dir of temps) rmSync(dir, { force: true, recursive: true });
});

/** None is a real account. */
const account = "1234567_SB1";
const otherAccount = "7654321_SB2";

const write = (dir: string, file: string, text: string) => {
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), text);
};

const probe = (project: string, slug: string, ...tags: string[]) =>
  write(
    project,
    `verification/probes/${slug}.js`,
    `/**\n * @scriptType Suitelet\n${tags.map((t) => ` * ${t}\n`).join("")} */\ndefine([], () => ({ run() { return 1; } }));\n`,
  );

/**
 * A temporary git project whose fake SuiteCloud CLI logs each command, says
 * which account the SDF login is for (FAKE_LOGIN) as `account:manageauth --info`
 * of CLI 4.1.1 does, and can change a probe during the first deploy step.
 */
function project({ ignored = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "suitescript-verify-standing-"));
  temps.push(dir);
  spawnSync("git", ["init", "-q"], { cwd: dir });
  write(
    dir,
    ".gitignore",
    `node_modules/\nverification/.env.local\n${ignored ? "verification/standing-approval.*\n" : ""}`,
  );
  write(
    dir,
    "verification/sdf/project.json",
    '{"defaultAuthId":"suitescript-verify"}',
  );
  write(
    dir,
    "node_modules/@oracle/suitecloud-cli/src/suitecloud.js",
    `const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(join(dir, "calls.log"))}, args.join(" ") + "\\n");
if (args[0] === "account:manageauth") {
  if (process.env.FAKE_LOGIN === "none") { console.log("Account ID: ${otherAccount}"); process.exit(1); }
  console.log(["Account Name: Example Co", "Account ID: " + (process.env.FAKE_LOGIN || "${account}"), "Role: Administrator"].join("\\n"));
}
if (args[0] === "project:deploy" && process.env.FAKE_EDIT_PROBE) {
  fs.writeFileSync(process.env.FAKE_EDIT_PROBE, "/**\\n * @scriptType Suitelet\\n * @permission LIST_CUSTJOB FULL\\n */\\ndefine([], () => ({ run() {} }));\\n");
}`,
  );
  probe(dir, "read");
  return dir;
}

function cli(dir: string, args: string[], extra: Record<string, string> = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.SUITECLOUD_CLI_ACCEPT_LICENSE;
  for (const name of Object.keys(env)) {
    if (name.startsWith("SUITESCRIPT_VERIFY_")) delete env[name];
  }
  Object.assign(env, {
    SUITESCRIPT_VERIFY_ACCOUNT: account,
    SUITESCRIPT_VERIFY_CERTIFICATE_ID: "cert-runner-id",
    SUITESCRIPT_VERIFY_CLIENT_ID: "client-id-value",
    SUITESCRIPT_VERIFY_PRIVATE_KEY_PATH: "unused.pem",
    SUITESCRIPT_VERIFY_SDF_CERTIFICATE_ID: "cert-sdf-id",
    SUITESCRIPT_VERIFY_SDF_PRIVATE_KEY_PATH: "unused-sdf.pem",
    ...extra,
  });
  const result = spawnSync(process.execPath, [bin, ...args], {
    cwd: dir,
    encoding: "utf8",
    env,
    input: "",
  });
  return {
    all: `${result.stdout}${result.stderr}`,
    status: result.status,
    stderr: result.stderr,
    stdout: result.stdout,
  };
}

const grantPath = (dir: string) =>
  join(dir, "verification", "standing-approval.json");
const logPath = (dir: string) =>
  join(dir, "verification", "standing-approval.log");
const readGrant = (dir: string) =>
  JSON.parse(readFileSync(grantPath(dir), "utf8")) as Record<string, string>;
const deploys = (dir: string) =>
  existsSync(join(dir, "calls.log"))
    ? readFileSync(join(dir, "calls.log"), "utf8")
        .split("\n")
        .filter((line) => line.startsWith("project:deploy"))
    : [];

/** A person at a (fake) terminal grants up to `level`. */
const grant = (
  dir: string,
  level: string,
  { days = "7", env = {} as Record<string, string>, typed = level } = {},
) =>
  cli(
    dir,
    ["approve", "--level", level, "--days", days],
    fakeTerminal([typed], env),
  );
/** What an agent's shell runs: no terminal. */
const agentDeploy = (dir: string, env: Record<string, string> = {}) =>
  cli(dir, ["deploy", "--approved"], env);

const refused = (
  dir: string,
  result: ReturnType<typeof cli>,
  reason: RegExp,
) => {
  assert.equal(result.status, 1, result.all);
  assert.match(result.stderr, /needs the user at a terminal/);
  assert.match(result.stderr, reason);
  assert.deepEqual(deploys(dir), []);
  assert.equal(existsSync(logPath(dir)), false);
};

describe("approve", () => {
  it("refuses without a terminal and writes no grant", () => {
    const dir = project();
    const result = cli(dir, ["approve", "--level", "VIEW", "--days", "7"]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /only a person at a terminal/i);
    assert.equal(existsSync(grantPath(dir)), false);
  });

  it("writes nothing when the level is not typed exactly", () => {
    const dir = project();
    const result = grant(dir, "CREATE", { typed: "yes" });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Not confirmed/);
    assert.equal(existsSync(grantPath(dir)), false);
  });

  it("refuses a missing or unknown level and days outside 1 to 30", () => {
    const dir = project();
    const cases: [string[], RegExp][] = [
      [["--days", "7"], /--level/],
      [["--level", "ADMIN", "--days", "7"], /VIEW, WRITES, CREATE, EDIT, FULL/],
      [["--level", "VIEW"], /--days/],
      [["--level", "VIEW", "--days", "0"], /1 to 30/],
      [["--level", "VIEW", "--days", "31"], /1 to 30/],
      [["--level", "VIEW", "--days", "1.5"], /1 to 30/],
    ];
    for (const [args, reason] of cases) {
      const result = cli(dir, ["approve", ...args], fakeTerminal(["VIEW"]));
      assert.equal(result.status, 1, args.join(" "));
      assert.match(result.stderr, reason);
      assert.equal(existsSync(grantPath(dir)), false);
    }
  });

  it("refuses until git ignores the grant, naming the line to add", () => {
    const dir = project({ ignored: false });
    const result = grant(dir, "VIEW");
    assert.equal(result.status, 1);
    assert.match(result.stderr, /verification\/standing-approval\.\*/);
    assert.match(result.stderr, /\.gitignore/);
    assert.equal(existsSync(grantPath(dir)), false);
  });

  it("refuses when the SDF login is for another account", () => {
    const dir = project();
    const result = grant(dir, "VIEW", { env: { FAKE_LOGIN: otherAccount } });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /SDF login[^\n]*different account/);
    assert.equal(result.all.includes(otherAccount), false);
    assert.equal(existsSync(grantPath(dir)), false);
  });

  it("refuses an account that is not a sandbox", () => {
    const dir = project();
    const result = grant(dir, "VIEW", {
      env: { SUITESCRIPT_VERIFY_ACCOUNT: "1234567" },
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /sandbox only/);
  });

  it("says what a writing level really allows before asking, and never prints or stores the account", () => {
    const dir = project();
    const result = grant(dir, "WRITES");
    assert.equal(result.status, 0, result.all);
    const [explained = ""] = result.stdout.split("Type WRITES");
    assert.match(explained, /any file in the File Cabinet/);
    assert.match(explained, /email/);
    assert.match(explained, /not which records/);
    assert.match(explained, /Never covered: cleanup/);
    assert.equal(result.all.includes(account), false);
    assert.equal(readFileSync(grantPath(dir), "utf8").includes(account), false);
  });

  it("shows the current grant with no options and no terminal", () => {
    const dir = project();
    assert.match(cli(dir, ["approve"]).stdout, /No standing approval/);
    grant(dir, "CREATE");
    const shown = cli(dir, ["approve"]);
    assert.equal(shown.status, 0, shown.all);
    assert.match(shown.stdout, /up to CREATE/);
    assert.match(shown.stdout, /revoke/);
  });
});

describe("a deploy under a standing approval", () => {
  it("deploys with no terminal, printing the grant and the table, and logs one line with no account", () => {
    const dir = project();
    probe(dir, "make", "@permission LIST_CUSTJOB CREATE");
    assert.equal(grant(dir, "EDIT").status, 0);
    const result = agentDeploy(dir);
    assert.equal(result.status, 0, result.all);
    assert.deepEqual(deploys(dir), ["project:deploy", "project:deploy"]);
    assert.match(result.stdout, /make\s+LIST_CUSTJOB\s+CREATE/);
    assert.match(result.stdout, /Using the standing approval: up to EDIT/);
    const lines = readFileSync(logPath(dir), "utf8").trim().split("\n");
    assert.equal(lines.length, 1);
    const entry = JSON.parse(lines[0] ?? "");
    assert.match(entry.time, /^\d{4}-\d\d-\d\dT/);
    assert.match(entry.build, /^[0-9a-f]{12}$/);
    assert.equal(entry.level, "CREATE");
    assert.equal(entry.approvedUpTo, "EDIT");
    assert.deepEqual(entry.probes, ["make", "read"]);
    assert.deepEqual(entry.writing, ["make"]);
    assert.equal(lines[0]?.includes(account), false);
    assert.equal(result.all.includes(account), false);
  });

  it("covers every level up to the grant's and none above it", () => {
    const tags: Record<string, string> = {
      CREATE: "@permission LIST_CUSTJOB CREATE",
      EDIT: "@permission LIST_CUSTJOB EDIT",
      FULL: "@permission LIST_CUSTJOB FULL",
      WRITES: "@writes",
    };
    const cases: [string, string, boolean][] = [
      ["VIEW", "WRITES", false],
      ["WRITES", "WRITES", true],
      ["WRITES", "CREATE", false],
      ["CREATE", "WRITES", true],
      ["CREATE", "EDIT", false],
      ["EDIT", "FULL", false],
      ["FULL", "FULL", true],
    ];
    for (const [granted, declared, covered] of cases) {
      const dir = project();
      probe(dir, "w", tags[declared] ?? "");
      assert.equal(grant(dir, granted).status, 0);
      const result = agentDeploy(dir);
      if (covered) assert.equal(result.status, 0, result.all);
      else {
        refused(
          dir,
          result,
          new RegExp(`needs ${declared}, above the approved ${granted}`),
        );
      }
    }
  });

  it("still asks for the typed word at a terminal", () => {
    const dir = project();
    grant(dir, "FULL");
    const wrong = cli(dir, ["deploy", "--approved"], fakeTerminal(["no"]));
    assert.equal(wrong.status, 1);
    assert.match(wrong.stderr, /Not confirmed/);
    assert.deepEqual(deploys(dir), []);
  });

  it("refuses another account, runner id or runner's role, naming the bound", () => {
    const cases: [Record<string, string>, RegExp][] = [
      [
        { FAKE_LOGIN: otherAccount, SUITESCRIPT_VERIFY_ACCOUNT: otherAccount },
        /another sandbox account/,
      ],
      [{ SUITESCRIPT_VERIFY_RUNNER_ID: "other" }, /runner id/],
      [{ SUITESCRIPT_VERIFY_ROLE_ID: "customrole_other" }, /runner's role/],
    ];
    for (const [env, reason] of cases) {
      const dir = project();
      grant(dir, "FULL");
      refused(dir, agentDeploy(dir, env), reason);
    }
  });

  it("refuses when the SDF login is for another account or cannot be read, hiding what it is", () => {
    for (const [login, reason] of [
      [otherAccount, /SDF login[^\n]*different account/],
      ["none", /could not read which account/],
    ] as const) {
      const dir = project();
      grant(dir, "FULL");
      const result = agentDeploy(dir, { FAKE_LOGIN: login });
      refused(dir, result, reason);
      assert.equal(result.all.includes(otherAccount), false);
    }
  });

  it("refuses a grant that has ended or starts in the future", () => {
    for (const [offsetDays, reason] of [
      [8, /ended/],
      [-1, /future/],
    ] as const) {
      const dir = project();
      grant(dir, "FULL");
      write(
        dir,
        "clock.mjs",
        `const real = Date.now; Date.now = () => real() + ${offsetDays * 86_400_000};`,
      );
      const preload = `--import=file:///${join(dir, "clock.mjs").replaceAll("\\", "/").replace(/^\//, "")}`;
      refused(dir, agentDeploy(dir, { NODE_OPTIONS: preload }), reason);
    }
  });

  it("refuses a grant edited by hand, and one that is not JSON", () => {
    const dir = project();
    grant(dir, "VIEW");
    writeFileSync(
      grantPath(dir),
      JSON.stringify({ ...readGrant(dir), level: "FULL" }),
    );
    refused(dir, agentDeploy(dir), /edited/);
    writeFileSync(grantPath(dir), "{");
    refused(dir, agentDeploy(dir), /edited/);
    writeFileSync(grantPath(dir), "null");
    refused(dir, agentDeploy(dir), /edited/);
  });

  it("refuses a grant copied from another checkout", () => {
    const from = project();
    grant(from, "FULL");
    const to = project();
    cpSync(grantPath(from), grantPath(to));
    refused(to, agentDeploy(to), /another folder/);
  });

  it("refuses a grant that git tracks", () => {
    const dir = project();
    grant(dir, "FULL");
    spawnSync("git", ["add", "-f", "verification/standing-approval.json"], {
      cwd: dir,
    });
    refused(dir, agentDeploy(dir), /tracked by git/);
  });

  it("stops before a step when a probe changed after the approval was checked", () => {
    const dir = project();
    grant(dir, "VIEW");
    const result = agentDeploy(dir, {
      FAKE_EDIT_PROBE: join(dir, "verification/probes/read.js"),
    });
    assert.equal(result.status, 1, result.all);
    assert.match(result.stderr, /changed after the standing approval/);
    assert.deepEqual(deploys(dir), ["project:deploy"]);
  });

  it("never covers cleanup or setup", () => {
    const dir = project();
    grant(dir, "FULL");
    for (const args of [["cleanup", "--approved"], ["setup"]]) {
      const result = cli(dir, args);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /needs the user at a terminal/);
    }
    assert.deepEqual(deploys(dir), []);
  });

  it("says in the dry run whether the approval covers the deploy", () => {
    const dir = project();
    assert.doesNotMatch(cli(dir, ["deploy"]).stdout, /standing approval/i);
    grant(dir, "VIEW");
    assert.match(
      cli(dir, ["deploy"]).stdout,
      /standing approval covers this deploy/,
    );
    probe(dir, "w", "@writes");
    assert.match(
      cli(dir, ["deploy"]).stdout,
      /does not cover this deploy:\n- [^\n]*needs WRITES/,
    );
  });

  it("is shown by doctor", () => {
    const dir = project();
    assert.doesNotMatch(cli(dir, ["doctor"]).stdout, /Standing approval/);
    grant(dir, "CREATE");
    assert.match(
      cli(dir, ["doctor"]).stdout,
      /Standing approval for deploys: up to CREATE/,
    );
  });
});

describe("revoke", () => {
  it("ends the approval at once with no terminal, and is safe to repeat", () => {
    const dir = project();
    grant(dir, "FULL");
    const result = cli(dir, ["revoke"]);
    assert.equal(result.status, 0, result.all);
    assert.match(result.stdout, /Revoked/);
    refused(dir, agentDeploy(dir), /Ask the user/);
    const again = cli(dir, ["revoke"]);
    assert.equal(again.status, 0);
    assert.match(again.stdout, /No standing approval/);
  });

  it("works even when the configuration is broken", () => {
    const dir = project();
    grant(dir, "FULL");
    write(dir, "verification/.env", "SUITESCRIPT_VERIFY_MYSTERY=x\n");
    assert.equal(cli(dir, ["revoke"]).status, 0);
    assert.equal(existsSync(grantPath(dir)), false);
  });
});
