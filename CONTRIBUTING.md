# Contributing

By taking part you agree to the [Code of Conduct](CODE_OF_CONDUCT.md). For a security problem, follow [SECURITY.md](SECURITY.md) instead of opening an issue.

Use the Node.js and npm versions in `package.json` `devEngines` (mirrored in `.nvmrc`). On any other version every npm command in this repository fails with `EBADDEVENGINES`, `npm ci` and `npm run build` included.

```sh
npm install
npm run skills:install   # optional: restores the agent skills for Claude Code
npm test                 # builds, then runs the CLI tests against a fake SuiteCloud CLI
npm run format           # type-checks, then applies Biome's fixes
```

Git hooks (lefthook) run Biome on staged files before each commit.

Write features test-first through the CLI (`test/cli.test.ts`, against a fake SuiteCloud CLI). A test that deploys or runs a probe starts from `project()` in `test/fixtures/project.ts`: its fake sandbox (`test/fixtures/sandbox.ts`) loads the generated scripts and connects their calls. Type an answer only for what no deployed script gives. Use Conventional Commits. A lesson about using the package goes where "Adding a lesson" in `guide/troubleshooting.md` says. A release, build or toolchain problem in this repository goes in `docs/maintaining.md` instead, which does not ship because it does not apply to anyone using the package. Never set `SUITECLOUD_CLI_ACCEPT_LICENSE`; accepting Oracle's license is each project maintainer's act. For the same reason `package.json` denies the SuiteCloud CLI's install script in `allowScripts`: the tests use a fake CLI, so a contributor's install should never show the license or download the SDK. On npm 12.2.3, `npm ci` gave no warning and `npm rebuild @oracle/suitecloud-cli` skipped the script; whether npm 11 honours the deny is unverified.

## Writing the guide

The guide is the README plus the files in `guide/`: everything a project that uses the package needs. People and agents read the copy installed with their version in `node_modules`, not this repository, so:

- **Everything a consumer needs ships in the guide.** Never point it at a file the package does not publish (this repository's docs, ADRs, tests or config). `npm test` fails when a guide file names one, or links to a file or `#anchor` that does not ship.
- **The README stays install and usage only:** the badges, the pitch, the agent pointer, the license note, install, a basic quick start, the index of guide files and the license. Everything else goes in the guide file of its topic.
- **Rules for agents go in `guide/agents.md`,** not the README. The README's first lines send agents there.
- **Order in a guide file:** a title, a short introduction, then the sections. Link to another file's section as `file.md#anchor`.
- **Steps are numbered**, with at most one code block each.
- **Settings and errors go in tables.**
- **Troubleshooting is by symptom:** each heading is what the person sees (the message or the failure), and the body gives the cause and the fix.
- **Exactly three badges:** npm version, CI and license.
- **Notes are plain bold lines** starting `**Note:**`, not blockquotes or GitHub alerts.
- **A platform fact is verified only once a sandbox run showed it.** The guide's own facts about NetSuite follow the same rule as the claims it teaches projects to check: anything a run has not shown is marked **unverified** in one sentence. State a verified fact as the run observed it, with the NetSuite version ("at 2026.2 the runner sees only the first value"), not the cause you infer from it ("`requestSuitelet` keeps only the first value"). The pull request whose run verifies a fact replaces its unverified sentence. A figure taken from Oracle's documentation (a unit cost, a time limit) is a claim, not a measurement, wherever it appears: a spec or ticket that uses one names the run that showed it or marks it unverified, and so does the guide.
- **No file passes 300 lines.** `npm test` fails when one does. Bring the maintainer a plan to split that file before splitting it, and update the CLI messages that name it (they name a file through `guideCommand` and a section through `guideSection`, and `npm test` checks each one).
