import { readdirSync, readFileSync } from "node:fs";
import { UsageError } from "./shared.ts";

/** A file or folder shipped with the running package, wherever the package manager put it. */
const shipped = (path: string) => new URL(`../${path}`, import.meta.url);

/** The command that prints the README; a guide file's name follows it. */
const command = "suitescript-verify guide";

/** The command's form, for the help and its own usage error. */
export const guideUsage = "guide [<name>]";

/**
 * How a message sends its reader to a guide file: a command, which works
 * wherever the package is installed, rather than a path into it.
 */
export const guideCommand = (name: string) => `${command} ${name}`;

/**
 * How a message sends its reader to one section of a guide file: the command in
 * a sentence of its own, so it can be copied and run as it stands, then the
 * heading as written, which holds backticks and quotes, to find in the output.
 */
export const guideSection = (name: string, heading: string) =>
  `Run ${command} ${name}. Find the section headed: ${heading}.`;

/** The names `guide` takes: the guide files' names without `.md`. */
const guideNames = () =>
  readdirSync(shipped("guide"))
    .filter((file) => file.endsWith(".md"))
    .map((file) => file.slice(0, -".md".length))
    .sort();

/**
 * `guide [name]`: prints the README, or the guide file of that name, of the
 * running package, unchanged. The name must match a guide file exactly, case
 * included, so nothing outside the guide is read.
 */
export function guide(args: string[]): number {
  const [name, ...extra] = args;
  if (extra.length > 0) {
    throw new UsageError(`Usage: suitescript-verify ${guideUsage}`);
  }
  if (name === undefined) {
    process.stdout.write(readFileSync(shipped("README.md")));
    return 0;
  }
  const names = guideNames();
  const guideName = name.replace(/\.md$/, "");
  if (!names.includes(guideName)) {
    throw new UsageError(
      `No guide file "${name}". Run ${command} for the README, or ${command} <name> for one of: ${names.join(", ")}.`,
    );
  }
  process.stdout.write(readFileSync(shipped(`guide/${guideName}.md`)));
  return 0;
}
