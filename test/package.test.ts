import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { describe, it } from "node:test";

const root = new URL("..", import.meta.url);

/** The files `npm pack` would publish, from a dry run (nothing is written or sent). */
function packedFiles(): string[] {
  const result = spawnSync("npm pack --dry-run --json --ignore-scripts", {
    cwd: root,
    encoding: "utf8",
    shell: true,
  });
  assert.equal(result.status, 0, result.stderr);
  // npm 11 prints an array of packages; npm 12 prints an object keyed by name.
  type Pack = { files: { path: string }[] };
  const parsed = JSON.parse(result.stdout) as Pack[] | Record<string, Pack>;
  const [pack] = Array.isArray(parsed) ? parsed : Object.values(parsed);
  assert.ok(pack, "npm pack reported no package");
  return pack.files.map((file) => file.path);
}

/** Every file this repository tracks. */
function repositoryFiles(): string[] {
  const result = spawnSync("git", ["ls-files"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.split("\n").filter(Boolean);
}

/** The CLI's TypeScript sources, whose messages the guide checks read. */
const cliSources = () =>
  repositoryFiles().filter(
    (file) => file.startsWith("src/") && file.endsWith(".ts"),
  );

/** The guide files that ship beside the README. */
const guideFiles = [
  "guide/agents.md",
  "guide/verification-method.md",
  "guide/setup.md",
  "guide/deploy.md",
  "guide/probes.md",
  "guide/suitelet-probes.md",
  "guide/troubleshooting.md",
  "guide/user-event-probes.md",
];

/** No file of the guide passes this many lines: past it, the next split is due. */
const lineCap = 300;

/** GitHub's anchor for a heading: lower case, punctuation dropped, spaces as hyphens. */
function slug(heading: string): string {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");
}

/** A Markdown file's headings outside code blocks, in order: each one's level and its text as written. */
function headingLines(markdown: string): { level: number; text: string }[] {
  const found: { level: number; text: string }[] = [];
  let fenced = false;
  for (const line of markdown.split("\n")) {
    if (line.startsWith("```")) fenced = !fenced;
    const [, hashes, text] = (!fenced && /^(#{1,6}) (.+)$/.exec(line)) || [];
    if (hashes && text) found.push({ level: hashes.length, text: text.trim() });
  }
  return found;
}

/** The anchors a Markdown file's headings give, numbered as GitHub numbers repeats. */
function anchors(markdown: string): Set<string> {
  const found = new Set<string>();
  for (const { text } of headingLines(markdown)) {
    const base = slug(text);
    let anchor = base;
    for (let n = 1; found.has(anchor); n++) anchor = `${base}-${n}`;
    found.add(anchor);
  }
  return found;
}

/** A Markdown file's headings below the title, as written. */
const headings = (markdown: string) =>
  new Set(
    headingLines(markdown)
      .filter(({ level }) => level >= 2)
      .map(({ text }) => text),
  );

/** What a published version must hold; a build that is missing fails here instead of passing the stray check on an empty list. */
const required = [
  "LICENSE",
  "README.md",
  ...guideFiles,
  "dist/bin/suitescript-verify.js",
  "dist/cli.js",
  "package.json",
  "templates/runner.template.js",
  "templates/sdf/manifest.xml",
];

describe("the published package", () => {
  const files = packedFiles();

  it("holds the built CLI, its templates, the guide, the license and package.json", () => {
    assert.deepEqual(
      required.filter((file) => !files.includes(file)),
      [],
    );
  });

  it("holds nothing else", () => {
    const allowed = [
      /^dist\//,
      /^templates\//,
      /^README\.md$/,
      /^guide\/[a-z-]+\.md$/,
      /^LICENSE$/,
      /^package\.json$/,
    ];
    const stray = files.filter((file) => !allowed.some((a) => a.test(file)));
    assert.deepEqual(stray, []);
  });

  const guide = files.filter((file) => file.endsWith(".md"));
  const read = (file: string) => readFileSync(new URL(file, root), "utf8");

  /** Whether a file ships and, for an anchor, holds a heading that gives it. */
  const resolves = (file: string, anchor?: string) =>
    files.includes(file) &&
    (anchor === undefined || anchors(read(file)).has(anchor));

  /** A page's links that stay in the package (a URL points outside it), against the page's folder. */
  const links = (page: string) =>
    [...read(page).matchAll(/\]\(([^)#\s]*)(?:#([^)\s]+))?[^)]*\)/g)]
      .filter((m) => !/^[a-z]+:/i.test(m[1] as string))
      .map((m) => ({
        anchor: m[2],
        target: m[1] ? posix.join(posix.dirname(page), m[1]) : page,
      }));

  it("ships a guide that names no file the package leaves out", () => {
    const unshipped = repositoryFiles().filter(
      (file) => !files.includes(file) && file !== ".gitignore",
    );
    const found = guide.flatMap((page) => {
      const brokenLinks = links(page)
        .map(({ target }) => target)
        .filter((target) => !files.includes(target));
      // Text is checked for this repository's files that do not ship.
      // `.gitignore` names the downstream project's own file.
      const text = read(page).replace(/[a-z]+:\/\/\S+/gi, "");
      const named = unshipped.filter((file) =>
        new RegExp(
          `(^|[\\s\`("'\\[])${file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[\\s\`)"'\\],:;.])`,
          "m",
        ).test(text),
      );
      return [...brokenLinks, ...named].map((target) => `${page}: ${target}`);
    });
    assert.deepEqual(found, []);
  });

  it("links every anchor to a heading in the file it names", () => {
    const broken = guide.flatMap((page) =>
      links(page)
        .filter(
          ({ target, anchor }) =>
            anchor !== undefined && !resolves(target, anchor),
        )
        .map(({ target, anchor }) => `${page} -> ${target}#${anchor}`),
    );
    assert.deepEqual(broken, []);
  });

  it(`keeps every file of the guide to ${lineCap} lines or fewer`, () => {
    const long = guide
      .map((page) => ({
        lines: read(page).replace(/\n$/, "").split("\n").length,
        page,
      }))
      .filter(({ lines }) => lines > lineCap);
    assert.deepEqual(long, []);
  });

  it("sends agents from the README to their rules and links every guide file", () => {
    const readme = read("README.md");
    // Each entry links its file and shows the command that prints it.
    const unlinked = guideFiles.filter(
      (page) =>
        !readme.includes(
          `](${page}) (\`suitescript-verify guide ${posix.basename(page, ".md")}\`)`,
        ),
    );
    assert.deepEqual(unlinked, []);
    assert.match(readme, /\*\*Agents:\*\* read \[guide\/agents\.md\]/);
  });

  it("sends the CLI's messages to the guide through the guide command, never a path", () => {
    // Comments may name this repository's files; the code's strings may not
    // name a guide file, the package's install folder or a path into it.
    const code = (source: string) =>
      read(source)
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "");
    const paths = cliSources().flatMap((source) =>
      [
        ...code(source).matchAll(
          /installed package's[^`"\n]*|guide\/[a-z-]+\.md\b|node_modules\/suitescript-verify/g,
        ),
      ].map((m) => `${source}: ${m[0]}`),
    );
    assert.deepEqual(paths, []);
  });

  it("names in the CLI's messages only guide files and sections that ship", () => {
    const wrong = cliSources().flatMap((source) => {
      const code = read(source);
      const readme = [...code.matchAll(/in the README|the README's/g)].map(
        (m) => `${source}: ${m[0]}`,
      );
      const pages = [
        ...code.matchAll(/(guide\/[a-z-]+\.md)(?:#([a-z0-9_-]+))?/g),
      ]
        .filter(([, page, anchor]) => !resolves(page as string, anchor))
        .map((m) => `${source}: ${m[0]}`);
      // guideCommand names a file in double quotes; guideSection also names a
      // heading, verbatim as it reads, in backticks.
      const calls = [...code.matchAll(/guide(?:Command|Section)\(([^)]*)\)/g)];
      const commands = calls
        .filter(([, call]) => {
          const m =
            /^\s*"([a-z-]+)"\s*(?:,\s*`((?:[^`\\]|\\.)*)`\s*)?,?\s*$/.exec(
              call as string,
            );
          if (!m) return true;
          const page = `guide/${m[1]}.md`;
          if (!files.includes(page)) return true;
          if (m[2] === undefined) return false;
          return !headings(read(page)).has(m[2].replace(/\\(.)/g, "$1"));
        })
        .map((m) => `${source}: ${m[0]}`);
      return [...readme, ...pages, ...commands];
    });
    assert.deepEqual(wrong, []);
  });

  it("carries no verification results, credentials or the repository's own docs and tests", () => {
    for (const file of files) {
      assert.doesNotMatch(
        file,
        /(^|\/)(docs|test|verification|results)\/|\.env|\.pem$|\.key$/,
        file,
      );
    }
  });
});
