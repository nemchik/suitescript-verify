import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** The sandbox account the tests configure unless they say otherwise; not a real one. */
const sandbox = "1234567_SB1";

const write = (file: string, text: string) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};

/** Where a fake project keeps the machine's stored SDF logins: account by auth id. */
export const loginsFile = (dir: string) => join(dir, "sdf-logins.json");

/** Points an SDF folder's `project.json` at a stored SDF login. */
export const useLogin = (sdfDir: string, authId = "sandbox") =>
  write(
    join(sdfDir, "project.json"),
    JSON.stringify({ defaultAuthId: authId }),
  );

/**
 * A fake SuiteCloud CLI's answer to `account:manageauth --info`: from the
 * logins the `logins` code gives (account by auth id), with the lines
 * SuiteCloud CLI 4.1.1 printed at NetSuite 2026.2, or a failure for an auth id
 * it does not hold (that wording is this fake's own).
 */
export const answerInfo = (
  logins: string,
) => `if (process.argv[2] === "account:manageauth") {
  const logins = ${logins};
  const authId = process.argv[process.argv.indexOf("--info") + 1];
  if (!Object.hasOwn(logins, authId)) {
    console.error("No such authentication ID.");
    process.exit(1);
  }
  console.log([
    "Authentication ID: " + authId,
    "Account Name: Stored Company",
    "Account ID: " + logins[authId],
    "Role: Administrator",
    "Domain: stored.example",
    "Account Type: " + (/_SB\\d*$/.test(logins[authId]) ? "Sandbox" : "Production"),
  ].join("\\n"));
  process.exit(0);
}
`;

/**
 * Installs `script` as the project's SuiteCloud CLI, answering `--info` before
 * it, and points `verification/sdf` at a stored SDF login for `account`, the
 * one the project is configured for.
 */
export function installSuitecloud(
  dir: string,
  script: string,
  account = sandbox,
) {
  write(
    join(dir, "node_modules/@oracle/suitecloud-cli/src/suitecloud.js"),
    `${answerInfo(`JSON.parse(require("node:fs").readFileSync(${JSON.stringify(loginsFile(dir))}, "utf8"))`)}${script}`,
  );
  write(loginsFile(dir), JSON.stringify({ sandbox: account }));
  useLogin(join(dir, "verification", "sdf"));
}
