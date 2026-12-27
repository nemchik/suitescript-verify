# Contributing

By taking part you agree to the [Code of Conduct](CODE_OF_CONDUCT.md). For a security problem, follow [SECURITY.md](SECURITY.md) instead of opening an issue.

Use the Node.js and npm versions in `package.json` `devEngines` (mirrored in `.nvmrc`). On any other version every npm command in this repository fails with `EBADDEVENGINES`, `npm ci` and `npm run build` included.

```sh
npm install
npm run skills:install   # optional: restores the agent skills for Claude Code
npm run test:local       # builds, then runs the tests against a fake SuiteCloud CLI, the faster way
npm test                 # the same tests as CI runs them, with a process for each run of the command
npm run format           # type-checks, then applies Biome's fixes
```

Use `npm run test:local` while you work, and `npm test` before you open a pull request. Both commands run the same tests on the same build, and differ in how they run it:

|                             | `npm run test:local`                                  | `npm test` (CI, and before opening a PR)          |
| --------------------------- | ----------------------------------------------------- | ------------------------------------------------- |
| A test file                 | One process, shared by every run of the command in it | One process                                       |
| The built command           | A new thread of that process for each run             | A new process for each run, as a person starts it |
| The fake SuiteCloud CLI     | A new thread for each run                             | A new process for each run                        |
| `git`, outside a repository | Its exit code, without starting it                    | A new process                                     |

Most of the time goes into starting processes, which is slow on Windows. A thread runs the same built file and keeps its own exit code, timers, globals and environment, but it is still a stand-in. An experiment that shared a process once hid a lost exit code and a timer left running, so CI starts the real command. `test/threads.test.ts` checks that a thread and a process agree on exit codes, timers, output and the environment. When a test fails in only one of the two, trust `npm test`. A run that writes past `process.stdout` and `process.stderr` (`fs.writeSync(1, ...)`, or a child process that inherits its output) fails in `npm run test:local`, because a thread cannot capture that.

In a test, run the command through `runBin` in `test/fixtures/bin.ts` (or `cli` in `project.ts`), so that it works both ways. Start a real process only when the test needs one, such as output read while the command is still running. A test must leave the environment and the working folder as it found them, and no timer running: `npm run test:local` fails the test that does not (`test/fixtures/local.ts`).

Git hooks (lefthook) run Biome on staged files before each commit.

Write features test-first through the CLI (`test/cli.test.ts`, against a fake SuiteCloud CLI). Use Conventional Commits. A lesson about using the package goes where "Adding a lesson" in `guide/troubleshooting.md` says. A release, build or toolchain problem in this repository goes in `docs/maintaining.md` instead, which does not ship because it does not apply to anyone using the package. Never set `SUITECLOUD_CLI_ACCEPT_LICENSE`; accepting Oracle's license is each project maintainer's act. For the same reason `package.json` denies the SuiteCloud CLI's install script in `allowScripts`: the tests use a fake CLI, so a contributor's install should never show the license or download the SDK. On npm 12.2.3, `npm ci` gave no warning and `npm rebuild @oracle/suitecloud-cli` skipped the script; whether npm 11 honours the deny is unverified.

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
