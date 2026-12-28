import {
  appendFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { deploySdf, readAccount } from "./sandbox.ts";

/**
 * The fake SuiteCloud CLI of a project in front of the fake sandbox (see
 * `project.ts`), as its own process: `object:list` and `file:list` answer from
 * the canned `objects.txt` and `files.json` (or, without one, what the
 * sandbox holds), and `project:deploy` applies the
 * SDF project in the working folder to the sandbox kept in `dir`. Every other
 * call than a listing goes to `calls.log`, and the last one to `calls.json`,
 * with the generated files it saw.
 * FAKE_FAIL_CALL is the number of the one that fails without reaching the
 * sandbox. FAKE_FAIL_LIST is the listing command that fails.
 */
export function suitecloud(dir: string) {
  const args = process.argv.slice(2);
  const [command] = args;
  const read = (name: string) =>
    existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : "";
  /** The scripts, record types and roles in the sandbox; the wording is this fake's own. */
  const objectList = () => {
    const { records, roles, scripts } = readAccount(dir);
    return [scripts, records, roles]
      .flatMap((held) => Object.keys(held))
      .map((id) => `${id}\n`)
      .join("");
  };
  /** The files in a folder and its subfolders, as `file:list` gives them. */
  const fileList = (folder: string) => {
    const { folders, items } = readAccount(dir);
    return Object.entries(folders)
      .filter(([path]) => `${path}/`.startsWith(`${folder}/`))
      .flatMap(([path, id]) =>
        items
          .filter((item) => item.kind === "file" && item.folder === id)
          .map(({ name }) => `${path}/${name}\n`),
      )
      .join("");
  };
  if (command === "object:list" || command === "file:list") {
    appendFileSync(join(dir, "lists.log"), `${JSON.stringify(args)}\n`);
    if (process.env.FAKE_FAIL_LIST === command) {
      process.stderr.write("listing failed\n");
      process.exitCode = 1;
      return;
    }
    const folder = args[args.indexOf("--folder") + 1] ?? "";
    process.stdout.write(
      command === "object:list"
        ? read("objects.txt") || objectList()
        : existsSync(join(dir, "files.json"))
          ? (JSON.parse(read("files.json"))[folder] ?? "")
          : fileList(folder),
    );
    return;
  }
  const list = (folder: string) =>
    existsSync(folder)
      ? readdirSync(folder, { encoding: "utf8", recursive: true })
      : [];
  const cabinet = join(process.cwd(), "src", "FileCabinet");
  const objects = join(process.cwd(), "src", "Objects");
  const sources = (name: string) =>
    list(cabinet)
      .filter((file) => file.endsWith(name))
      .map((file) => readFileSync(join(cabinet, file), "utf8"));
  const call = JSON.stringify({
    args,
    files: list(cabinet),
    license: process.env.SUITECLOUD_CLI_ACCEPT_LICENSE ?? null,
    objectFiles: list(objects),
    objects: list(objects).map((file) =>
      readFileSync(join(objects, file), "utf8"),
    ),
    requestsBefore: read("requests.log").split("\n").filter(Boolean).length,
    restletHost: sources("restlethost.js"),
    runner: sources("restlet.js"),
    scratch: sources("scratch.js"),
    suitelet: sources("suitelet.js"),
  });
  writeFileSync(join(dir, "calls.json"), call);
  appendFileSync(join(dir, "calls.log"), `${call}\n`);
  const made = read("calls.log").trim().split("\n").length;
  if (Number(process.env.FAKE_FAIL_CALL) === made) {
    process.stderr.write("deploy failed\n");
    process.exitCode = 1;
    return;
  }
  if (command !== "project:deploy") return;
  const dryRun = args.includes("--dryrun");
  process.stdout.write(
    [
      dryRun ? "PREVIEW SUMMARY" : "DEPLOY SUMMARY",
      "Account: Example Co",
      "Account ID: TSTDRV0000000",
      "Project: suitescript-verify",
      "",
    ].join("\n"),
  );
  const { refused, warnings } = deploySdf(dir, process.cwd(), dryRun);
  for (const warning of warnings) process.stdout.write(`WARNING: ${warning}\n`);
  if (refused !== undefined) {
    process.stderr.write(`${refused}\n`);
    process.exitCode = 1;
  }
}
