# suitescript-verify

[![npm version](https://img.shields.io/npm/v/suitescript-verify)](https://www.npmjs.com/package/suitescript-verify)
[![CI](https://img.shields.io/github/actions/workflow/status/nemchik/suitescript-verify/ci.yml?branch=main&label=CI)](https://github.com/nemchik/suitescript-verify/actions/workflows/ci.yml)
[![license](https://img.shields.io/npm/l/suitescript-verify)](LICENSE)

Run probes in a NetSuite **sandbox** to verify what SuiteScript modules do, from a CLI that is safe to hand to an agent: sandbox only, a person approves every write at a terminal, and output is scrubbed of identifiers.

**Note:** this package never accepts Oracle's SuiteCloud license. Install `@oracle/suitecloud-cli` in your project, approve its install script and accept the license yourself (see [Setup](#doing-it-by-hand), step 2, which also covers an npm without the `install-scripts` command).

```sh
npm install --save-dev suitescript-verify @oracle/suitecloud-cli
npm install-scripts approve @oracle/suitecloud-cli
npm rebuild @oracle/suitecloud-cli
npx suitescript-verify help
```

Quick start, at your own terminal: `init` scaffolds the folders and offers to continue into the guided `setup`, which ends with the first deploy and `doctor`. Then write a probe and run it.

```sh
npx suitescript-verify init
npx suitescript-verify run <probe>
```

This README is the whole guide and ships with each published version. Read the copy installed with the package, which matches the version you use: `suitescript-verify init` prints its path (it is in `node_modules/suitescript-verify/` under npm and pnpm).

## Contents

- [Verification method](#verification-method): when to verify, how, and how to record it
- [Setup](#setup): `init`, then the guided `setup`, or each step by hand
- [Deploy](#deploy): put the runner in the sandbox
- [Cleanup](#cleanup): what it leaves, and what it lists
- [Probes](#probes): write and run them, and what the guardrails do not stop
- [Settings](#settings): every `SUITESCRIPT_VERIFY_` key
- [Upgrading from 2.x](#upgrading-from-2x): what 3.0 changes, in the order to act on it
- [Upgrading from 1.x](#upgrading-from-1x): turn the old runner off first, then the role
- [Troubleshooting](#troubleshooting): by symptom
- [Adding a lesson](#adding-a-lesson)
- [Development](#development)

## Verification method

Oracle's skills, type definitions and documentation disagree with each other and sometimes with the platform. A verification is a test run in a NetSuite account that shows what the platform actually does. Where a source's claim about platform behavior and the verified behavior differ, the verified behavior wins.

### When to verify

Verify, or mark the claim **unverified**, whenever you depend on what the platform accepts, rejects or returns, research how a module, method or script type behaves, or find a source that contradicts itself or another. An unverified claim stays marked unverified until a results page settles it. Do not guess a result, and do not mark a claim verified from a paraphrase of documentation: verified means a test ran.

### For agents

- If you can run the test yourself, do: a **probe** runs in a sandbox through the runner, RESTlet and Suitelet probes alike. Run `suitescript-verify doctor` first, and again after every deploy: its last step asks the deployed runner for its self-check. It only reads, so it is always safe to run.
- Setup is mostly the person's (browser login, role, certificate). Ask the person to run `suitescript-verify setup` in their own terminal: it refuses to run without one, so you never handle a credential or a typed confirmation. When a `doctor` check fails, relay its next step and wait.
- Never add a permission to the runner's role by hand: it holds only what logging in needs, and a probe declares what it needs with `@permission` and runs under an execution role (see [Permissions](#permissions)). No deploy removes a hand-added one.
- Never run anything in production, never create credentials, and never run a real deploy or cleanup yourself: both need a person at a terminal.
- Never tell the person to remap or reuse a certificate mapping: a machine-to-machine mapping cannot be changed, and a certificate cannot be used again. Any role change needs new key pairs and new mappings (see [Changing a certificate's role](#changing-a-certificates-role)).
- Send a write to a writing probe, never to a hand-run script (see [Permissions](#permissions)). Prompt the person to run a snippet by hand (the methods below) only when a probe cannot run: setup cannot pass, or the claim needs a person (see [Which method a claim needs](#which-method-a-claim-needs)). Give the exact snippet and say where to run it.
- Before you write a batch of probes, read [Probes](#probes) and [Troubleshooting](#troubleshooting): each probe change costs a deploy, and one bad probe can take the whole runner down.

### Methods

Record the method, the NetSuite version (for example `2026.2`; Help > About), and whether the account is a sandbox or production.

| Method                          | Use it for                                                        | Limits                                                                                                                                                                                                |
| ------------------------------- | ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The runner (a deployed RESTlet) | RESTlet and Suitelet behavior, reads and writes                   | Sandbox only; RESTlet and Suitelet probes only (a Suitelet probe runs in the Suitelet host, which the runner calls); a person approves every writing probe at deploy                                  |
| Browser console                 | Client scripts                                                    | Runs in the browser's engine, so it says nothing about server-only behavior (`typeof performance` differs between the two)                                                                            |
| Script debugger                 | Quick server checks (Customization > Scripting > Script Debugger) | Behaves differently from a deployed script in places (`util.nanoTime` throws there); confirm a surprising result with a deployed script                                                               |
| A deployed script               | The authoritative server result                                   | Upload a script, create the Script record and a Deployment (status Testing, audience yourself) and call it; other script types can behave differently from a RESTlet, so test the type you care about |

In the browser console, open any record page, open the developer tools, load modules with `require` and print the results:

```js
require(["N/util"], function (u) {
    console.log(JSON.stringify({ isArray: u.isArray([]) }));
});
```

For a deployed script, a minimal Suitelet opened from its deployment URL is enough: wrap each check in its own `try/catch` and write the results as JSON (`THROWS: <name>: <message>` for a throw), so one throw does not hide the rest.

**Note:** do not put the account number in a verification, nor an account URL, user, token or the internal id of a real record. They identify a company's account, they are not needed to reproduce a result, and they are a security risk in a public repository. Replace ids with placeholders.

### Which method a claim needs

Oracle's [SuiteScript 2.x Modules](https://docs.oracle.com/en/cloud/saas/netsuite/ns-online-help/chapter_4220488571.html) table says where each module runs (unverified, and possibly wrong in places: it lists `N/error` as server only). By it, probes reach every server-side module function, writes included once a person approves a writing probe at deploy (see [Deploy](#deploy)); a person reaches only what a probe cannot do: a redirect, and client code. No module runs only in a server script type other than RESTlet or Suitelet, so Map/Reduce, Scheduled, User Event and the others add behavior of their own (entry points, context objects, governance, `runtime.executionContext`), not modules. Client code runs only in a browser, which the runner cannot drive: a headless browser needs a UI login, and the package never creates or stores one.

| A claim about                                                                                                   | Method                                                                                                                         |
| --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `N/scriptTypes/restlet`, or a server-side module function in no other row                                       | A RESTlet probe (or a Suitelet probe)                                                                                          |
| `N/ui/serverWidget` pages, or the response, headers and cookies a Suitelet sets                                 | A [Suitelet probe](#suitelet-probes)                                                                                           |
| A write (`record.save`, `task.submit`, `email.send`)                                                            | A [writing probe](#permissions) (`@writes`, or a permission above `VIEW`), against the [scratch area](#the-scratch-area) first |
| A redirect (`N/redirect`, `sendRedirect`)                                                                       | A deployed script, run by a person: a Suitelet probe [cannot redirect](#suitelet-probes)                                       |
| `N/currentRecord`, `N/ui/dialog`, `N/ui/message`, `N/portlet`, or the client side of a module that runs on both | The browser console, or a deployed Client script for its entry points, run by a person                                         |
| The behavior of Map/Reduce, Scheduled, User Event or any other type besides RESTlet and Suitelet                | A deployed script of that type, run by a person (the runner has no host for these types yet)                                   |

### Documenting a verification

Write one page per verification (lowercase, hyphens, for example `util-each.md`) in your project's results folder. Every section is required: a verification without its test, results and decision is not a verification. `run <probe> --draft` writes the page with the test, NetSuite version and results filled in.

```markdown
# <What was verified>

- **NetSuite version:** 2026.2
- **Account type:** sandbox
- **Date:** YYYY-MM-DD
- **Method:** browser console | script debugger | deployed <script type> | deployed RESTlet (the runner) | deployed Suitelet (the Suitelet host, called by the runner)
- **Probe:** the path to the probe, when there is one

## Test

The script, verbatim, so anyone can run it again.

## Results

The raw output, including error messages.

## Explanation

What the results mean, and how they relate to what each source claims.

## Decision

What was decided because of the results.
```

## Setup

Every step that creates a credential or accepts a license is the person's. `init` creates none.

```sh
suitescript-verify init    # scaffold the folders; at a terminal it offers to continue into setup
suitescript-verify setup   # the guided setup, at your own terminal
```

Install the SuiteCloud CLI and gitignore `verification/.env.local` first (steps 2 and 3 below). Then `setup` walks through the rest in order. It skips each step `doctor` already passes, so after a failure you fix the cause and run it again, and it picks up where it stopped. It refuses to run without a terminal, so an agent never handles a credential or a typed confirmation, and it needs the folders `init` creates.

1. **SuiteCloud CLI and Java.** If `doctor`'s CLI or Java check fails, `setup` prints the fix and stops. Installing the CLI, approving its install script and accepting Oracle's license stay yours (step 2 under [Doing it by hand](#doing-it-by-hand)).
2. **Certificate pairs.** It generates the missing pairs as `certificate` does and saves their key paths (`setup --keys-dir <path>` moves them).
3. **The sandbox checklist.** It prints the one-trip checklist (the integration record's flags and scopes, the role's name and id to assign to yourself, which public certificate file goes to which mapping, with its path, and the one-time browser login) and waits for Enter. Step 5 under [Doing it by hand](#doing-it-by-hand) explains each item. It is not skipped when step 2 generated a pair, since a new pair needs a new mapping.
4. **Account, client id and certificate ids.** It asks for each without echoing it (the terminal is in raw mode, so nothing typed appears on screen or in a terminal log) and writes it to `verification/.env.local` only, never printing it. Press Enter to keep a value that is already set, or type a new one to replace it. When step 2 generated a pair, this step is not skipped and asks for that pair's new certificate id, with no value to keep. An account that is not a sandbox (`digits_SBn`) is asked again.
5. **Passkey**, as `passkey` does.
6. **`setup-ci`**, which registers the SDF login.
7. **The first deploy.** Type the level word to deploy now (the highest level among the writing probes: `VIEW` when no probe writes; setup prints the table of writing probes first), which also takes over the runner's role; press Enter to skip it and deploy later with `deploy --approved`. It is skipped when the runner already passes its self-check.
8. **`doctor`**, with the self-check. Its exit code is `setup`'s.

`certificate`, `passkey`, `env set`, `setup-ci` and `deploy` keep working on their own, for a pipeline or a one-off fix.

### Doing it by hand

1. **Scaffold.** `suitescript-verify init` creates `verification/probes`, `verification/sdf`, your results folder and a committed `verification/.env` of layout keys, then prints a to-do list. `--dir <path>` moves `verification/`.
    - The package imposes no layout for results. Where results pages live is your choice, set as `SUITESCRIPT_VERIFY_RESULTS_DIR` in the committed `.env` (a path inside the project).
    - `init` will not pick it for you: at a terminal it asks (suggesting `docs/verification/results`), and without one it needs `--results-dir <path>`, for example `init --results-dir docs/verification/results`.
    - A project that already sets the key is not asked again, and a command that needs the folder without the key stops and names it.
2. **Install the SuiteCloud CLI** (`@oracle/suitecloud-cli`) in your project, approve its install script and accept Oracle's license yourself:

    ```sh
    npm install --save-dev @oracle/suitecloud-cli
    npm install-scripts approve @oracle/suitecloud-cli
    npm rebuild @oracle/suitecloud-cli
    ```

    - The CLI's postinstall shows the license and downloads the SuiteCloud SDK jar. npm 12.2.3 skipped it until it was approved. Approving is yours, like the license: approve this package only, never every package's scripts. `npm rebuild` then runs it.
    - npm 11.19.1 warned that the script is not covered by `allowScripts`; whether it still ran the script is **unverified** (npm 11's documentation disagrees with itself, and a stand-in package with a postinstall, not the CLI, did run). Approving there too readies the project for npm 12. On an npm with no `install-scripts` command, skip the last two commands; that it ran the script during the install is **unverified**.
    - npm 12.2.3's approval named the installed version (`"@oracle/suitecloud-cli@4.1.1": true` in `allowScripts`), so after upgrading the CLI, approve and rebuild again. That an upgraded CLI is then blocked again is what npm's documentation says, **unverified** here.
    - On a desktop machine the postinstall opens the license. A headless machine needs the maintainer to accept it first, or an install with `--ignore-scripts` (see [Troubleshooting](#the-suitecloud-cli-postinstall-exits-3)).
3. **Gitignore `verification/.env.local`** before saving any value: it holds credentials.
4. **Create the certificate pairs.** `suitescript-verify certificate` generates both key pairs outside the project with `openssl` (`--keys-dir`, default `~/.suitescript-verify`; `--only runner|sdf`; `--overwrite` or `--keep`).

    | Pair   | Key type                             | Used for                                                 |
    | ------ | ------------------------------------ | -------------------------------------------------------- |
    | Runner | EC P-256, signed ES256               | The token for calls to the runner                        |
    | SDF    | RSA-4096 with an RSA-PSS certificate | Oracle's SDK login (PS256), which only parses an RSA key |

    Oracle allows one certificate per integration, role and entity, so the two pairs cannot be shared, and an EC key fails the SDF login (see [Troubleshooting](#setup-ci-fails-with-an-error-with-the-private-key)).
5. **In the sandbox, in one visit, create the integration record, the runner's role and both certificate mappings.**
    - **The integration record** needs more than the machine-to-machine grant: also check **Token-based Authentication** and **TBA: issuetoken Endpoint** (both were checked in the working setup; whether the second is needed is not settled) and the RESTlets and REST Web Services scopes (see [Troubleshooting](#every-call-fails-with-401-invalid_login_attempt)). Copy its client id when you save it: it is shown only once.
    - **The runner's role:** create it with its name, its id and only the permission _Log in using OAuth 2.0 Access Tokens_ (Full), and assign it to yourself on your employee record (Access > Roles). A role without that permission is not in the mapping's role list. The id is `customrole_<runner id>` (`customrole_suitescript_verify` by default; `doctor` prints the one in use): type the part after `customrole` (`_suitescript_verify`) in the ID field, and NetSuite adds the prefix. The name is `ssv runner role <runner id>`. Every deploy writes the role as an SDF object, so the first deploy takes it over and gives it `ADMI_LOGIN_OAUTH2` (Log In Using OAuth 2.0 Access Tokens) and `ADMI_RESTWEBSERVICES` (REST Web Services), both at Full and nothing else, on the Account center, with every other flag at its default. The permissions probes declare never go on this role: each distinct set gets its own role, which the deploy writes (see [Permissions](#permissions)), so this is the only role you create. **Note:** a deploy adds and updates the permissions it declares and never removes others. A permission added by hand survives every deploy, and so does _Other Addresses_ (Full), which NetSuite adds itself to a role made in the UI. So the role is least-privilege only while nobody adds to it. To remove a permission, edit the role (Setup > Users/Roles > Manage Roles), delete its line and save. `doctor` checks the self-check for missing permissions, and warns of extra keys when the runner's token may read them (see [`doctor` warns that the runner's role holds extra permissions](#doctor-warns-that-the-runners-role-holds-extra-permissions)); an agent lists the role's permissions with SuiteQL: `SELECT rp.permkey, rp.permlevel FROM role r JOIN rolepermissions rp ON rp.role = r.id WHERE LOWER(r.scriptid) = '<role id in lower case>'` (the same match `doctor` uses, since NetSuite may return a script id in upper case).
    - **The SDF certificate** maps to a role that can deploy, never the runner's role, since a deploy that rewrote its own login role would strip the permissions the next deploy needs. In a sandbox map it to Administrator; otherwise use a deploy role with SuiteScript, Documents and Files, Allow JS/HTML Uploads and Bulk Manage Roles. Deploying the runner's role needs Bulk Manage Roles, which Administrator has.
    - **The runner certificate** maps to the runner's role. A mapping cannot be changed later: to move a certificate to another role, see [Changing a certificate's role](#changing-a-certificates-role).
    - **Each project needs its own role.** A deploy rewrites the role, so two projects deploying one role would overwrite each other. The default id follows the runner id, so projects with their own runner id (see [Deploy](#deploy)) already have their own role. `SUITESCRIPT_VERIFY_ROLE_ID` sets another id and wins over the default; do not rely on changing an id later, since a custom role's id may be read-only after saving. The platform rejects a role id over 40 characters, `customrole_` included, so the id after the prefix is at most 29 characters; the package refuses a longer one before it reaches the sandbox.
    - **In a OneWorld account** the role gets every subsidiary: the generated role names none, so it deploys in any account.
6. **Save the settings.** `suitescript-verify passkey` generates the SuiteCloud passkey into `verification/.env.local`. `suitescript-verify env set NAME=value` saves any other key there (values are never printed; a different existing value is kept unless `--overwrite`). See [Settings](#settings) for the names.
7. **Run `suitescript-verify doctor`** until every step passes. It checks the SuiteCloud CLI, Java 17 or 21, the SuiteCloud SDK jar and login, account, sandbox, certificates, passkey and project files, says which failing steps are the maintainer's own, and exits 1 while any fails. Its last step calls the deployed runner's self-check (see [Deploy](#deploy)), so before the first deploy it fails with "Deploy first"; every other step should pass by then.
8. **`suitescript-verify setup-ci`** (for a pipeline) registers the SDF login (auth id `suitescript-verify`) with your project's SuiteCloud CLI, passing the passkey through the environment, never an argument. On success it prints the `SUITESCRIPT_VERIFY_` names the pipeline must supply as its own secrets, never a value. It writes no credential variable and no license variable; the only file it writes itself is the SDF project's `project.json` (it prints the path), when it reuses an SDF login (below). Accepting Oracle's license in the pipeline is yours.

**Note:** the SDF login is one per machine: every project on the machine registers it under the auth id `suitescript-verify` and deploys with it. Those projects must use the passkey the login was registered with (copy `SUITESCRIPT_VERIFY_PASSKEY` into each `.env.local`): at NetSuite 2026.2 with SuiteCloud CLI 4.1.1, a second project with its own passkey could not decrypt `~/.suitecloud-sdk/credentials_ci.p12`, the file the login is kept in (see [Troubleshooting](#setup-ci-or-deploy-fails-with-the-current-passkey-cannot-decrypt-the-credentials-file)). That logins under other auth ids share that file and passkey is inferred from the CLI's code, and **unverified**. In the same run, `doctor`'s `file:list` and `object:list` rewrote the file every time (same size, new contents) and refused `setup-ci` runs did not, so a check that compares it with a backup takes the backup just before the command it checks. Other commands were not checked, and whether two projects can clash over the file is **unverified**. When another project already registered it for the same account, `setup-ci` reuses it and prints its role. Removing or replacing it changes the login for every project on the machine (see [Troubleshooting](#setup-ci-fails-with-this-authentication-id-is-already-in-use)).

**Note:** never put `SUITECLOUD_CI_PASSKEY` in your user-wide environment. It stops browser login in your other SuiteCloud projects. Keep the passkey in `.env.local`, where the package hands it to the CLI for its own child process only.

Every command that reaches the sandbox refuses an account that is not a sandbox (`digits_SBn`).

### Changing a certificate's role

A machine-to-machine mapping cannot be changed after it is created, only revoked, and a certificate that is active or revoked cannot be used for another entity, role or application. So any role change needs a new key pair and a new mapping: moving the runner to its own role, moving the SDF login to Administrator or a deploy role, or a 1.x project whose two certificates shared one role (both pairs).

1. **Generate the new pairs into a new folder**: `certificate --keys-dir <new folder>` (with `--only runner|sdf` for one). Keep the old keys until their mappings are revoked.
2. **Map each new public certificate** to its role, as in step 5 of [Doing it by hand](#doing-it-by-hand).
3. **Save the new certificate ids**: `env set SUITESCRIPT_VERIFY_CERTIFICATE_ID=<id> --overwrite` (and `SUITESCRIPT_VERIFY_SDF_CERTIFICATE_ID`). `setup` asks for them only when it generated the pair itself.
4. **For a new SDF role, register it again**: remove the old SDF login first (see [Troubleshooting](#setup-ci-fails-with-this-authentication-id-is-already-in-use)), then run `setup-ci`. Without the removal, `setup-ci` reuses the old SDF login and its old role. With it, every project on the machine deploys with the new SDF login and its new role. `doctor` passing does not show which role the stored login has: only the role `setup-ci` prints does.
5. **Revoke the old mappings** once `doctor` passes.

### Keeping the tooling in a subfolder

A project that publishes its own package from the repository root may keep the tooling in a subfolder that is an npm project of its own, with its own `package.json` and `node_modules` holding `suitescript-verify` and `@oracle/suitecloud-cli`. The package treats the folder it runs in as the project, so run it from the subfolder and pass `--dir .`, which makes the subfolder itself the verification folder (its `.env`, `.env.local`, `probes` and `sdf`):

Give it scripts such as `"verify:doctor": "suitescript-verify doctor --dir ."` and `"verify:run": "suitescript-verify run --dir ."`. A script at the repository root then calls one with `npm --prefix <subfolder> run verify:doctor --`. Give `init`, `deploy`, `cleanup` and the other commands the same `--dir .`. The subfolder's `.env.local` is checked against the repository's `.gitignore`. Without `--dir .`, `doctor` reads a nested `verification` folder that does not exist; when the folder already holds a `probes` folder or a `.env` with `SUITESCRIPT_VERIFY_` keys, it reports that alone and says to rerun with `--dir .` instead of running `init`, which would create that nested folder.

## Deploy

```sh
suitescript-verify deploy              # generate, then dry-run
suitescript-verify deploy --approved   # the real deploy: a person at a terminal types the highest level being deployed (VIEW when no probe writes)
suitescript-verify cleanup             # lists what the runner id left in the sandbox, then dry-runs the clean-up
suitescript-verify cleanup --approved  # empties the scratch area, then switches every deployment off and every execution role inactive: the person types CLEANUP
```

`deploy` generates the runner and an SDF project into `verification/sdf` (the generated `src/` there is yours to gitignore) from the RESTlet and Suitelet probes in `verification/probes`, then dry-runs it through your project's SuiteCloud CLI. It also writes the [execution roles and slots](#permissions) Suitelet probes run under. `cleanup` does the same with the deployments switched off and the execution roles inactive (see [Cleanup](#cleanup)), and without `--approved` it is a dry run. Both write the runner's role (see [Setup](#setup)); `cleanup` leaves it unchanged, since switching it off would break its token mapping. Every script is named by its type, with Oracle's suggested abbreviation as the suffix: the runner (a RESTlet) has the script id `customscript_suitescript_verify_rl`, the deployment id `customdeploy_suitescript_verify_rl`, the file `restlet.js` and the name `ssv runner suitescript_verify`, all from the runner id (`SUITESCRIPT_VERIFY_RUNNER_ID`, default `suitescript_verify`). The [Suitelet host](#suitelet-probes) beside it has the script id `customscript_suitescript_verify_sl`, the file `suitelet.js` in the same folder and the name `ssv suitelet suitescript_verify`, and 36 deployments, its slots, `customdeploy_suitescript_verify_s0` to `_sz` (see [Permissions](#permissions)). Every deploy generates the host, even with no Suitelet probes, and `cleanup` switches the runner's deployment and every slot off.

**Approving a deploy with writing probes.** A probe that declares `@writes` or a level above `VIEW` is a writing probe (see [Permissions](#permissions)). Both the dry run and `deploy --approved` print a plain table of them: probe, permission key, level, and flags. It lists every permission each writing probe's execution role holds, the `VIEW` ones too, and a row flagged `scratch area` is added for the [scratch area](#the-scratch-area) (FULL on the scratch record type and on Documents and Files, which covers the whole File Cabinet), so every writing probe's role holds Documents and Files at FULL. A row is flagged `standard-record write` when its permission is above `VIEW` on a key that is not a custom record's or the scratch area's (every key a probe can declare today), and `write with no permission` for a `@writes` probe, whose write no permission shows. The person then types the highest level being deployed, not `DEPLOY`, counted from the levels the probes declare only (the scratch area's FULL never raises it, or `WRITES` could not occur; the table still shows the scratch area's permissions): `FULL` > `EDIT` > `CREATE` > `WRITES` (only `@writes` probes, nothing above `VIEW`) > `VIEW` (no writing probes). Anything else deploys nothing, and `deploy --approved` still needs a terminal. The dry run names the word to type and says whether writing probes are included, so the agent can tell the person. `setup`'s first deploy asks for the same word, and only that word, after printing the table.

- **Projects that share a sandbox need their own runner id.** A deploy replaces the runner's probe list, so two projects with the same runner id overwrite each other: whichever deployed last decides which probes exist, and the other's answer `unknown probe` until it deploys again. Set a different `SUITESCRIPT_VERIFY_RUNNER_ID` in each project's committed `.env` (for example `my_project`). The runner, its deployment, its name and its File Cabinet folder are named from it (`customscript_my_project_rl`, `ssv runner my_project`, `my-project`), and so is the runner's role (`customrole_my_project`), which needs its own token mapping. The id is at most 24 characters because the platform rejects a script or deployment id over 40 characters, prefix included (`The script ID must not exceed 40 characters.`): `customscript_` and `customdeploy_` take 13 and the type or slot suffix (`_rl`, `_sl`, `_s0`) takes 3. The platform also caps a script's name at 40 characters (`The name field contains more than the maximum number (40) of characters allowed.`), and `ssv suitelet ` takes 13, so a 24-character id fits there too. Changing a project's id leaves its old runner deployed in the sandbox, because the SuiteCloud CLI cannot delete a script. The next `deploy` or `cleanup` removes the old runner and its Suitelet host from the generated SDF folder (so it is not deployed again) and warns with the old id; to turn the old runner off, run `cleanup --approved` once with `SUITESCRIPT_VERIFY_RUNNER_ID` set to the old id, then switch back. A runner generated by 1.x (`customscript_<id>_runner`) is removed and warned about the same way, whatever its id, because 2.0 names it differently and cannot turn it off; turn it off with 1.x before upgrading (see [Upgrading from 1.x](#upgrading-from-1x)). The warning only sees runners generated in this folder.
- **Every probe change needs a deploy.** The runner's probe list is generated into its dependency list, so a new, renamed or edited probe only exists in the sandbox after a deploy. Write and review **all** the probes of a batch first, dry-run once, and ask for one deploy. A deploy is the person's, in their own terminal, so a wasted one costs a person's time.
- **After every deploy, run `suitescript-verify doctor`.** Its last step gets a token the way `run` does and sends the runner a reserved self-check request (a `selfCheck` field, never a probe name, so it cannot clash with a probe). The runner answers without running a probe: whether the account is a sandbox, the role it runs as, the level it holds of each permission the deploy wrote to the role (read with `runtime.getCurrentUser().getPermission`), the package version, build fingerprint and probe list baked in at deploy (the fingerprint is a hash of the generated scripts and the probes, so it tells two builds of one version apart), and the Suitelet host's answer to its own self-check through `requestSuitelet` (the RESTlet host has no self-check of its own, since only execution roles may call it, but its script is part of the build fingerprint). `doctor` compares that with the project and passes, or says "Deploy first", "Redeploy" or "Drift" (see [Troubleshooting](#troubleshooting)). It prints no identifier and refuses to print an answer that looks like one. A project no longer needs a probe of its own that only proves the runner loads: if the self-check fails, no probe result means anything.
- **A sandbox refresh clears the token mappings and, presumably, the deployed runner.** After one, redo the role, mapping and deploy steps.

**One deploy is two SDF deploys.** `deploy` (dry run or approved) runs the SuiteCloud CLI's `project:deploy` twice behind one command and one approval. Step 1 writes only the runner's role and the current execution roles, active and without the scratch permission. Step 2 writes the whole project, where the scratch record type names the current writing roles. The scratch permission is a loop (the role names the record type and the record type names the role back), and at 2026.2 NetSuite refuses a record type that names an inactive role at deploy time, after validation passed. After a `cleanup` the execution roles are inactive, so one deploy cannot make a role active and name it on the record type: step 1 makes every role active first, so a deploy after `cleanup` needs no hand step (seen at 2026.2: the two SDF deploys behind one approval left every current role active, and a deploy right after `cleanup` needed no step by hand). The dry run previews both steps. If step 1 fails, step 2 does not run, and the output says which step failed. At 2026.2, an SDF deploy is not atomic, so a failed step leaves part of what it wrote applied: steps before the failing one stay applied. Nothing is meant to be left that a rerun does not put right, so run `deploy --approved` again (after fixing the cause); that it converges is **unverified**: the second sandbox pass had no failing step to rerun. A retired role is left out of step 1 and written inactive in step 2.

### Cleanup

`cleanup` leaves the account visible and tidy. Without `--approved` it only reads and dry-runs; with it, a person types `CLEANUP` at their own terminal, and then:

1. **The scratch area is emptied.** The runner gets a reserved `emptyScratch` request (a body field, never a probe name, like the self-check) and has the Suitelet host's scratch-only slot, the one whose role holds only the scratch permissions, delete every record of the scratch record type and every file and subfolder in the scratch folder, whatever it is named and whatever run made it, except the marker file and the folder itself. If the runner cannot do it (it predates this action, is already off, or reports a failed delete), `cleanup` prints a `WARNING` naming the failure and saying scratch items may remain (the inventory below lists what it can read, and you delete the rest by hand), then carries on with step 2 (on success it prints `Emptied the scratch area: N record(s), N file(s) and N folder(s) deleted`, counting the subfolders it deleted too), so an old or broken runner can still be switched off. At 2026.2 the emptying deleted a hand-made record, an unprefixed file and a file in a hand-made subfolder, and the subfolder too, and kept the marker file (seen in the first sandbox pass). The exit status is step 2's: 0 when the deploy switching everything off succeeds, even after that warning, and non-zero only when that deploy fails.
2. **Everything is deployed switched off.** Every deployment is off, and every execution role is written inactive and without the scratch record type on its own `<permissions>` lines. The project leaves the scratch record type out, points every slot's `runasrole` and the RESTlet host's audience at the runner's role, and so names no execution role: a deployment that names an inactive role fails at deploy time, and a record type that names one fails too. The runner's role is left as it was, since switching it off would break its token mapping. The next `deploy` makes the current roles active again, with the slots, the audience and the record type. At 2026.2 with SuiteCloud CLI 4.1.1, one `cleanup --approved` completed in one run: the runner, the RESTlet host and every slot were off and the execution roles inactive. Leaving the record type out does not take it off the scratch-only role, though: that role was inactive but still held the record type at `FULL` until a deploy rewrote the record type's list. The role is inactive, so nothing can use the grant (see [`cleanup` failed halfway](#cleanup-failed-halfway) if a run fails).

`cleanup`, dry run or approved, also lists this runner id's footprint, read with the SuiteCloud CLI's read-only `object:list` and `file:list` through the SDF login (nothing is changed or deleted):

- **Safe to delete; the next deploy recreates it**, in deletion order: the deployments, the scripts (a 1.x runner left under the same id, `customscript_<id>_runner`, is listed with them), the files (the runner's folder is listed once, recursively, so each probe file appears once; a probe file no probe in the project has now, and an old `runner.js` in the folder's root, are marked stale), the scratch record type and folder, and the execution roles. A deleted script or role id could be used again in a sandbox check, so none of these needs an exception.
- **Deleting these means setting up again**, each with its cost: the runner's role (a new role created by hand, a new key pair and a new certificate mapping), the certificate mappings, the integration record and Oracle's SuiteCloud Development Integration. Revoking the certificate mapping (Setup > Integration > Manage Authentication > OAuth 2.0 Client Credentials (M2M) Setup) is how to remove access entirely.

The deployments `cleanup` switches off only show in the account's Script Deployments list with **Show Inactives** checked (Customization > Scripting > Script Deployments).

**The SuiteCloud CLI's account identifiers are removed.** `deploy` and `cleanup`, dry run or approved, print the CLI's `DEPLOY SUMMARY` and `PREVIEW SUMMARY` with the company name and account ID values replaced by `(hidden)`, so an agent's transcript holds neither. SuiteCloud CLI 4.1.1 prints the company on `Account: <company name>` and then `Account ID: <account id>`, with no `Company Name` line (seen in the second sandbox pass). The scrub matches a line that starts with `Account ID`, `Company Name` or `Account` followed by a `:`, `=` or `|` separator (any case, with an optional bullet); a line where `Account` only starts other text, such as `Account center` or `Accounting`, is left alone. At 2026.2 with CLI 4.1.1, a sandbox check of `deploy` (dry run and approved) and `cleanup` (dry run) showed every summary's `Account:` and `Account ID:` lines as `(hidden)`, and neither value anywhere else in the output. The real CLI printed no other line starting with `Account`, so leaving such a line alone is shown only by the tests.

**Note:** at 2026.2 with CLI 4.1.1 the inventory listed each probe file once, marked the root `runner.js` stale and listed a 1.x `customscript_<runner id>_runner` under the scripts. That the deployments belong to the scripts listed is **unverified**; the inventory takes every id and `/SuiteScripts/` path it finds in the output, and lists the deployments from the scripts' own names.

## Probes

A probe is a version-controlled module that exercises one platform behavior and returns the result as data. It must declare `@scriptType Restlet` or `@scriptType Suitelet`, and may declare `@writes` (see [Tags](#tags)). A probe that does not write may import only allowed modules (see [Modules](#modules)). Any other script type is refused by `run` and left out of `deploy`.

```js
/**
 * @scriptType Restlet
 * @param recordType ^[a-z_]+$
 */
define(["N/record"], (record) => ({
  run: ({ recordType }) => /* ... */,
}));
```

### Modules

A probe that does not write (no `@writes`, and no `@permission` above `VIEW`) may import only allowed modules. The package ships a classification of every known `N/` module as allowed (it only reads, or every write it makes needs a permission the role lacks) or writing. A module not on the list counts as writing.

- The check covers the `define` dependencies and every `require` call. A module name in either must be a string literal, so `require(name)` and `require("N/" + x)` are refused.
- A writing module, such as `N/email`, `N/https`, `N/file` or `N/task`, is refused by `run` and `deploy`. The message names the probe and the module, and says to add `@writes` or a permission level above `VIEW`, or to drop the import.
- An unknown module is refused with a pre-filled GitHub new-issue link for this repository. It carries the module name and the package version only. The package never posts it and makes no network call: ask the person to open it so the module can be classified.
- A probe with `@writes` or a level above `VIEW` is a writing probe and is not subject to the allowlist.
- The guardrails stop mistakes, not a probe written to get around them. At NetSuite 2026.2 a sandbox run showed `search.save()` working under `VIEW`, so `N/search` is allowed anyway and saving a search is a write the guardrails do not stop. In the same run `email.send` worked with no permission, so `N/email` is writing.
- A role made in the UI or by a deploy also holds Other Addresses (Full), so a probe that does not write can still do what that permission allows.

### What the guardrails do not stop

The guardrails stop mistakes, not a probe written to get around them. A person reads a probe and approves a deploy with writing probes: that approval, not the package, is what stands between a probe and the sandbox. What they do not stop:

- **A probe that calls a host directly**, or reaches the sandbox some other way than through its declared permissions, is outside what the allowlist and the execution role check.
- **Saving a search.** `N/search` is allowed by decision, though a sandbox run at 2026.2 showed `search.save()` working under `VIEW`.
- **Other Addresses.** Every role a deploy writes holds _Other Addresses_ (Full), which a probe cannot lower.
- **The whole File Cabinet.** Every writing probe's role holds Documents and Files (`LIST_FILECABINET`) at `FULL`, because no per-folder permission key is known (**unverified**: no sandbox run has looked for one). That covers the whole File Cabinet, not only the scratch folder: the scratch area is where a probe should write, not the only place it can.

**What stays until a sandbox refresh.** Cleanup deletes what a probe created in the scratch area and what the host's cleanup finds, but it cannot undo these side effects of a write:

- system notes and the audit trail of the records a probe touched;
- Message records and mail a probe sent;
- the log of deleted records.

A refresh of the sandbox is the only thing that clears them.

### Running one

```sh
suitescript-verify run <probe> [--param name=value ...] [--draft]
```

- The name must be one of the probes in the folder: the runner only runs the fixed list generated into it and never code from a request.
- Output is scrubbed of the account, client and certificate ids, and refused if it still looks like an identifier.
- A probe with an `<probe>.expect.json` is compared with it, and a difference exits 2 as drift, naming the keys that differ (such as `response.headers.x-sv-multi` or `result`). The expectation is the `result` object (or, for a Suitelet probe that writes its own response, the `response` object), not the whole output. No command writes it: copy it from a real run's output, which `run` prints with keys sorted and indented, never a guess, so a new probe has none until it has run once. Capture the output with `npx suitescript-verify run …` or `npm run --silent …`, or npm's own warnings land before the JSON. A probe whose output changes on every run (a row count, a timestamp) cannot have one: it would report drift every time, so say on the results page why there is none. After upgrading suitescript-verify, rewrite each own probe's expectation from a fresh `run`: what `run` reports can change between versions with no platform change.
- `run` stops waiting for a probe at its limit, because a probe cannot time itself out: its `@timeout` (see [Tags](#tags)), else 60 seconds for a RESTlet probe and 45 for a Suitelet probe or a RESTlet probe that declares a permission or `@writes`. A timeout exits 1 (drift keeps exit 2), prints no result and writes no `--draft` page. At the most its script type allows (300 for a RESTlet probe with no permission, Oracle's documented RESTlet limit, which is **unverified**; 45 for a Suitelet probe or a RESTlet probe that declares a permission or `@writes`) the CLI waits 15 seconds longer, so a Suitelet probe's `requestSuitelet` failure is reported as the runner's error, not a CLI timeout; a RESTlet probe got no answer within it. In a sandbox at 2026.2: `requestSuitelet` gave up on a Suitelet probe at about 45 seconds with `SSS_REQUEST_TIME_EXCEEDED`; `requestRestlet` from the runner gave up after about 46 seconds with `SSS_REQUEST_TIME_EXCEEDED`, so the 45-second `@timeout` maximum of a RESTlet probe that declares a permission or `@writes` stays just under it; a RESTlet probe spinning in a loop threw `Script Execution Statement Count Exceeded.` (reported as `THROWS`) after about 90 seconds; a RESTlet probe waiting on `N/https` calls got no answer by 315 seconds in two runs, and in one of them was still running at 331 seconds, at least 16 seconds after the CLI gave up; and `setTimeout`, `setInterval`, `setImmediate`, `clearTimeout` and `queueMicrotask` were `undefined` in a RESTlet and in a Suitelet. **Note:** whether NetSuite stops a RESTlet at some limit, and with what answer, is **unverified**.
- The output says which script type ran the probe: `"scriptType": "RESTlet"` or `"scriptType": "Suitelet"`.
- `--draft` writes `<probe>.md` into your results folder, never over an existing page. A draft goes stale: after a probe changes, refresh the page's Test and Results sections from the probe and its expected output.

### Parameters

Declare each parameter in the probe's leading JSDoc block, one tag per parameter: `@param <name> <pattern>`.

- The name is lowercase-initial letters and digits (`recordType`).
- The pattern is a JavaScript regular expression (Unicode mode) that the whole value must match, so `[a-z_]+` cannot match `a;b`.
- Pass each value with `run <probe> --param name=value`. Every declared parameter is required and its value is always a string.
- The runner validates the parameters against the declarations before any request, rejecting an invalid, undeclared, missing or repeated one. A probe that declares none takes none.
- The generated runner checks them again (and the Suitelet host a third time, for a Suitelet probe) and hands the probe only declared strings in `run(params)` (`run(params, context)` for a Suitelet probe). A value goes in the JSON request body and is never evaluated or turned into code.
- A bad `@param` tag (no pattern, an invalid pattern, a duplicate name) stops `run` and `deploy`.

### Permissions

A probe declares the record permissions it needs in its leading JSDoc block, one tag per permission: `@permission <permkey> VIEW`.

```js
/**
 * @scriptType Suitelet
 * @permission LIST_CUSTJOB VIEW
 */
```

- The key is an SDF permission key (`permkey`), such as `LIST_CUSTJOB` (Customers) or `TRAN_SALESORD` (Sales Order), exactly as Oracle's list of permission names and IDs gives it. The package keeps that list and refuses a key not on it, including a custom record's script id.
- The level is `VIEW`, `CREATE`, `EDIT` or `FULL`, and is written into the probe's execution role as declared. A level above `VIEW` makes the probe a **writing probe**, as does `@writes`; a writing probe needs the stronger approval at deploy (see [Deploy](#deploy)) and always runs through its slot, never directly in the runner.
- At 2026.2 a sandbox run (the execution-role check) showed `record.create` needing `CREATE` even with nothing saved: under `VIEW` it threw `INSUFFICIENT_PERMISSION`. `email.send` worked under a role with no permission beyond Other Addresses, at a cost of 20 governance units, so a probe that sends mail declares `@writes`.
- A malformed tag, an unknown key or level or a key declared twice in one probe stops `run` and `deploy`, naming the probe and the tag.

**Execution roles.** A Suitelet probe runs under a role that holds exactly the permissions it declares, not the runner's role. Each distinct set of `@permission` entries gets an **execution role**, which every deploy writes as an active SDF role, so probes with the same set share one and a probe with no permission runs under the role of the empty set. The runner's role holds only the token-login and REST web services permissions, so no probe gets a permission from it.

- **Names.** A role's id is `customrole_` and the first 20 characters of the runner id, `_` and 8 hex digits of a hash of the runner id and the set, so a changed set is a new role and the id stays within 40 characters. Its name is `ssv exec <hash> <runner id>`, also within 40.
- **Slots.** The Suitelet host has 36 deployments, `_s0` to `_s9` then `_sa` to `_sz`, and each deploy gives every set its own slot, in the order of the sets' text with the empty set first (`_s0`). A slot's `runasrole` is its set's role, its audience is the runner's role only, and none is available without login. The runner sends each Suitelet probe to its set's slot, and the host refuses a probe whose set is not the slot's, so a probe never runs under another probe's permissions. The set of only the scratch permissions always has a slot too (cleanup empties the scratch area through it), so a deploy refuses more than 35 different sets besides it. A slot no set uses is switched off and runs as the empty set's role, and `cleanup` switches every slot off and runs it as the runner's role.
- **Retired roles.** SDF can neither delete a role nor take permissions off one through the role's own `<permissions>` lines. A set that no probe declares any more gets no slot, and its role is written inactive by the next deploy, with nothing referring to it: the person can delete it by hand. The scratch-only set (the one every `@writes`-only probe shares) always keeps its slot, so its role is never retired; a set's role retires only when no probe declares that set any more, so adding a permission to a probe gives it a new role and retires nothing while another probe still declares the old set. The scratch record type is the exception to "nothing can be taken off": it carries its own list of roles, and at 2026.2 a deploy whose record type no longer named a retired role removed that role's grant of it (seen for a retired role in the second sandbox pass). The deploy finds them in the generated `Objects` folder, so deploy from the same checkout: a fresh one knows no earlier role, and one it left active stays active until the person deactivates it by hand. A set that returns is written active again.
- **Levels in the output.** Every Suitelet probe's output has a `permissions` object with the level the execution role holds of each key the probe declares (`NONE`, `VIEW`, and so on), read in the host with `runtime.getCurrentUser().getPermission`. It sits beside `result` and `usage`, and is never part of an expectation. It lists only the keys the probe declares: a writing probe's scratch keys are checked but not listed in a result. A refusal lists every key of the set the host checked, the scratch keys too, and `run` prints it beside the error as `Permissions read`. A host knows its slot from `runtime.getCurrentScript().deploymentId`, never from `getCurrentUser().roleId`: inside a slot that runs as another role, `roleId` named the runner's role at 2026.2, while `getPermission` gave the execution role's levels.
- **Scratch permissions.** A writing probe's set also holds `FULL` on the scratch record type and on `LIST_FILECABINET` (Documents and Files), whatever it declares, so it gets its own role and slot (a probe that declares a lower level of `LIST_FILECABINET` is raised to `FULL`). A probe that does not write never gets them. See [The scratch area](#the-scratch-area).
- **Other Addresses.** Every role a deploy writes also held _Other Addresses_ (Full) at 2026.2, which nothing declares, as a role made in the UI does. So a probe that declares nothing can write nothing that needs a permission, beyond what Other Addresses allows.
- **A RESTlet probe with a permission runs in the RESTlet host.** It cannot run in the runner, whose role holds none of it. The runner sends it to its set's Suitelet slot like a Suitelet probe, and the slot forwards it with `N/https.requestRestlet` to the **RESTlet host**, a RESTlet (`_rh` ids, `ssv restlet <runner id>`) that every deploy writes and `cleanup` switches off. A RESTlet deployment cannot name a role to run as (`runasrole` and `allroles` are not accepted for one), so the RESTlet host runs as its caller, the slot's execution role: at 2026.2 a RESTlet reached from a slot reported the execution role. Its audience is therefore the execution roles of the sets its probes declare, never the runner's role, and the deployment is off when no RESTlet probe declares a permission. The RESTlet host refuses a probe whose set is not the slot's that forwarded it, proves the role with `getPermission` for each key the probe declares (never `roleId`), and the answer carries those levels through the chain. A RESTlet probe that neither declares a permission nor writes still runs in the runner, with up to 300 seconds. A RESTlet probe that declares `@writes` goes through its slot to the RESTlet host too, even with no permission of its own, since every writing probe holds the scratch area's permissions. The slot's own units and the RESTlet host's are reported in `usage` (see [Governance usage](#governance-usage)).
- A permission takes effect only after a deploy, so a new declaration needs one before `run` can use it.

**Note:** at 2026.2 the RESTlet host's multi-role audience (the references joined with `|`) deployed, and a probe ran through the whole chain (runner, slot, RESTlet host) there.

**Negative-permission probes.** Because a role holds only what its probe declares, a probe can show what the platform does without a permission: leave it out, run the call, and report the error. The output's `permissions` object proves the role really lacked it (`"LIST_CUSTJOB": "NONE"`). For example, a Suitelet probe that declares only `LIST_EMPLOYEE VIEW` and returns `THROWS: INSUFFICIENT_PERMISSION` from loading a customer shows the platform's refusal, with `LIST_CUSTJOB` reported as `NONE`.

### The scratch area

A writing probe gets a place of its own to write: a **scratch area** for each runner id, which every deploy writes. It is a custom record type, `customrecord_<runner id>_sc`, and a File Cabinet folder, `SuiteScripts/<runner folder>/scratch`. The record type's access is a permission list, so only a role that holds its permission can use it, and only the execution roles of writing probes hold it. SDF takes the permission only as a pair of references: each writing role names the record type, `<permkey>[customrecord_<runner id>_sc]</permkey>`, and the record type names every current writing role back at `FULL` (`<permittedrole>[customrole_...]</permittedrole>`); either side alone fails validation, and at 2026.2 with CLI 4.1.1 validation passes with the two-way reference (no circular-dependency warning appeared in 4 dry runs and 5 deploys). An execution role no probe uses any more is written inactive without the scratch record type on its own lines, and the record type does not name it, since a deploy that names an inactive role fails; the deploy that rewrites the record type's list also removes that role's grant of it. The folder is created through a small marker file in it, which the host leaves alone.

A writing probe's `run(params, context)` gets `context.scratch`, in a Suitelet probe and in a RESTlet probe alike:

```js
context.scratch; // { recordType: "customrecord_<runner id>_sc", folderId: 1234, prefix: "ssv-<run id>-" }
```

- Name everything you create in the scratch area with the prefix (`${context.scratch.prefix}invoice`): the record's name, or the file's name in the folder `folderId`. The run id is unique to each run, and carries the run's start time.
- **The host cleans up.** When the probe returns, throws or rejects, the host deletes every scratch record and file whose name starts with the run's prefix, before it answers, and puts what it deleted (and any delete that failed, as `error`) in the answer's `scratch.cleanup`. Cleanup never replaces the probe's own result. When the cleanup or the sweep failed or left items behind, `run` prints a `WARNING` beside the output (never inside it) with how many items may remain and why; the next write run's sweep removes anything old enough, and `cleanup` removes the rest. A cleanup that went fine prints nothing. At 2026.2, in both sandbox passes, nothing was left in the scratch record type or folder (beyond the marker file) after a probe that saved a record and a file and a probe that threw after writing, and `run` printed no warning.
- **The host sweeps.** At the start of each write run, the host deletes scratch items older than 360 seconds: the longest `@timeout` a probe may declare (300) plus a minute. The age comes from the run start in the item's name; an item whose name does not follow the run's pattern is judged by its created date instead (a day of slack is added, because the account's date format and time zone are unknown to the script, so such an item is swept up to a day later than one named like a run; it is rare, since you name everything with the prefix. A date the account formats in a way the host cannot read leaves the item alone, which is **unverified** in a sandbox). A run NetSuite killed never reaches its cleanup, so the next write run clears what it left (`scratch.sweep`). The sweep never deletes the marker file. At 2026.2 the next write run deleted a hand-made record named with the prefix and a run start an hour old, and left an unprefixed record and an unprefixed file alone, with no warning (seen in the first sandbox pass).
- Only a writing probe gets the scratch area: a probe that does not write has no `context.scratch`, and its run never sweeps or cleans.

**Standard records.** Prove a behavior on the scratch record type first, and write to a standard record only when the claim is about that record. When a probe does, it is the probe's job to clean up:

1. Put the run's prefix in a name, memo or external id field of what you create, so a leftover is found by searching for `ssv-`.
2. Delete what you created in the probe's own `try/finally`, since the host's cleanup covers only the scratch area.

**The level check.** Before a writing probe runs, the host reads the level its role holds of every key of the probe's set and refuses unless each is at the declared level; the refusal names the key, the level it read and the level expected. At 2026.2, `getPermission` knew the scratch record type only as `LIST_CUSTRECORDENTRY<internal id>` (the record type's internal id, not its script id): the script id gave `NONE` without throwing, even for a role that held the permission at `FULL`. So the host finds the internal id at run time from the record URL `N/url` resolves for the script id, and reads that name; results report the level under the script id. If the lookup fails, the host leaves the scratch record type out of the check and reports it as `NOT CHECKED: ...`; `LIST_FILECABINET` at `FULL` still gates the run (that fallback is **unverified**: the lookup never failed in a sandbox run). **Note:** at 2026.2 `url.resolveRecord({ recordType: '<script id>' })` worked under an execution role, in a slot and in the RESTlet host, and returned `/app/common/custom/custrecordentry.nl?rectype=<internal id>&compid=<account>`. A record URL holds the account ID in `compid`, so a probe that returns one gets the ID replaced by `<ACCOUNT>` in the runner's scrubbed output. The lookup and the sweep cost 40 governance units before the probe runs: a write run started with 960 of 1,000 units in a slot and 4,960 of 5,000 in the RESTlet host.

**Note:** at NetSuite 2026.2 a sandbox check showed that `LIST_FILECABINET` at `FULL` lets an execution role write and delete in the scratch folder, and that the host's search and delete calls work under the scratch-only role. At 2026.2 the permission list let a role with the record's permission use the record type: probes writing records and files under it ran.

### Probes that return a Promise

A probe whose `run()` returns a Promise (any value with a `then` method) is awaited, for a RESTlet or a Suitelet probe, and reports what it settles to. A synchronous probe and the self-check are unchanged.

```js
define(["N/search"], (search) => ({
    run: () =>
        search.lookupFields.promise({
            type: "customer",
            id: "1",
            columns: ["entityid"],
        }),
}));
```

- **A resolved value** is the `result`.
- **A rejection** is reported as `REJECTS: <name>: <message>` (or `REJECTS: <value>` when the rejection is not an error). A synchronous throw, including one before the Promise is returned, is still `THROWS: <name>: <message>`. Which errors surface synchronously and which as rejections is itself something a probe can verify.
- **A lost await is an error.** A result holding a nested Promise (checked for every result, synchronous or awaited) makes `run` fail with `the result holds a Promise that was not awaited at <path>`, because a nested Promise always serializes as `{}`. Await it, or return `typeof value?.then === "function"` to show that a value is a Promise. A fire-and-forget call (`search.lookupFields.promise(...); return "done"`) cannot be detected, so do not write one.
- Handle rejections you expect, and avoid `return await` (return the Promise itself): this is Oracle's advice.
- **What NetSuite did.** In a sandbox at 2026.2, NetSuite awaited a RESTlet `post` and a Suitelet `onRequest` that returned a Promise: resolved values, rejections and a response written after an `await` all arrived. An uncaught rejection from a Suitelet's own `onRequest` gave HTTP 500 and only `UNEXPECTED_ERROR` in the execution log, without the error's name, which is why the Suitelet host catches rejections itself. A Promise that never settles is not held until a time limit: see [Troubleshooting](#a-probe-that-returns-a-promise-fails-with-http-400-unexpected_error).

### Suitelet probes

A probe that declares `@scriptType Suitelet` runs in the **Suitelet host**, a Suitelet deployed beside the runner. It exports `run(params, context)`, with the same declared parameters as a RESTlet probe:

- `context.request` holds only `method` and `parameters` (the declared parameters). The request's headers, cookies and body are never shown, so a probe cannot return them.
- `context.response` records every write, page, file and header call (`write`, `writeLine`, `writePage`, `writeFile`, `renderPdf`, `setCdnCacheable`, `setHeader`, `addHeader`). Nothing reaches the real response until the probe returns. `getHeader` and `headers` answer from what it recorded. A header set after a write still arrives.
- `sendRedirect` is refused: `requestSuitelet` follows a redirect, so the runner would see the page it leads to (often the login page), never the redirect. A redirect cannot be probed this way.
- The host runs in the `SUITELET` execution context under the execution role of its slot: exactly the permissions the probe declares with `@permission` (see [Permissions](#permissions)), and the runner's role never.

When the probe returns, the host answers in one of two modes. `run` does not print the mode: a `result` means `wrapped`, a `response` means `own`.

| The probe                                   | Mode      | What `run` reports                                                                                            |
| ------------------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------- |
| Returns a value and makes no response calls | `wrapped` | `result`, like a RESTlet probe, compared with its expected output the same way                                |
| Makes response calls and returns nothing    | `own`     | `response`: `{ status, headers, body }` of the HTTP response the runner saw, with the calls replayed in order |
| Does both                                   | error     | `the probe both wrote a response and returned a value`                                                        |
| Throws, before or after writing             | `wrapped` | `result` is `THROWS: <name>: <message>`; nothing it wrote is replayed                                         |
| Makes a call the real response refuses      | `wrapped` | `THROWS: <name>: <message>` for the refused call, or an error when replayed output came first (see below)     |

```js
/**
 * @scriptType Suitelet
 */
define([], () => ({
    run: (params, { response }) => {
        response.addHeader({
            name: "Set-Cookie",
            value: "sv_flavor=sweet; Path=/",
        });
        response.write({ output: "<p>hello</p>" });
    },
}));
```

A Suitelet probe that returns a Promise (see [Probes that return a Promise](#probes-that-return-a-promise)) is judged by the table once it settles: a resolved value is `wrapped`, response calls with `undefined` are `own`, and both is refused. A rejection is `wrapped` and the calls recorded before it are discarded, like a `THROWS`. The recorder is sealed when the Promise settles, so a response call a stray continuation makes later is ignored.

The host names the mode in an `X-SSV-Mode` header, and the runner reads the body as JSON only when it says `wrapped`. An answer without it is reported as an error, never read. The errors particular to Suitelet probes:

| Error                                                  | Raised by                            | Cause and fix                                                                                                                                                                              |
| ------------------------------------------------------ | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `SSV_RESERVED_HEADER`                                  | The probe's `setHeader`, `addHeader` | The probe set an `X-SSV-` header, such as `X-SSV-Mode` or `X-SSV-Headers` (in any case). Only the host sets them; reported as `THROWS`.                                                    |
| `SSV_REDIRECT_REFUSED`                                 | The probe's `sendRedirect`           | `requestSuitelet` follows redirects, so a redirect cannot be probed; reported as `THROWS`.                                                                                                 |
| `the probe both wrote a response and returned a value` | The host                             | A Suitelet probe writes its own response or returns a value, never both. Drop the return value or the response calls.                                                                      |
| `THROWS` from a replayed call                          | The real response, during replay     | A recorded call the real response refused. Replayed output cannot be taken back, so when some came first, `run` reports a `wrapped` body that is not JSON instead: an error, not a result. |
| `UNKNOWN_PARAM`                                        | `requestSuitelet`                    | Its answer to a `params` option. The runner never passes one: it sends the parameters in `urlParams`.                                                                                      |
| `UNEXPECTED_ERROR`                                     | `requestSuitelet`                    | The generic error it gives for a script that does not exist. See [Troubleshooting](#a-suitelet-probe-reports-that-the-suitelet-host-call-failed).                                          |

For an `own` response, the runner reports only headers that are safe to commit, since `run` output and expected outputs may be committed (the CLI applies the same value rules again):

- **Platform headers: only the content ones.** Of the headers NetSuite adds, only `Content-Type`, `Content-Disposition`, `Content-Language`, `Content-Encoding` and `Cache-Control` are kept. Every other one is dropped and never reported: per-call ids and routing (`Date`, `Akamai-GRN`, `X-N-OperationId`, `X-Cache`, `Via`, any other `X-NS…` header), the platform's `Set-Cookie` and its security headers (`X-Content-Type-Options`, `Strict-Transport-Security`, `Vary`, `Expires`). They are dropped on purpose, so their absence in the output says nothing about what NetSuite sends.
- **The probe's own headers: every one it set.** Through `requestSuitelet` the runner sees only the first value of each header name: in a sandbox run at NetSuite 2026.2, a second `addHeader` value and a probe's `Set-Cookie` never arrived, and only the platform's session cookie did. Whether NetSuite sends the later values to a browser is unverified. The host now also lists the probe's header calls in an `X-SSV-Headers` header (`setHeader` replacing a name's values, `addHeader` appending), and the runner reports each name from that list, replacing the platform's value (confirmed in a sandbox at NetSuite 2026.2). So a probe that needs to see the platform's value of a header must not set that header: a probe that sets `Content-Type: text/html` is reported with `text/html`, though NetSuite sent `text/html;charset=utf-8` at 2026.2. A missing or malformed list leaves only the platform's content headers. The host's `X-SSV-` headers are never reported.
- **Credential-like values are redacted.** A probe header named `Authorization`, `Proxy-Authorization` or `Cookie`, or whose name contains `token`, `secret`, `session`, `password`, `auth`, `key`, `csrf`, `sign`, `hmac`, `credential`, `nonce` or `jwt` (in any case), is reported as `<redacted>`, and so is the file name in a `Content-Disposition` (`filename=<redacted>`, `filename*=<redacted>`). The name pattern is a backstop, not a guarantee: a probe never sets a header holding a real credential or customer value.
- **Cookies are redacted.** Each `Set-Cookie` cookie the probe set becomes `<name>=<redacted>`, unless its name starts with `sv_`, which is reported whole: an `sv_` cookie never holds a real credential or customer value. A probe that needs to show a value writes it into the body or an `sv_` cookie.
- **One lower-cased key per header.** The runner saw two or three casings of each name from `requestSuitelet` at NetSuite 2026.2; values that differ are kept as a list.
- **NetSuite's HTML trailer is dropped.** The trailing `<!-- … -->` comments of a `text/html` body, which name the host, the account and the user's email, are removed before the body is cut at 64 KB (65,536 characters), when the response carries `"truncated": true`.
- **The scrubber still applies**, as for any probe: a header, an `sv_` cookie or a body that names the account is refused, not printed.

The runner stays the only entry point, because the machine-to-machine token reaches RESTlets and no Oracle page says it reaches Suitelets. For a Suitelet probe it checks the parameters, then calls the host from inside the account with `N/https.requestSuitelet` (10 governance units), passing `scriptId` (the host's `_sl` id), `deploymentId` (the probe's slot, `_s0` to `_sz`) and `urlParams` holding the probe name (`probe`) and the parameters as one JSON string (`params`); it rejects a `params` option and `external: true`.

- Each of the host's deployments is never available without login (`isonline` F), its audience is only the runner's role (`allroles` F), and its status is released. Oracle says `requestSuitelet` works only for authenticated users in trusted contexts, so no anonymous URL is needed.
- Like the runner, the host refuses outside a sandbox, runs only the Suitelet probes generated into its own fixed list, checks the parameters again, and reports a throw as `THROWS: <name>: <message>`. It also refuses a probe reached through a slot whose permission set is not the probe's.
- A failed or unexpected answer from the host is reported, never thrown: `run` stops with `The runner reported an error:` and what the runner saw. See [Troubleshooting](#a-suitelet-probe-reports-that-the-suitelet-host-call-failed).

### Tags

The package validates the tags in a probe's leading JSDoc block: `@scriptType`, `@writes`, `@param`, `@permission`, `@timeout`, the NetSuite `@NApiVersion`, `@NScriptType` and `@NModuleScope`, and the ordinary `@see`, `@link`, `@example`, `@returns`, `@since` and `@deprecated`. Any other tag is reported and stops `run` and `deploy`, so a typo cannot pass silently. `@writes` (for a write no permission shows, such as `email.send`) and a permission level above `VIEW` each make the probe a writing probe: they lift the module allowlist for it (see [Modules](#modules)) and need the deploy approval described in [Deploy](#deploy). A project that keeps its own tags registers them with `SUITESCRIPT_VERIFY_EXTRA_TAGS`, a comma-separated list of tag names without the `@` (for example `flavor,other`). The package checks only that a registered tag is known; what a tag means is up to the project.

`@timeout <seconds>` sets how long `run` waits for the probe: a whole number from 1 to 300 for a RESTlet probe, and from 1 to 45 for a Suitelet probe or a RESTlet probe that declares a permission or `@writes`, since `requestSuitelet` gave up at about 45 seconds and `requestRestlet` at about 46 in a sandbox at 2026.2 (see [Running one](#running-one)). Without it the limit is 60 seconds for a RESTlet probe and 45 for the others. A malformed or out-of-range value, or a repeated tag, stops `run` and `deploy`, naming the probe and the tag. See [Running one](#running-one) for what happens when the limit passes.

### Governance usage

`run` prints `usage` beside `result` (or `response`): for each script that ran the probe, `{ "before": n, "after": n }`, its remaining governance units just before `run()` and just after it (after a returned Promise settles), plus `"exceeded": true` when it ran out. A RESTlet probe with no permission has a `RESTlet` entry. A RESTlet probe that declares a permission has three: `RESTlet` (the runner), `Suitelet` (the slot, which forwards it) and `RESTlet host`. A Suitelet probe has a `Suitelet` entry (the host, which sends it in the wrapped answer or, for an `own` response, in the reserved `X-SSV-Usage` header) and a `RESTlet` entry (the runner), which includes what `requestSuitelet` spends (10 units in a sandbox at 2026.2, also when the call failed). A request refused before the probe ran carries none. A draft page shows it in a separate Usage block.

- **Never compared.** Usage is not part of the expected output: copy an expectation from `result` or `response`, never from the whole printed output. A script is flagged `exceeded` when it caught an error named `SSS_USAGE_LIMIT_EXCEEDED` or its `after` is 0, even if the probe caught the error and returned normally, and `run` then prints a warning line.
- **What was measured** (sandbox, 2026.2, one run each, two checks for running out). A RESTlet started with 5,000 units and the Suitelet host with 1,000, so `before` shows a script's limit; the host's units are independent of the runner's. `SELECT 1 FROM DUAL` through `N/query.runSuiteQL` cost 10 units. Running out was exact (500 such calls used 5,000, 100 used 1,000), the probe, the runner and the host could each catch the error, and the remaining units read 0 afterwards. `search.lookupFields.promise` was charged when called, not when it settled; no other async call was measured. A write run's own setup is charged before `run()`: the record-type lookup and the sweep cost 40 units (960 of 1,000 in a slot, 4,960 of 5,000 in the RESTlet host).
- **Look-alike.** A slow RESTlet probe can end in a CLI timeout with no answer (see [Running one](#running-one)) or in a usage-limit error; read which one `run` printed before concluding. Do not estimate a call's duration from a few calls.

To check a governance claim in documentation, measure one call (`@scriptType Restlet`, no other tag needed):

```js
/**
 * @scriptType Restlet
 */
define(["N/runtime", "N/query"], (runtime, query) => ({
    run: () => {
        const script = runtime.getCurrentScript();
        const before = script.getRemainingUsage();
        query.runSuiteQL({ query: "SELECT 1 FROM DUAL" });
        return { spent: before - script.getRemainingUsage() };
    },
}));
```

### Probes that do not cost a deploy

- **Keep module-scope code rare and tiny.** The runner loads every probe as a dependency of its own `define()`. A probe whose top-level code fails in a way its own `try/catch` cannot capture takes the whole runner down. If you need one, make it one governed call, run it last and one per deploy, so a failure points at one call. Do not keep a probe that is expected to take the runner down; its results page carries the code.
- **The role is minimal.** An execution role (a Suitelet probe's, or a RESTlet probe's that declares a permission or `@writes`) holds only what the probe declares (and _Other Addresses_, which NetSuite adds), and a RESTlet probe with no permission runs in the runner, whose role holds only the token-login and REST web services permissions (plus anything added by hand, which no deploy removes). A probe that searches or loads a record without the record's permission gets `INSUFFICIENT_PERMISSION`. That error comes after type validation, which is often still evidence. A probe that needs a record permission declares it with `@permission <permkey> VIEW` (see [Permissions](#permissions)); never add it to the role by hand. A transaction search also needs Find Transaction (`@permission TRAN_FIND VIEW`). Prefer objects that need no permission (`runtime`, `search.createColumn`).
- **Check how an API is chained before relying on it.** `crypto.createHash(...).update(...)` returns nothing, so chaining `.digest()` threw `Cannot read property 'digest' of undefined` and cost a deploy. Read the method page for the return type.
- **Outbound calls rate-limit.** A public echo service answered four requests in a row and failed the fifth with a body that had no `headers`. Keep a probe to four requests or fewer and put the status code in the failure, not just a `TypeError`.
- **Read the execution log with SuiteQL.** A probe can read `scriptnote`, the script execution log, with `query.runSuiteQL` (columns `date`, `type`, `title`, `detail`, `scripttype`; `type` is the log level, such as `ERROR`). `search.create({ type: "scriptnote" })` throws `INVALID_RCRD_TYPE`, and Oracle documents no such table. Return counts and levels rather than a log's title or detail: log text can carry identifiers, which makes `run` refuse the output. Under the runner's minimal role the query can fail with `Record 'scriptnote' was not found.`: a missing permission worded as a missing table (which permission is not yet identified).
- **`N/cache` cannot watch a running probe.** In a sandbox at 2026.2, a probe that `put` its progress in a `Scope.PRIVATE` cache after each call, read by a second probe while it ran, showed only its first `put` for minutes or for good, even with a new key per call; in one run all its writes appeared 7 to 9 minutes later. That cost a deploy; no channel is known yet for a probe that outlives the CLI.
- **Write probes with your editor or file tools, not a shell heredoc.** Backticks, `${}` and quotes in a probe broke a shell heredoc on Windows.
- **An agent's tool can refuse the deploy command.** An auto-mode classifier blocked a deploy dry run chained in one shell line with other commands. Run the dry run alone and say so if it is still refused; the real deploy is the person's anyway.

## Settings

Every setting is a `SUITESCRIPT_VERIFY_` key. They layer from the committed `verification/.env`, the gitignored `verification/.env.local` and the process environment, in that order. The committed file may hold only the keys marked "committed", and its values must not look like a secret. A bad value stops every command that reaches the sandbox, and the error names the key, never the value.

| Key                                       | Where     | What it is                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ----------------------------------------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SUITESCRIPT_VERIFY_PROBES_DIR`           | committed | Folder of probes (a path in the project)                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `SUITESCRIPT_VERIFY_RESULTS_DIR`          | committed | Folder of results pages (a path in the project). No default: you choose                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `SUITESCRIPT_VERIFY_SDF_DIR`              | committed | Folder for the generated SDF project (a path in the project)                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `SUITESCRIPT_VERIFY_ROLE_ID`              | committed | The runner's role id, matching `^customrole_[a-z0-9_]{1,29}$` (40 characters at most in all); default `customrole_<runner id>`, so each project has its own role. An explicit value wins. Names the role object every deploy writes and the runner's audience, and is reported by `doctor`                                                                                                                                                                                                          |
| `SUITESCRIPT_VERIFY_RUNNER_ID`            | committed | The runner's name: 1 to 24 lowercase letters, digits and underscores, starting with a letter; default `suitescript_verify`. Names the scripts (`customscript_<id>_rl`, and `customscript_<id>_sl` for the Suitelet host), the deployments (`customdeploy_<id>_rl`, `customdeploy_<id>_sl`), the display names (`ssv runner <id>`, `ssv suitelet <id>`) and the File Cabinet folder, so projects sharing a sandbox can each have their own runner; 24 keeps each within the platform's 40 characters |
| `SUITESCRIPT_VERIFY_EXTRA_TAGS`           | committed | Extra probe tag names, comma-separated, without the `@`                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `SUITESCRIPT_VERIFY_ACCOUNT`              | local     | The sandbox account (`digits_SBn`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `SUITESCRIPT_VERIFY_CLIENT_ID`            | local     | The integration's client id                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `SUITESCRIPT_VERIFY_CERTIFICATE_ID`       | local     | Certificate id of the runner pair                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `SUITESCRIPT_VERIFY_PRIVATE_KEY_PATH`     | local     | Path to the runner pair's private key (outside the project)                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `SUITESCRIPT_VERIFY_SDF_CERTIFICATE_ID`   | local     | Certificate id of the SDF pair                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `SUITESCRIPT_VERIFY_SDF_PRIVATE_KEY_PATH` | local     | Path to the SDF pair's private key (outside the project)                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `SUITESCRIPT_VERIFY_PASSKEY`              | local     | The SuiteCloud passkey, saved by `passkey`                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `SUITESCRIPT_VERIFY_DOMAIN`               | local     | Optional NetSuite domain passed to the SuiteCloud CLI                                                                                                                                                                                                                                                                                                                                                                                                                                               |

"Local" keys go in `.env.local` or the process environment (a pipeline's secrets), never in the committed file.

## Upgrading from 2.x

3.0 lets a probe write, under a role of its own, so it changes the runner's role, where Suitelet probes run and what a deploy asks for. Upgrade in this order:

1. **Expect the old Suitelet deployment to become slot 21.** 2.x wrote one deployment of the host, `customdeploy_<runner id>_sl`, running as the runner's role. 3.0 writes 36 slots (`_s0` to `_sz`), and slot 21 has that same id, so the first 3.0 deploy rewrites that deployment as slot 21, with its slot's role and audience, switched off while no probe uses it. No manual step is needed, and do not switch it off by hand, because that would switch off slot 21. At 2026.2 the first sandbox pass showed it: the first 3.0 deploy updated the same deployment record as slot 21, switched off, with the runner's role as its audience. Its Execute As Role was not read, so which role slot 21 runs as is **unverified**; check the deployment afterwards (Customization > Scripting > Script Deployments, with Show Inactives checked).
2. **Upgrade the package** (`npm install --save-dev suitescript-verify@3`) and check the scripts and docs that type a confirmation: `deploy --approved` now asks the highest level word (`VIEW` when no probe writes, otherwise `WRITES`, `CREATE`, `EDIT` or `FULL`), not `DEPLOY`, and `setup`'s first deploy asks the same word (see [Deploy](#deploy)).
3. **Declare what each probe needs, then remove the old keys from the runner's role.** The deploy writes only `ADMI_LOGIN_OAUTH2` and `ADMI_RESTWEBSERVICES` to the runner's role and removes nothing, and SDF cannot remove a permission, so the keys 2.x wrote there (a probe's `LIST_CUSTJOB`, `TRAN_FIND` and the like) stay until you delete them by hand: Setup > Users/Roles > Manage Roles, delete each line and save. List them first with the SuiteQL from step 5 of [Doing it by hand](#doing-it-by-hand). Keep `ADMI_LOGIN_OAUTH2`, `ADMI_RESTWEBSERVICES` and _Other Addresses_ (NetSuite adds it itself). `doctor` warns, naming each extra key, when the runner's token may read them. Once the keys are gone the role holds only those. A probe that relied on a permission of the runner's role needs `@permission <permkey> <level>` (see [Permissions](#permissions)). A probe with a level above `VIEW`, or `@writes`, is a writing probe and gets the [scratch area](#the-scratch-area). A probe that imports a writing module (`N/email`, `N/file`, `N/task`, `N/https`) now needs `@writes` or a level above `VIEW`, and an unknown module is refused (see [Modules](#modules)). A deploy allows at most 35 different permission sets besides the scratch-only one (see [Permissions](#permissions)).
4. **Know where each probe runs.** A Suitelet probe runs in a slot under its execution role, never the runner's role. A RESTlet probe with a permission or `@writes` runs through its slot in the RESTlet host, so its `@timeout` cap drops from 300 to 45 seconds; a RESTlet probe with neither still runs in the runner with up to 300.
5. **Deploy, then run `doctor`.** Dry-run `deploy` and read the table of writing probes, then the person runs `deploy --approved` and types the level word. Deploy from the same checkout each time: the deploy retires an execution role no probe declares any more by finding it in the generated `Objects` folder, so a fresh checkout leaves the old roles active (see [Permissions](#permissions)). Then rewrite each own probe's expectation from a fresh `run`.
6. **Read the new `cleanup` output.** It now empties the scratch area first, then lists the footprint (what is safe to delete and what needs a new setup) and writes the execution roles inactive (see [Cleanup](#cleanup)). The side effects it cannot undo are listed under [What the guardrails do not stop](#what-the-guardrails-do-not-stop).

## Upgrading from 1.x

2.0 renames the runner by script type, adds the Suitelet host and makes every deploy write the runner's role. Upgrade in this order:

1. **Turn the 1.x runner off before upgrading.** With 1.x still installed, dry-run `cleanup`, then the person runs `cleanup --approved` (once per runner id the project used). 2.0 names the runner `customscript_<id>_rl` instead of `customscript_<id>_runner`, and the SuiteCloud CLI cannot delete a script, so 2.0 cannot turn the old one off: its first `deploy` or `cleanup` only removes the old object from the generated SDF folder and warns with its id. If you upgraded first, reinstall 1.x and delete `customrole_*.xml`, `customscript_*_rl.xml` and `customscript_*_sl.xml` from the generated `Objects` folder before its `cleanup`, or 1.x fails with `The file reference … restlet.js is missing`. 1.x `cleanup` then sets the old deployment's audience to 2.0's default role id when the project relies on the default.
2. **Upgrade the package** (`npm install --save-dev suitescript-verify@2`). The generated runner file is now `restlet.js`, beside the host's `suitelet.js`, and the runner id may be up to 24 characters.
3. **Declare the permissions your probes need.** From 2.0 the deploy writes the runner's role under the name `ssv runner role <runner id>`, with `ADMI_LOGIN_OAUTH2` and `ADMI_RESTWEBSERVICES` at Full; from 3.0 that is all it holds, and each Suitelet probe's declared permissions go to an execution role (see [Permissions](#permissions)). Add `@permission <permkey> VIEW` to each probe that relied on a hand-added permission, so the project carries every permission it needs. A deploy never removes a hand-added permission: remove it by hand once a probe declares it (see the note in step 5 of [Doing it by hand](#doing-it-by-hand)).
4. **Check the role id.** It now defaults to `customrole_<runner id>` instead of `customrole_suitescript_verify`. A project with the default runner id, or an explicit `SUITESCRIPT_VERIFY_ROLE_ID`, keeps its role. A project with its own runner id and no explicit role id gets a new default role, so create that role and map a new runner certificate to it (see [Changing a certificate's role](#changing-a-certificates-role)), or set `SUITESCRIPT_VERIFY_ROLE_ID` to the old id if no other project deploys it. Projects that shared one role in 1.x each need their own now.
5. **Give the SDF login a role that can deploy the runner's role**, never the runner's role itself, since a deploy rewrites it. It needs Bulk Manage Roles: Administrator has it, and a 1.x SDF role usually lacks it. A mapping cannot move to another role, so this takes a new SDF pair, a new mapping and `setup-ci` again (see [Changing a certificate's role](#changing-a-certificates-role)); a 1.x project whose two certificates shared one role regenerates both pairs.
6. **Deploy, then run `doctor`.** Dry-run `deploy`, then the person runs `deploy --approved`. `doctor` now exits 1 until the deployed runner passes its self-check, which replaces a probe that only proved the runner loads; delete such a probe. Then rewrite each own probe's expectation from a fresh `run`.

## Troubleshooting

### `deploy` fails SDF validation on a role, the scratch record type or the RESTlet host

Three generated-object rules, all enforced by SDF at 2026.2 and handled by the generator; a hand-edited object that breaks one fails the same way.

- **`The permkey field for the (permission) subrecord must not be customrecord_<id>_sc`, or `the customrecordtype does not reference the role`.** A role cannot take a custom record's key as a plain `permkey`. It writes a reference, `[customrecord_<id>_sc]`, and the record type lists every role that holds it (see [The scratch area](#the-scratch-area)).
- **`The object reference '[customrole_a],[customrole_b]' uses an invalid format`.** A multi-role `audslctrole` (the RESTlet host's audience, when RESTlet probes use several sets) joins the references with `|`: `[customrole_a]|[customrole_b]`.
- **A warning that `The permissions object field is invalid`.** A role with no permissions leaves out its `<permissions>` element, since an empty one is invalid and ignored.

### `cleanup` failed halfway

At 2026.2 an SDF deploy is not atomic: the steps before a failure stay applied. A cleanup that failed at the deploy (for example `Invalid audslctrole reference key`, which an earlier version gave when it wrote the roles inactive while the RESTlet host still named them) can leave the runner off while the RESTlet host and some slots are still on, and the scratch record type still there. Running `cleanup --approved` again should put it right (**unverified**: no step failed in the second sandbox pass, so no rerun was exercised): nothing the deploy writes names an execution role, so the order of its steps does not matter. The second run warns that it could not empty the scratch area (the runner is off, so it answers `HTTP 404 SSS_INVALID_SCRIPTLET_ID`) and goes on to switch everything off; empty the scratch area by hand if the warning says items may remain. Then `deploy --approved` restores the current roles, slots and record type in its two steps (see [a redeploy after `cleanup` fails](#a-redeploy-after-cleanup-fails-on-a-role-the-record-type-names) if that fails).

### A redeploy after `cleanup` fails on a role the record type names

`Invalid permittedrole reference key`: the record type named an execution role that was still inactive. Since 3.0 `deploy --approved` runs [two SDF deploys](#deploy) so every execution role is active before the record type names it, and one run after `cleanup` needed no step by hand in the account at 2026.2. If you see this from a hand-run `suitecloud project:deploy` of a generated project, run `deploy --approved` instead. A failed deploy leaves what it wrote applied, so after any failure in either step, run `deploy --approved` again.

### `doctor` says "Deploy first"

The self-check got no answer and this project's generated SDF folder holds no deployed runner: nothing is deployed yet, or the runner is deployed from another checkout (a fresh git worktree has no generated `src/`). Before the first deploy the call fails, and `doctor` reports Deploy first. Dry-run `deploy`, then the person runs `deploy --approved`, and run `doctor` again. If the runner was deployed elsewhere, the reason in parentheses says why it did not answer.

### `doctor` says "Redeploy"

The deployed runner differs from the project: another package version or build fingerprint (the templates or a probe's code changed since the deploy), another probe list or runner's role permission list (a probe was added or removed since the last deploy, or the runner was deployed by an older version that put probes' permissions on its role), a Suitelet host that does not answer its self-check or holds other probes, or a runner too old to have a self-check or a build fingerprint ("no build fingerprint (deployed by an older build)"). The message names each difference. Dry-run `deploy`, then ask the person for a redeploy. A host that still does not answer after a redeploy is covered under [the Suitelet host call failed](#a-suitelet-probe-reports-that-the-suitelet-host-call-failed). If the runner did not answer at all after a deploy from this folder, `cleanup` may have switched it off, or the deploy failed.

### `doctor` says the runner was switched off by cleanup

The self-check got HTTP 404 `SSS_INVALID_SCRIPTLET_ID` ("That Suitelet is invalid, disabled, or no longer exists", even for a RESTlet) and this checkout's generated runner object is written switched off, which is how `cleanup --approved` leaves it. `doctor` then says cleanup switched the runner off, instead of "Deploy first". Dry-run `deploy`, then the person runs `deploy --approved` to switch it on (see [Cleanup](#cleanup)); seen at 2026.2 after `cleanup --approved`. A checkout with no generated runner still gets "Deploy first".

### `doctor` shows a count of stale probe files and inactive execution roles

An `ok` line, `Stale probe files: N; inactive execution roles: M`, always prints, whether or not the deployed runner passes its self-check (after `cleanup --approved` the runner is off and the self-check fails, which is when it matters). Each number has its own source. **N** (stale probe files) is read from the account with the SuiteCloud CLI's `file:list` through the SDF login: files in the runner's File Cabinet folder that have no probe in the project; a deploy uploads the current files and removes none, so stale files stay (28 before and after five deploys at 2026.2) until a person deletes them in the File Cabinet, and `cleanup` marks them in its list. `not read` means that listing failed. **M** (inactive execution roles) is counted in this checkout's generated `Objects` folder, with no account call: the execution roles written inactive, which a deploy retires when no probe declares their set and `cleanup` leaves. The next deploy makes the current ones active. It reflects only this checkout's generated folder (the same limit as `cleanup`), so a fresh checkout counts none. Neither number is a failure.

### `doctor` warns that a custom record type needs no permission

A `warn` line per custom record type whose access needs no permission (found with SuiteQL on `customrecordtype` with `nopermissionrequired = 'T' AND isinactive = 'F'`), so any role can read and write its records. The scratch record type is always meant to require its permission, so when it needs none `doctor` says so in its own `warn` line (deploy again to restore it). When the runner's token is refused the query (the runner's role has no permission for SuiteQL on record types, and `doctor` never widens it), a `warn` line says the record types could not be read, prints the whole error and the SuiteQL for an administrator to run. The warning changes nothing and does not fail `doctor`: if the record type holds anything that is not meant for every role, set its access to use a permission list.

**Note:** `customrecordtype` has no `accesstype` column in SuiteQL (NetSuite 2026.2); the columns are `usepermissions` and `nopermissionrequired` (`'T'` or `'F'`). At 2026.2 the runner's minimal role was refused this query (`INVALID_PARAMETER`, "Your current role does not have permission to perform this action."), with or without an extra list permission, so `doctor` prints the "could not be read" line.

### `doctor` warns that the runner's role holds extra permissions

When the runner's token may read the role's permissions with SuiteQL (`SELECT rp.permkey FROM rolepermissions rp JOIN role r ON rp.role = r.id WHERE LOWER(r.scriptid) = '<role id>'`), a `warn` line names every key beyond `ADMI_LOGIN_OAUTH2`, `ADMI_RESTWEBSERVICES` and `LIST_OTHER_ADDRESS`. A 2.x upgrade leaves its probe keys there, and a deploy cannot remove them. Delete each by hand, as in step 3 of [Upgrading from 2.x](#upgrading-from-2x). If the token is refused, a `warn` line prints the whole error and that query for an administrator, and nothing is checked. The warning changes nothing and does not fail `doctor`.

**Note:** at 2026.2 the runner's minimal role was refused SuiteQL on `rolepermissions` (`INVALID_PARAMETER`), with or without an extra list permission, so `doctor` prints the refused-read line, the whole error and the administrator query, not the extra-keys list. The extra-keys list itself is **unverified**: no run has printed it.

### `doctor` says "Drift"

The runner's role holds less than the deploy wrote: someone changed the role in the account by hand. The message names each permission with the level the deploy wrote and the level the role holds. A redeploy writes the role again. A level reported as `UNREADABLE` means `getPermission` could not read that key.

### `doctor` says the runner runs as another role

The runner certificate is mapped to a role other than `SUITESCRIPT_VERIFY_ROLE_ID` (`doctor` prints the one in use). Map it to the runner's role in the sandbox (Setup > Integration > Manage Authentication > OAuth 2.0 Client Credentials (M2M) Setup).

### After `cleanup`, the deployments are missing from the Script Deployments list

They are still in the account. `cleanup` switches them off, and in a sandbox at 2026.2 the list (Customization > Scripting > Script Deployments) did not show them until **Show Inactives** was checked. Check it to find them, for example to delete them by hand. To check a switched-off deployment's role or audience by hand, do it before any redeploy, since the next deploy rewrites both. `scriptdeployment` has no run-as-role column in SuiteQL, and a RESTlet deployment's page shows only Audience, with no Execute As Role.

### Every probe returns HTTP 400 and names no probe

The message looks like `com.netsuite.suitescript.scriptobject.ScriptNullObjectAdapter@...`. One probe's top-level code failed in a way its own `try/catch` cannot capture, so the runner never loaded.

`doctor`'s self-check fails the same way, since the runner cannot load to answer it.

1. Move the suspect probe out of the probes folder.
2. Dry-run, then ask the person for a redeploy.
3. Run `doctor` until its self-check passes.

### A Suitelet probe reports that the Suitelet host call failed

`run` says `The runner reported an error: the Suitelet host call failed`, `answered HTTP`, `without its X-SSV-Mode header` or `answer was not JSON`. The runner reached `requestSuitelet`, but the host did not answer with a result. A generic `UNEXPECTED_ERROR` is what `requestSuitelet` gives for a script that does not exist: deploy again (every deploy includes the host), and check that a `cleanup` has not switched it off. `SSS_REQUEST_TIME_EXCEEDED` after about 45 seconds is what a Suitelet probe running longer got in a sandbox at 2026.2 (see [Running one](#running-one)). Another status, an answer without the `X-SSV-Mode` header, or a body that is not JSON, means the host did not run the probe (an HTTP 200 without the header is usually a login or error page, which a redirect followed by `requestSuitelet` also gives), and the start of the body says why. A RESTlet probe that still runs shows the runner itself loads.

### `run` says a probe timed out

`run` exits 1 with `<probe> timed out after N seconds`. The runner did not answer within the probe's limit (its `@timeout`, else 60 seconds for a RESTlet probe and 45 for a Suitelet probe or a RESTlet probe that declares a permission or `@writes`; 15 seconds more when that is the most its type allows), so the CLI stopped waiting and printed no result. If the probe is only slow, raise or drop its `@timeout` (a RESTlet probe with no permission may declare up to 300; a Suitelet probe's or a permissioned RESTlet probe's most, 45, is its default) and run again; `@timeout` needs no redeploy for `run`, but `deploy` must see a valid tag. A probe already at its type's most: split it, or narrow what it reads.

### A probe that returns a Promise fails with HTTP 400 `UNEXPECTED_ERROR`

`run` says `The runner call failed: HTTP 400` with `UNEXPECTED_ERROR` in the body, within seconds. In a sandbox at 2026.2, a probe returning a Promise that never settles (`new Promise(() => {})`, or a lost `resolve`) ended the request this way in about 2 seconds, before the runner could answer, whatever its `@timeout`. Make sure every path of the probe resolves or rejects its Promise.

### A writing probe is refused: "the role this host runs under does not hold ..."

The host's level check read a level different from the one the probe's set declares, so it ran nothing. `run` prints the key, the level it read and the level expected, and `Permissions read` lists every key of the set the host checked. A custom record's key (the scratch record type's) is read by the record type's internal id, not its script id, which `getPermission` answers `NONE` for (see [The scratch area](#the-scratch-area)). A real refusal means the execution role is missing a permission or the slot is wrong: redeploy and run `doctor`. A level shown as `NOT CHECKED` means the internal id could not be found, so that key was left out of the check.

### A probe returns `INSUFFICIENT_PERMISSION`

A probe runs under a role that holds only what it declares with `@permission` (an execution role for a Suitelet probe or a RESTlet probe that declares a permission or `@writes`, the runner's role for any other RESTlet probe), so a probe that reads a record its role cannot view gets this error. It comes after type validation, which is often still evidence. Declare the permission in the probe (see [Permissions](#permissions)) and redeploy; a probe that creates or edits a record declares `CREATE`, `EDIT` or `FULL`, which makes it a writing probe. A probe that leaves a permission out on purpose is a negative-permission probe, and this error is its result.

### Every call fails with `401 INVALID_LOGIN_ATTEMPT`

With the machine-to-machine grant alone, the token endpoint issues a token but every call fails. On the integration record, also check **Token-based Authentication** and **TBA: issuetoken Endpoint**, and the RESTlets and REST Web Services scopes.

### `setup-ci` fails with "an error with the private key"

The full message is "There was an error with the private key used to authenticate". The SDF pair is not RSA. Oracle's SDK signs the SDF login with PS256 and only parses an RSA key. Use an RSA-4096 key with an RSA-PSS certificate for the SDF pair, and an EC P-256 pair for the runner. They cannot share a pair (see [Setup](#setup)).

### `setup-ci` fails with "This authentication ID is already in use"

An SDF login is already stored on the machine under the auth id `suitescript-verify`, usually by another project. At NetSuite 2026.2 with SuiteCloud CLI 4.1.1, the CLI refused on the auth id alone, before logging in: for a second project with the same account, role and SDF certificate, for another role, and for another sandbox account with no mapping for the certificate, whatever its message's "for this account-role combination" suggests. `setup-ci` then reads the stored login with `account:manageauth --info suitescript-verify`, which prints `Authentication ID:`, `Account Name:`, `Account ID:`, `Role:`, `Domain:` and `Account Type:` lines (as a run with SuiteCloud CLI 4.1.1 at NetSuite 2026.2 showed), and reads its `Account ID:` and `Role:` lines. In a real reuse with SuiteCloud CLI 4.1.1 at NetSuite 2026.2, `Account ID:` held the account in the same `digits_SBn` form as `SUITESCRIPT_VERIFY_ACCOUNT`, so `setup-ci` compares the two ignoring case only. Compare the role it reports with the role your SDF certificate maps to: `setup-ci` cannot know that role, so it compares the account only.

| What `setup-ci` says                   | Cause                                                          | Fix                                                                                                                                                                                                                                     |
| -------------------------------------- | -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Reusing the SDF login, with its role   | It is for this account: it wrote `sdf/project.json` and passed | None, if the role is the one your SDF certificate maps to; otherwise replace the login                                                                                                                                                  |
| A different account, with its role     | Another project registered it for another account              | Replace the login, or keep this project on another machine                                                                                                                                                                              |
| It could not read the account and role | `--info` failed or printed something unexpected                | Run the `--info` command it prints; for this account and role, write `{"defaultAuthId": "suitescript-verify"}` to `sdf/project.json`, otherwise replace the login. After the passkey hint, fix the passkey instead (see the next entry) |

To replace the login, the person removes it, with `SUITECLOUD_CI_PASSKEY` set to the project's passkey: `npx suitecloud account:manageauth --remove suitescript-verify`. Then run `setup-ci` (or `setup`) again. Every project on the machine deploys with this login, so check first: after the replacement they all deploy as the new account and role.

### `setup-ci` or `deploy` fails with "The current passkey cannot decrypt the credentials file"

The SuiteCloud CLI keeps the machine's SDF login in one file, `~/.suitecloud-sdk/credentials_ci.p12`, encrypted with the passkey it was registered with, and this project's passkey is not that one, usually because another project on the machine generated its own. At NetSuite 2026.2 with SuiteCloud CLI 4.1.1, `setup-ci` with another passkey failed with this message before the auth id check and left the file unchanged. For `deploy`, the same message and fix are **unverified**: no run has shown them. Copy `SUITESCRIPT_VERIFY_PASSKEY` from that project's `verification/.env.local` into this project's, by editing the file (`env set` does not set the passkey). Do not delete the credentials file as the message suggests: that removes the SDF login every other project on the machine deploys with.

### `deploy` fails with "You need the 'Bulk Manage Roles' permission"

The full message is `PermissionViolationError: Permission Violation: You need the 'Bulk Manage Roles' permission to access this page.`, on the role object. The SDF login's role cannot deploy a role: give it Bulk Manage Roles, or use Administrator. The deploy runs as the role of the SDF login `setup-ci` registered, so after moving the SDF login to a new role (with a new pair, see [Changing a certificate's role](#changing-a-certificates-role)), remove the stored login first and run `setup-ci` again (step 4 there says why).

### `doctor` fails with `Token request failed: HTTP 400 invalid_grant` after new certificates

The saved certificate ids still name the old mappings. Save the new ids with `env set … --overwrite` (step 3 of [Changing a certificate's role](#changing-a-certificates-role)).

### The runner's role is not in the mapping's role list

A role without _Log in using OAuth 2.0 Access Tokens_ does not appear in the machine-to-machine mapping's role list. Give the role that permission at Full; the first deploy takes the role over.

### An authentication or "not found" error after a sandbox refresh

A refresh clears the token mappings and, presumably, the deployed runner. Redo the role, mapping and deploy steps.

### npm says install scripts were blocked or are not covered by `allowScripts`

npm 12.2.3 printed `1 package had install scripts blocked because they are not covered by allowScripts`, and npm 11.19.1 `1 package has install scripts not yet covered by allowScripts`, each naming `@oracle/suitecloud-cli@4.1.1`. npm 12.2.3 skipped the CLI's postinstall until it was approved, so no license was shown. The postinstall downloads the SDK jar, so on a machine without the jar in `~/.suitecloud-sdk/cli`, `doctor`'s "The SuiteCloud SDK jar is downloaded" should fail; that is **unverified**, since the run had the jar already. The maintainer approves it and runs it, as step 2 of [Doing it by hand](#doing-it-by-hand) shows: `npm install-scripts approve @oracle/suitecloud-cli`, then `npm rebuild @oracle/suitecloud-cli`. After upgrading the CLI, approve and rebuild again (see step 2 for why).

### The SuiteCloud CLI postinstall exits 3

On a headless machine, with `SUITECLOUD_CLI_ACCEPT_LICENSE` unset, the postinstall opens the license with `start`, `open` or `xdg-open`, which fails without a desktop. A desktop install is fine. A headless job needs the maintainer to accept the license, or an install with `--ignore-scripts`. On npm 12 the postinstall runs only once approved (see [the entry above](#npm-says-install-scripts-were-blocked-or-are-not-covered-by-allowscripts)).

### `doctor`, `deploy` and `run` fail in a git worktree but pass in the main checkout

`verification/.env.local` is gitignored, so a fresh git worktree does not have it, and every command that needs a credential fails there. Run those commands from the main checkout (merge the probes into the branch checked out there first), or copy `.env.local` into the worktree yourself. A probe added after the last deploy still needs a new deploy before `run` finds it.

### SuiteCloud browser login stopped working in another project

A user-wide `SUITECLOUD_CI_PASSKEY` stops browser login in your other SuiteCloud projects. Remove it from the environment and keep the passkey in `verification/.env.local`.

## Adding a lesson

A **lesson** is a short, generic account of a runner, deploy, probe or sandbox problem: what happened, what it cost and how to avoid it. Keep it concrete (the message, the cause, the fix), and never put an account number, id, token or real record id in it. Fix an entry that proves wrong instead of adding a second one that contradicts it.

- **A generic problem with this package or its flow:** open an issue or pull request at [nemchik/suitescript-verify](https://github.com/nemchik/suitescript-verify). It is added in the same pull request to the matching section above (setup, deploy, probes or troubleshooting), so it ships with the next version.
- **A finding about NetSuite itself:** write a [results page](#documenting-a-verification) in your own project. It is not a lesson.

## Development

You need the Node.js and npm versions in `package.json` `devEngines`. On any other Node version every npm command in this repository fails with `EBADDEVENGINES`, `npm ci` and `npm run build` included.

```sh
npm install
npm run skills:install   # optional: restores the agent skills for Claude Code
npm test                 # builds, then runs the CLI tests against a fake SuiteCloud CLI
npm run format           # type-checks, then applies Biome's fixes
```

Git hooks (lefthook) run Biome on staged files before each commit.

## License

MIT
