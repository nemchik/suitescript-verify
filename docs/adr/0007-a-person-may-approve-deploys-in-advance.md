# A person may approve deploys in advance

ADR 0005 has a person approve writes at each deploy, by typing the highest level being deployed at a terminal. That stays the default. A person may now also give a **standing approval** (`suitescript-verify approve --level <level> --days <n>`): a grant that lets `deploy --approved` run with no terminal while every bound in it holds, so an agent can deploy probes while the person is away. `suitescript-verify revoke` ends it at once.

The grant is bound to the sandbox account, the runner id, the runner's role id, the folder it was made in, a highest level (the order `deploy` already uses: `VIEW`, `WRITES`, `CREATE`, `EDIT`, `FULL`) and an end date at most 30 days away. A deploy with no terminal refuses unless all of them hold, and names each one that fails. It covers deploys only: `cleanup` and `setup` still need a person, and production, the SuiteCloud license and credentials are never covered.

**It is a guard against mistakes, not a security boundary.** An agent with a shell can write the grant file, fake a terminal, or run the SuiteCloud CLI directly with the passkey in `.env.local`, and it could do the last two before this decision. The guide says so, and says which agent permission rules to pair the grant with.

Two bounds are there because nobody is watching:

- **The SDF login's account is checked.** The SuiteCloud CLI deploys wherever the login named in `project.json` points, not to `SUITESCRIPT_VERIFY_ACCOUNT`. So an unattended deploy asks `account:manageauth --info` which account the login is for, and refuses if it is another one or cannot be read.
- **The probes are checked again before each of the two SDF deploys**, by build fingerprint, so a probe edited after the level was computed is not deployed.

**What the level means.** It is the highest level a probe declares, as in ADR 0005. It does not count the scratch area, whose permissions every writing probe's role holds: Documents and Files at `FULL`, so the whole File Cabinet. So `WRITES` allows more than its place below `CREATE` suggests, and a level never limits which record types a probe touches. Changing the order or counting the scratch area would make every writing probe `FULL` (ADR 0005), so `approve` says this in plain words before the person types the level.

## Considered options

- A flag or an environment variable that skips the confirmation: rejected, an agent could set it, it would not expire, and it would say nothing about level or account.
- Keeping the grant in `.env.local`: rejected, that file is copied into worktrees, so revoking in one folder would leave the copies. The process environment also overrides it.
- Signing the grant: rejected, any key the CLI can read is one the agent can read. The grant holds a plain hash that catches a hand edit, such as a later end date, and nothing claims more for it.
- Limiting the grant to named probes or permission keys: rejected for now, a new probe is what the person wants deployed without being asked, and the table and the log show what was.
- Letting the grant cover `cleanup`: rejected, it switches everything off and deletes, and nothing waits on it.

## Consequences

Nobody has to read a probe before it runs in the sandbox while a grant holds. In its place are the bounds, the printed table of writing probes and a line in a local log for each unattended deploy (time, level, probes, build fingerprint, no account identifier).

The grant and the log are gitignored files beside `.env.local`. `approve` refuses until they are ignored, and a deploy ignores a grant that git tracks, so an approval never arrives through a commit.
