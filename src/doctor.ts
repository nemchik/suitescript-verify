import { spawnSync } from "node:child_process";
import { createPrivateKey } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  type Config,
  insideProject,
  looksLikeVerificationFolder,
  resultsDirGuidance,
  resultsDirKey,
} from "./config.ts";

/**
 * The commands that approve and run the SuiteCloud CLI's postinstall, which
 * shows Oracle's license and downloads the SDK jar. npm 12 blocks that script
 * until the person approves it; approving is theirs, like the license.
 */
export const cliPostinstallApproval =
  "npm install-scripts approve @oracle/suitecloud-cli, then npm rebuild @oracle/suitecloud-cli";

/** Who does the next step. The maintainer's own steps are never an agent's. */
export type Owner = "maintainer" | "agent";

/** The stable handles of the checks `setup` skips on. */
export type CheckId =
  | "cli"
  | "java"
  | "login"
  | "ids"
  | "sandbox"
  | "runner-key"
  | "sdf-key"
  | "passkey"
  | "files";

export interface Check {
  /** A stable handle for the checks `setup` skips on; the name is for people. */
  id?: CheckId;
  name: string;
  ok: boolean;
  next?: string;
  /** A warning: shown as `warn`, never failing the doctor. */
  warn?: boolean;
  owner?: Owner;
}

export const names = {
  account: "SUITESCRIPT_VERIFY_ACCOUNT",
  certificateId: "SUITESCRIPT_VERIFY_CERTIFICATE_ID",
  clientId: "SUITESCRIPT_VERIFY_CLIENT_ID",
  passkey: "SUITESCRIPT_VERIFY_PASSKEY",
  privateKeyPath: "SUITESCRIPT_VERIFY_PRIVATE_KEY_PATH",
  sdfCertificateId: "SUITESCRIPT_VERIFY_SDF_CERTIFICATE_ID",
  sdfPrivateKeyPath: "SUITESCRIPT_VERIFY_SDF_PRIVATE_KEY_PATH",
} as const;

/**
 * The Java versions Oracle's SDK runs on: the SuiteCloud CLI's own
 * `SDK_COMPATIBLE_JAVA_VERSIONS`, which refuses to run on any other.
 */
const javaVersions = ["17", "21"];

/** Where Oracle's SDK keeps its jar (`cli/`) and its saved logins, under the home folder. */
const sdkFolder = ".suitecloud-sdk";
const loginFiles = ["credentials_browser_based.p12", "credentials_ci.p12"];

/** The installed Java's version, read the way the SuiteCloud CLI reads it (`java -version`, no shell); empty when there is none. */
function installedJavaVersion(): string {
  const result = spawnSync("java", ["-version"], {
    encoding: "utf8",
    shell: false,
  });
  const match = /(?:\bjava version\b|\bopenjdk version\b) "([\d.]+)"/.exec(
    result.stderr ?? "",
  );
  return match?.[1] ?? "";
}

/** The SDK jar the installed SuiteCloud CLI downloads, from its package.json; empty when unknown. */
function sdkFilename(project: string): string {
  try {
    const manifest = JSON.parse(
      readFileSync(
        join(
          project,
          "node_modules",
          "@oracle",
          "suitecloud-cli",
          "package.json",
        ),
        "utf8",
      ),
    ) as { sdkFilename?: string };
    return manifest.sdkFilename ?? "";
  } catch {
    return "";
  }
}

/** `ec:<curve>`, `rsa:<bits>` or `other`, from a private key file. Never the key itself. */
function keyType(path: string): string {
  try {
    const key = createPrivateKey(readFileSync(path));
    const details = key.asymmetricKeyDetails;
    if (key.asymmetricKeyType === "ec") return `ec:${details?.namedCurve}`;
    if (key.asymmetricKeyType === "rsa") return `rsa:${details?.modulusLength}`;
  } catch {
    // Unreadable or not a private key.
  }
  return "other";
}

/** A sandbox account id looks like `1234567_SB1`. Verification never runs in production. */
export const isSandboxAccount = (account: string) =>
  /^\d{5,8}_SB\d+$/i.test(account);

