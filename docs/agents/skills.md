# Agent skills

The agent skills this repo relies on are committed in `.agents/skills/`, so every contributor and every agent uses the same copy, version controlled with the code. Two sources are installed, in full:

- [`oracle/netsuite-suitecloud-sdk`](https://github.com/oracle/netsuite-suitecloud-sdk/tree/master/packages/agent-skills): Oracle's NetSuite agent skills.
- [`mattpocock/skills`](https://github.com/mattpocock/skills): the workflow skills (triage, grilling, TDD, domain modeling, code review) that `AGENTS.md` and `docs/agents/*` assume.

## Tooling

Skills are managed with [`skills`](https://github.com/vercel-labs/skills), pinned in `devDependencies`. It stores them in `.agents/skills/` and records each skill's source, commit and content hash in `skills-lock.json`. Neither Oracle's skills nor Matt Pocock's are published to npm, so the lock file, not `package-lock.json`, pins them.

The CLI turns CRLF into LF before it hashes a skill, so a clone with any `core.autocrlf` setting writes the same lock.

Claude Code reads `.claude/skills/` instead. `skills.config.yaml` names `.agents/skills/` (`universal`) and Claude Code as the only targets, so `skills install` and `skills add` link each skill into `.claude/skills/` (junctions on Windows, symlinks elsewhere). `.claude/skills/` is gitignored: the links are local, and committed symlinks would not survive a Windows checkout.

## Commands

| Command                              | Does                                                                                                          |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| `npm run skills:install`             | Restores `.agents/skills/` from `skills-lock.json` and links it into `.claude/skills/`. Run it after cloning. |
| `npm run skills:list`                | Lists installed skills and their sources.                                                                     |
| `npm run skills:check`               | Exits 1 when any installed skill has an update.                                                               |
| `npm run skills:update`              | Updates every skill to its source's latest and rewrites the lock. The links keep working.                     |
| `npm run skills:add -- <owner/repo>` | Installs every skill from a new source and links it.                                                          |
| `npm run skills -- <args>`           | Runs any other `skills` command (`remove`, `find`, `--help`) without `npx`.                                   |

`skills:install` leaves skills that already match the lock as they are, adds any missing links, and fails in CI when a skill's content does not match the lock.

## Plugins that duplicate the skills

The `mattpocock-skills`, `netsuite-suitecloud`, `netsuite-ai-companion` and `netsuite-finance-analyst` Claude plugins carry the same skills. `.claude/settings.json` turns those plugins off in this repo (`enabledPlugins`, under each marketplace they come from), so Claude lists only the repo's copy. Other plugins, such as `netsuite-suiteskills`, stay on. A plugin ID that is not installed on your machine is ignored.

Each plugin ships a whole skill pack, and the repo's copy of the pack always wins. A plugin stays off here even when its version has a skill the repo's copy does not: the older org-synced `mattpocock-skills`, for example, still has `resolving-merge-conflicts`, which newer versions dropped. Only plugins whose pack the repo does not carry stay on.

## Updates

`.github/workflows/sync-skills.yml` runs `npm run skills:update` every Monday and opens a pull request when anything changed. A step after the update fails the job when anything outside `.agents/skills/` and `skills-lock.json` changed, which catches the CLI writing to another agent's folder. `skills update` does not read `skills.config.yaml`: it updates a skill already in `.agents/skills/` in place, but a skill missing from that folder would go to every agent the runner detects, which is all of them. The workflow sets `AI_AGENT=claude` to limit that to Claude Code. Do not edit files in `.agents/skills/` by hand: the next update overwrites them, and the lock hash stops matching.

Biome ignores `skills-lock.json` (`biome.jsonc`): the CLI generates it, and its key order (`version` first) fails `useSortedKeys`.

The update pull request is opened with the default token, so GitHub does not start the required checks on it. A maintainer has to start them (approve the workflow runs, or push to the branch) before it can merge. `.github/CODEOWNERS` requests the owner's review, but `main` does not require it, so read the diff before merging.
