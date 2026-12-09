import { readdirSync, readFileSync } from "node:fs";
import { UsageError } from "./shared.ts";

/** A file or folder shipped with the running package, wherever the package manager put it. */
const shipped = (path: string) => new URL(`../${path}`, import.meta.url);

/**
 * How a message sends its reader to a guide file, and to one of its sections by
 * the heading as written, so that it can be found in the output: a command,
 * which works under every package manager, rather than a path into the
 * installed package.
 */
export const guideCommand = (name: string, section?: string) =>
  `suitescript-verify guide ${name}${section === undefined ? "" : `, section: ${section}`}`;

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
    throw new UsageError("Usage: suitescript-verify guide [<name>]");
  }
  if (name === undefined) {
    process.stdout.write(readFileSync(shipped("README.md"), "utf8"));
    return 0;
  }
  const names = guideNames();
  const guideName = name.replace(/\.md$/, "");
  if (!names.includes(guideName)) {
    throw new UsageError(
      `No guide file "${name}". Run suitescript-verify guide for the README, or guide <name> for one of: ${names.join(", ")}.`,
    );
  }
  process.stdout.write(readFileSync(shipped(`guide/${guideName}.md`), "utf8"));
  return 0;
}