const rerunWithDirGuidance =
  'This folder already looks like a verification folder, so the package is reading a nested one that does not exist. Run the command again with --dir . (see the README, "Keeping the tooling in a subfolder"). Do not run init: it would create a nested verification folder.';

/**
 * Whether the command ran inside a verification folder without `--dir .`: the
 * default folder is missing, yet the current folder looks like one.
 */
export const inVerificationFolder = (project: string, config: Config) =>
  resolve(config.root) === resolve(project, "verification") &&
  !existsSync(config.root) &&
  looksLikeVerificationFolder(project);

/** Read-only checklist: each failing step says what to do next and who does it. */
export function runChecks(
  project: string,
  config: Config,
  env: NodeJS.ProcessEnv = process.env,
): Check[] {
  // Run in a verification folder without `--dir .`: every other step would
  // read the wrong folder and fail, so report only the real problem.
  if (inVerificationFolder(project, config)) {
    return [
      {
        name: "This folder is a verification folder: run with --dir .",
        next: rerunWithDirGuidance,
        ok: false,
        owner: "agent",
      },
    ];
  }

  const checks: Check[] = [];
  const add = (
    name: string,
    ok: boolean,
    owner: Owner,
    next: string,
    id?: CheckId,
  ) => checks.push({ id, name, next, ok, owner });
  const v = config.values;

  add(
    "SuiteCloud CLI (@oracle/suitecloud-cli) is installed in the project",
    existsSync(
      join(
        project,
        "node_modules",
        "@oracle",
        "suitecloud-cli",
        "src",
        "suitecloud.js",
      ),
    ),
    "maintainer",
    `Run npm install --save-dev @oracle/suitecloud-cli, then approve its install script: ${cliPostinstallApproval}. Read Oracle's license and accept it yourself. This package never accepts it.`,
    "cli",
  );

  const javaVersion = installedJavaVersion();
  add(
    `Java ${javaVersions.join(" or ")} is on the PATH`,
    // The major version: "17.0.4" is Java 17, but "170.0.1" is not.
    javaVersions.includes(javaVersion.split(".")[0] ?? ""),
    "maintainer",
    `Install Java ${javaVersions.join(" or ")} and make sure \`java -version\` works: the SuiteCloud SDK runs on no other version.`,
    "java",
  );

  const sdkRoot = join(homedir(), sdkFolder);
  const jarName = sdkFilename(project);
  add(
    "The SuiteCloud SDK jar is downloaded",
    jarName !== "" && existsSync(join(sdkRoot, "cli", jarName)),
    "maintainer",
    `The CLI's postinstall downloads the jar. Most likely it did not run: npm 12 blocks it until you approve its install script. In your project, run ${cliPostinstallApproval}, then read and accept Oracle's license yourself when it asks. This package never accepts it. After upgrading the CLI, approve and rebuild again. A headless machine needs a desktop install, or the maintainer to accept the license first.`,
  );

  add(
    "SuiteCloud login is set up (browser-based once, or CI)",
    loginFiles.some((file) => existsSync(join(sdkRoot, file))),
    "maintainer",
    "With SUITECLOUD_CI_PASSKEY unset, run the project's SuiteCloud CLI account:setup from the SDF folder, log in to the sandbox and choose a role. This one-time browser login installs Oracle's SuiteCloud Development Integration in the account.",
    "login",
  );

  const missing = [
    names.account,
    names.clientId,
    names.certificateId,
    names.sdfCertificateId,
  ].filter((name) => !v[name]);
  add(
    "Account, client id and both certificate ids are set",
    missing.length === 0,
    "maintainer",
    `Missing: ${missing.join(", ")}. Create the integration record and mapping in your sandbox, then save the values in .env.local (never the committed .env).`,
    "ids",
  );

  add(
    "The account is a sandbox",
    isSandboxAccount(v[names.account] ?? ""),
    "maintainer",
    `${names.account} must look like digits_SBn. Verification never runs in production.`,
    "sandbox",
  );

  for (const [label, id, key, expected, accepts] of [
    [
      "runner",
      "runner-key",
      names.privateKeyPath,
      "an EC P-256 key",
      (t: string) => t === "ec:prime256v1",
    ],
    [
      "SDF",
      "sdf-key",
      names.sdfPrivateKeyPath,
      "an RSA key of 3072 or 4096 bits",
      (t: string) => t === "rsa:3072" || t === "rsa:4096",
    ],
  ] as const) {
    const path = v[key] ?? "";
    const exists = path !== "" && existsSync(path);
    add(
      `The ${label} private key exists (${key})`,
      exists,
      "maintainer",
      `Generate the key pair outside the repository and set ${key} in .env.local.`,
      id,
    );
    if (exists) {
      add(
        `The ${label} private key is ${expected}`,
        accepts(keyType(path)),
        "maintainer",
        "Generate a key of that type and upload its new public certificate in a new mapping.",
        id,
      );
    }
  }

  const passkey = v[names.passkey] ?? env.SUITECLOUD_CI_PASSKEY ?? "";
  add(
    `${names.passkey} (or SUITECLOUD_CI_PASSKEY) is set, 32 to 100 letters and digits`,
    /^[A-Za-z0-9]{32,100}$/.test(passkey),
    "maintainer",
    `Generate a random passkey and save it as ${names.passkey} in .env.local. Keep a copy somewhere safe: it encrypts the stored credentials. Never set it user-wide.`,
    "passkey",
  );
  add(
    "SUITECLOUD_FALLBACK_PASSKEY is not set",
    !env.SUITECLOUD_FALLBACK_PASSKEY,
    "maintainer",
    "Unset it: the CLI refuses to run with both passkeys.",
  );

  const projectJson = join(config.sdfDir, "project.json");
  let authId = "";
  if (existsSync(projectJson)) {
    try {
      authId =
        (
          JSON.parse(readFileSync(projectJson, "utf8")) as {
            defaultAuthId?: string;
          }
        ).defaultAuthId ?? "";
    } catch {
      // A malformed project.json fails the step.
    }
  }
  add(
    `The results folder is set, inside the project (${resultsDirKey})`,
    config.resultsDir !== undefined &&
      insideProject(project, config.resultsDir),
    "maintainer",
    resultsDirGuidance,
  );

  const absent = [config.probesDir, config.resultsDir, config.sdfDir].filter(
    (dir): dir is string => dir !== undefined && !existsSync(dir),
  );
  add(
    "Project files: the probe, results and SDF folders exist and the SDF project has a default auth id",
    absent.length === 0 && authId !== "",
    absent.length > 0 ? "agent" : "maintainer",
    absent.length > 0
      ? "Run suitescript-verify init to create the missing folders."
      : "Run suitescript-verify setup-ci once the steps above pass, so project.json gets a default auth id (it reuses the SDF login another project on this machine registered for the same account).",
    "files",
  );

  add(`Runner role id: ${config.roleId}`, true, "agent", "");
  add(`Runner id: ${config.runnerId}`, true, "agent", "");

  return checks;
}

export function formatChecks(checks: Check[]): string {
  const lines = checks.map((c) =>
    c.ok
      ? c.warn
        ? `warn ${c.name}
     ${c.next ?? ""}`
        : `ok   ${c.name}`
      : `FAIL ${c.name}\n     ${c.owner === "maintainer" ? "Maintainer's own step" : "Agent can do this"}: ${c.next ?? ""}`,
  );
  const failed = checks.filter((c) => !c.ok);
  if (failed.length === 0) lines.push("\nAll checks passed.");
  else {
    const own = failed.filter((c) => c.owner === "maintainer").length;
    const total =
      failed.length === 1 ? "1 check failed" : `${failed.length} checks failed`;
    const whose =
      own === 0
        ? ""
        : own > 1
          ? `; ${own} are the maintainer's own steps: relay each next step`
          : `; ${failed.length === 1 ? "it" : "1"} is the maintainer's own step: relay its next step`;
    lines.push(
      own === 0
        ? `\n${total}.`
        : `\n${total}${whose} to the maintainer and wait. Never accept the license, create credentials or touch an account for them.`,
    );
  }
  return lines.join("\n");
}
