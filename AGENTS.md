## Agent skills

### Issue tracker

Issues are tracked in GitHub Issues (`nemchik/suitescript-verify`) via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default five-label vocabulary (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.

### Workflow

ask-matt maps how the skills chain. It is user-invoked, so the agent reads it as files rather than calling it: its `SKILL.md` and `PHASE-BOUNDARIES.md`, from `.agents/skills/ask-matt/` when this repo carries it, else from the newest `ask-matt/` in the Claude plugin cache. Read them before the first skill and whenever a skill finishes its job, then end with the next step and the boundary move its tree picks, with the reason. ask-matt lags the skills: before stating what a skill does or skipping a step, read that skill's `SKILL.md`, which wins.

### Skills

Oracle's and Matt Pocock's skills are committed in `.agents/skills/` and managed with `npm run skills:*`. See `docs/agents/skills.md`; run `npm run skills:install` after cloning.

## GitHub Actions

Pin each action to its latest stable release (`gh api repos/<owner>/<repo>/releases/latest`) by commit SHA, with the semver in a trailing comment. Tool versions come from `package.json` `devEngines` (Node, npm), mirrored in `.nvmrc` and `.tool-versions`; change them in all three.

Accepting Oracle's SuiteCloud SDK license is the maintainer's act, never an agent's, and never this package's: do not set `SUITECLOUD_CLI_ACCEPT_LICENSE` in a shell, a file, a workflow or the code. CI installs with `--ignore-scripts` and tests against a fake SuiteCloud CLI.

## Code

Source is TypeScript in `src/` and compiles to `dist/` (gitignored, published). Run `npm run format` before committing; CI runs `biome ci --error-on-warnings` and `tsc`. Build features test-first (`tdd`), through the CLI: `test/cli.test.ts` runs the built bin in a temporary project with a fake `@oracle/suitecloud-cli`.

## Verification

This package is the verification tooling, and its guide (the README plus `guide/`) ships with each version and covers everything: the method, setup, deploy, probes, settings and troubleshooting. Read the files for the area before changing the runner or a probe flow. Before editing the guide, read "Writing the guide" in `CONTRIBUTING.md`. Everything a downstream project needs must be in the published package, so do not move guidance into a file the package does not ship. When you hit a problem the guide does not describe, add the lesson in the same pull request where "Adding a lesson" in `guide/troubleshooting.md` says, and correct an entry that proves wrong. Never run a real deploy yourself unless a standing approval covers it (`guide/deploy.md`), never run a real cleanup, never run `approve` or write its grant file, never create credentials, never touch production, and never put an account number, URL, user, token or real record id in the repository.

For a sandbox check of a pull request, follow `docs/agents/sandbox-check.md` from the hand-off through reviewing the fixes, and give the downstream session its prompt.

## Releases

Publishing uses npm trusted publishing (OIDC) from `.github/workflows/release.yml`; do not add an `NPM_TOKEN`.
