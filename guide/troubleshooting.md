# Troubleshooting

Each heading is what you see: the message or the failure. Run `suitescript-verify doctor` first: it only reads, so it is always safe to run. If your symptom is not here, see [Adding a lesson](#adding-a-lesson).

## `deploy` fails SDF validation on a role, the scratch record type or the RESTlet host

Three generated-object rules, all enforced by SDF at 2026.2 and handled by the generator; an object edited by hand that breaks one fails the same way when you run `suitecloud project:deploy` yourself (`deploy` and `cleanup` write every object again).

- **`The permkey field for the (permission) subrecord must not be customrecord_<id>_sc`, or `the customrecordtype does not reference the role`.** A role cannot take a custom record's key as a plain `permkey`. It writes a reference, `[customrecord_<id>_sc]`, and the record type lists every role that holds it (see [The scratch area](probes.md#the-scratch-area)).
- **`The object reference '[customrole_a],[customrole_b]' uses an invalid format`.** A multi-role `audslctrole` (the RESTlet host's audience, when RESTlet probes use several sets) joins the references with `|`: `[customrole_a]|[customrole_b]`.
- **A warning that `The permissions object field is invalid`.** A role with no permissions leaves out its `<permissions>` element, since an empty one is invalid and ignored.

## `deploy` fails with "Invalid permlevel reference key"

SDF refuses some levels for some permission keys: at 2026.2 `@permission REPO_ANALYTICS VIEW` gave `Invalid permlevel reference key VIEW for permkey REPO_ANALYTICS` in step 1, so the role never reached the account. The dry run should refuse it too (**unverified**). Change the probe's `@permission` to a level the key takes, then run `deploy --approved` again. With 3.0.0 the next deploy found that role in `verification/sdf/src/Objects`, took it as retired, wrote it inactive and failed on the same error every time; if 3.0.0 left you there, delete that role's file from `Objects` and deploy again.

## `deploy` or `cleanup` stops on the SDF login

The message starts with `Stopped:`, and `doctor` fails "The SDF login is for the configured sandbox account" for the same reasons. The SuiteCloud CLI deploys with the login that `defaultAuthId` in `verification/sdf/project.json` names, so nothing is sent until that login is known to be for `SUITESCRIPT_VERIFY_ACCOUNT` (see [Deploying](deploy.md#deploying)). The message never names the other account or the login.

| Message                                | Cause                                                                         | Fix                                                                                                                                                                                                                                                                                |
| -------------------------------------- | ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Not for the account in the setting     | `project.json` names a login for another account, which may be production     | The person checks the setting, then runs `setup-ci`, which points `project.json` at this project's login. If `setup-ci` refuses too, the shared login is for the other account: see [the auth id is already in use](#setup-ci-fails-with-this-authentication-id-is-already-in-use) |
| Names no SDF login, or not JSON object | `project.json` is missing (a fresh checkout or worktree), broken or edited    | Run `setup-ci`; delete or fix a broken file first                                                                                                                                                                                                                                  |
| Could not read which account           | The CLI does not hold that login, the passkey is wrong, or the CLI cannot run | Run the `account:manageauth --info` command the message gives, in your own terminal, to see the CLI's answer. After the passkey hint, fix the passkey; for a login it does not hold, run `setup-ci`                                                                                |
| Changed while it was checked           | Something wrote `project.json` during the lookup                              | Find out what did, then run the command again                                                                                                                                                                                                                                      |

When the message comes at step 2 of a deploy, step 1 is already applied, to the configured account: fix the login, then run `deploy --approved` again. When it comes after `cleanup` emptied the scratch area, the deployments are still on: fix the login, then run `cleanup --approved` again.

## A command says "Could not start the SuiteCloud CLI"

`deploy`, `cleanup`, `setup-ci` and `doctor` start the SuiteCloud CLI, and here it never ran. The message ends with the reason:

- **`the SDF folder is missing`:** run `suitescript-verify init`, then the command again.
- **`starting Node gave ENOENT`** (or another code): the operating system refused to start Node. `ENOENT` means its file was gone at that moment, for example because Node was switched or updated in another terminal. Run the command again; in a new terminal if it repeats.

Up to 3.0.2 there was no such message: on Windows, with Node started through a version manager's link, a switch in another shell during a deploy made it stop with "could not read which account" or "Deploy step 1 of 2 failed" and no reason. Later versions start the SuiteCloud CLI by Node's real path, which a switch leaves alone.

## `cleanup` failed halfway

At 2026.2 an SDF deploy is not atomic: the steps before a failure stay applied. A cleanup that failed at the deploy (for example `Invalid audslctrole reference key`, which an earlier version gave when it wrote the roles inactive while the RESTlet host still named them) can leave the runner off while the RESTlet host and some slots are still on, and the scratch record type still there. Running `cleanup --approved` again should put it right (**unverified**: no step failed in the second sandbox pass, so no rerun was exercised): nothing the deploy writes names an execution role, so the order of its steps does not matter. The second run warns that it could not empty the scratch area (the runner is off, so it answers `HTTP 404 SSS_INVALID_SCRIPTLET_ID`) and goes on to switch everything off; empty the scratch area by hand if the warning says items may remain. Then `deploy --approved` restores the current roles, slots and record type in its two steps (see [a redeploy after `cleanup` fails](#a-redeploy-after-cleanup-fails-on-a-role-the-record-type-names) if that fails).

## A redeploy after `cleanup` fails on a role the record type names

`Invalid permittedrole reference key`: the record type named an execution role that was still inactive. Since 3.0 `deploy --approved` runs [two SDF deploys](deploy.md) so every execution role is active before the record type names it, and one run after `cleanup` needed no step by hand in the account at 2026.2. If you see this from a hand-run `suitecloud project:deploy` of a generated project, run `deploy --approved` instead. A failed deploy leaves what it wrote applied, so after any failure in either step, run `deploy --approved` again.

## `doctor` says "Deploy first"

The self-check got no answer and this project's generated SDF folder holds no deployed runner: nothing is deployed yet, or the runner is deployed from another checkout (a fresh git worktree has no generated `src/`). Before the first deploy the call fails, and `doctor` reports Deploy first. Dry-run `deploy`, then the person runs `deploy --approved`, and run `doctor` again. If the runner was deployed elsewhere, the reason in parentheses says why it did not answer.

## `doctor` says "Redeploy"

The deployed runner differs from the project: another package version or build fingerprint (the templates or a probe's code changed since the deploy), another probe list or runner's role permission list (a probe was added or removed since the last deploy, or the runner was deployed by an older version that put probes' permissions on its role), a Suitelet host that does not answer its self-check or holds other probes, or a runner too old to have a self-check or a build fingerprint ("no build fingerprint (deployed by an older build)"). The message names each difference. Dry-run `deploy`, then ask the person for a redeploy. A host that still does not answer after a redeploy is covered under [the Suitelet host call failed](#a-suitelet-probe-reports-that-the-suitelet-host-call-failed). If the runner did not answer at all after a deploy from this folder, `cleanup` may have switched it off, or the deploy failed.

## `doctor` says the runner was switched off by cleanup

The self-check got HTTP 404 `SSS_INVALID_SCRIPTLET_ID` ("That Suitelet is invalid, disabled, or no longer exists", even for a RESTlet) and this checkout's generated runner object is written switched off, which is how `cleanup --approved` leaves it. `doctor` then says cleanup switched the runner off, instead of "Deploy first". Dry-run `deploy`, then the person runs `deploy --approved` to switch it on (see [Cleanup](deploy.md#cleanup)); seen at 2026.2 after `cleanup --approved`. A checkout with no generated runner still gets "Deploy first".

## `doctor` shows a count of stale probe files and inactive execution roles

An `ok` line, `Stale probe files: N; inactive execution roles: M`, always prints, whether or not the deployed runner passes its self-check (after `cleanup --approved` the runner is off and the self-check fails, which is when it matters). Each number has its own source. **N** (stale probe files) is read from the account with the SuiteCloud CLI's `file:list` through the SDF login: files in the runner's File Cabinet folder that have no probe in the project; a deploy uploads the current files and removes none, so stale files stay (28 before and after five deploys at 2026.2) until a person deletes them in the File Cabinet, and `cleanup` marks them in its list. `not read` means that listing failed, or was not tried because the SDF login is not for the configured account. **M** (inactive execution roles) is counted in this checkout's generated `Objects` folder, with no account call: the execution roles written inactive, which a deploy retires when no probe declares their set and `cleanup` leaves. The next deploy makes the current ones active. It reflects only this checkout's generated folder (the same limit as `cleanup`), so a fresh checkout counts none. Neither number is a failure.

The same `file:list` shows whether `userevent.js` is there. `doctor` warns that the User Event host's deployment `may still be on` when it is, while no probe here needs it and nothing here sent it: another checkout deployed it, and a deploy from this one does not switch it off (see [Deploying](deploy.md#deploying)).

## `doctor` warns that a custom record type needs no permission

A `warn` line per custom record type whose access needs no permission (found with SuiteQL on `customrecordtype` with `nopermissionrequired = 'T' AND isinactive = 'F'`), so any role can read and write its records. The scratch record type is always meant to require its permission, so when it needs none `doctor` says so in its own `warn` line (deploy again to restore it). When the runner's token is refused the query (the runner's role has no permission for SuiteQL on record types, and `doctor` never widens it), a `warn` line says the record types could not be read, prints the whole error and the SuiteQL for an administrator to run. The warning changes nothing and does not fail `doctor`: if the record type holds anything that is not meant for every role, set its access to use a permission list.

**Note:** `customrecordtype` has no `accesstype` column in SuiteQL (NetSuite 2026.2); the columns are `usepermissions` and `nopermissionrequired` (`'T'` or `'F'`). At 2026.2 the runner's minimal role was refused this query (`INVALID_PARAMETER`, "Your current role does not have permission to perform this action."), with or without an extra list permission, so `doctor` prints the "could not be read" line.

## `doctor` warns that the runner's role holds extra permissions

When the runner's token may read the role's permissions with SuiteQL (`SELECT rp.permkey FROM rolepermissions rp JOIN role r ON rp.role = r.id WHERE LOWER(r.scriptid) = '<role id>'`), a `warn` line names every key beyond `ADMI_LOGIN_OAUTH2`, `ADMI_RESTWEBSERVICES` and `LIST_OTHER_ADDRESS`. A 2.x upgrade leaves its probe keys there, and a deploy cannot remove them. Delete each by hand, as in step 3 of [Upgrading from 2.x](setup.md#upgrading-from-2x). If the token is refused, a `warn` line prints the whole error and that query for an administrator, and nothing is checked. The warning changes nothing and does not fail `doctor`.

**Note:** at 2026.2 the runner's minimal role was refused SuiteQL on `rolepermissions` (`INVALID_PARAMETER`), with or without an extra list permission, so `doctor` prints the refused-read line, the whole error and the administrator query, not the extra-keys list. The extra-keys list itself is **unverified**: no run has printed it.

## `doctor` says "Drift"

The runner's role holds less than the deploy wrote: someone changed the role in the account by hand. The message names each permission with the level the deploy wrote and the level the role holds. A redeploy writes the role again. A level reported as `UNREADABLE` means `getPermission` could not read that key.

## `doctor` says the runner runs as another role

The runner certificate is mapped to a role other than `SUITESCRIPT_VERIFY_ROLE_ID` (`doctor` prints the one in use). Map it to the runner's role in the sandbox (Setup > Integration > Manage Authentication > OAuth 2.0 Client Credentials (M2M) Setup).

## After `cleanup`, the deployments are missing from the Script Deployments list

They are still in the account. `cleanup` switches them off, and in a sandbox at 2026.2 the list (Customization > Scripting > Script Deployments) did not show them until **Show Inactives** was checked. Check it to find them, for example to delete them by hand. To check a switched-off deployment's role or audience by hand, do it before any redeploy, since the next deploy rewrites both. `scriptdeployment` has no run-as-role column in SuiteQL, and a RESTlet deployment's page shows only Audience, with no Execute As Role.

## Every probe returns HTTP 400 and names no probe

The message looks like `com.netsuite.suitescript.scriptobject.ScriptNullObjectAdapter@...`. One probe's top-level code failed in a way its own `try/catch` cannot capture, so the runner never loaded.

`doctor`'s self-check fails the same way, since the runner cannot load to answer it.

1. Move the suspect probe out of the probes folder.
2. Dry-run, then ask the person for a redeploy.
3. Run `doctor` until its self-check passes.

## A Suitelet probe reports that the Suitelet host call failed

`run` says `The runner reported an error: the Suitelet host call failed`, `answered HTTP`, `no X-SSV-Mode header`, `without its X-SSV-Mode header` or `answer was not JSON`. The runner reached `requestSuitelet`, but the host did not answer with a result. A generic `UNEXPECTED_ERROR` is what `requestSuitelet` gives for a script that does not exist: deploy again (every deploy includes the host), and check that a `cleanup` has not switched it off. `SSS_REQUEST_TIME_EXCEEDED` after about 45 seconds is what a Suitelet probe running longer got in a sandbox at 2026.2 (see [Running one](probes.md#running-one)), and a heavy SuiteQL query gets it every time, so do not just run it again (see [the next entry](#a-suiteql-probe-fails-with-sss_request_time_exceeded-every-time)). The host goes on working after that, so a writing probe may still be writing when `run` has already reported the failure. `HTTP 200 with an empty body` means the probe ran and its Promise never settled (see [that entry](#a-probe-that-returns-a-promise-fails-with-http-400-unexpected_error-or-an-empty-http-200)). Another status, an HTTP 200 that has a body but no `X-SSV-Mode` header, or a body that is not JSON, means the host did not run the probe (an HTTP 200 without the header is usually a login or error page, which a redirect followed by `requestSuitelet` also gives), and the start of the body says why. A RESTlet probe that still runs shows the runner itself loads.

## A SuiteQL probe fails with `SSS_REQUEST_TIME_EXCEEDED` every time

The query reads too much for the 45 seconds or so a Suitelet probe or a permissioned RESTlet probe gets. In a populated sandbox at 2026.2, unbounded `COUNT(*)` queries over `transactionline` failed after about 48 seconds, on the run and on the retry, and so did the same queries above a `MAX(t.id)` floor. Pick a few ids first with a small `ROWNUM`-limited query, then filter every other query to them with `IN (?, ...)`: that finished in about 5 seconds. Leave `MAX`, `MIN`, `COUNT` and `ORDER BY` over a big table out of the pick, since they can scan the whole table too (**unverified** beyond the queries above).

## A probe using an API secret fails with `AN_ERROR_OCCURRED_WHILE_DECRYPT_SECRET`

A secret that does not exist and one the script may not use give this same error, so check the secret's id first, then the scripts its restriction names. In a sandbox at 2026.2 it had to name the script that runs the probe:

| The probe                                       | The script that runs it       |
| ----------------------------------------------- | ----------------------------- |
| RESTlet, with no permission and no `@writes`    | `customscript_<runner id>_rl` |
| Suitelet                                        | `customscript_<runner id>_sl` |
| RESTlet that declares a permission or `@writes` | `customscript_<runner id>_rh` |

A secret restricted to one of the three was refused in the other two, and one restricted to all three, or with **Allow For All Scripts** on, was readable in each. This was tested only with the secret as an HMAC key (`crypto.createSecretKey`); any other use is **unverified**.

## `run` says the deployed copy is not the probe file here

The message is "the deployed copy of `<probe>` is not the `<probe>`.js here" or "the deployed runner does not have `<probe>` (unknown probe)". The file changed since the last deploy, if only by a comment, or whoever deployed last did it from another branch, checkout or project with the same runner id. The runner did not run the probe, so an outdated copy wrote nothing. Dry-run `deploy`, then ask the person for a redeploy, and run the probe again. If the edit does not matter yet, undo it and the probe runs again.

## `run` says an older version of suitescript-verify deployed the runner

The runner comes from a version that did not yet send a hash of the probe it ran, so `run` cannot tell which copy answered and refuses. That runner runs the probe before it answers, so one that writes may have written. Dry-run `deploy`, then ask the person for a redeploy (see [Upgrading within 3.x](setup.md#upgrading-within-3x)).

## `doctor` or `cleanup` says a text may have been cut before it could be checked

The message is "a text in the answer may have been cut before it could be checked for identifiers". A runner deployed by 3.0.1 or earlier shortened long texts inside the account, so an account number, an email address or a serialised record could lose the part that gives it away. The package does not show such an answer. Redeploy: a newer runner sends each text whole and the CLI cuts it after checking it.

A cut text is recognised only by its exact length (500 characters), so a whole text of that length is refused too. If the runner was deployed by a version after 3.0.1, that is what happened.

## `run` says a probe timed out

`run` exits 1 with `<probe> timed out after N seconds`. The runner did not answer within the probe's limit (its `@timeout`, else 60 seconds for a RESTlet probe and 45 for a Suitelet probe or a RESTlet probe that declares a permission or `@writes`; 15 seconds more when that is the most its type allows), so the CLI stopped waiting and printed no result. If the probe is only slow, raise or drop its `@timeout` (a RESTlet probe with no permission may declare up to 300; a Suitelet probe's or a permissioned RESTlet probe's most, 45, is its default), redeploy and run again: the runner refuses to run a copy with another `@timeout`, as after any edit. A probe already at its type's most: split it, or narrow what it reads.

## `run` says the User Event host gave no answer

The scratch record was saved or refused, but the event script left no answer, so there is no result. The message says how the save ended, which tells the causes apart:

| What it says             | Likely cause                                                                                                                                                                                                                                                            |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `save: saved`            | The event did not run the probe: `_ue`'s deployment is off, or someone changed its audience, execution contexts or record type. Deploy again. If the probe returns a Promise, NetSuite may not have waited for it: try it without one                                   |
| `save: THROWS: ...`      | The error is not the probe's, which would have been reported. `SSS_USAGE_LIMIT_EXCEEDED` means the probe left too few units to save the answer (20 by Oracle's documentation, **unverified**). A file that the probe saved under the answer's name is not taken for one |
| `save: saved; load: ...` | The same, for the load that runs `beforeLoad`                                                                                                                                                                                                                           |

## A probe that returns a Promise fails with HTTP 400 `UNEXPECTED_ERROR` or an empty HTTP 200

The Promise never settled (`new Promise(() => {})`, or a lost `resolve`), so NetSuite ended the request before the script could answer: in about 2 seconds in the runner, whatever the probe's `@timeout`. What `run` says depends on the script that ran the probe (seen in a sandbox at 2026.2):

- **The runner:** `The runner call failed: HTTP 400`, with `UNEXPECTED_ERROR` in the body.
- **The RESTlet host:** `the RESTlet host answered HTTP 400`, with the same body.
- **The Suitelet host:** `the Suitelet host answered HTTP 200 with an empty body`. Up to 3.0.3 the message blamed a redirect or a login page instead.

Make sure every path of the probe resolves or rejects its Promise. NetSuite adds no row of its own to the execution log for this, but a row the probe logged first is there (see [Read the execution log with SuiteQL](probes.md#probes-that-do-not-cost-a-deploy)).

## A writing probe is refused: "the role this host runs under does not hold ..."

The host's level check read a level different from the one the probe's set declares, so it ran nothing. `run` prints the key, the level it read and the level expected, and `Permissions read` lists every key of the set the host checked. A custom record's key (the scratch record type's) is read by the record type's internal id, not its script id, which `getPermission` answers `NONE` for (see [The scratch area](probes.md#the-scratch-area)). A real refusal means the execution role is missing a permission or the slot is wrong: redeploy and run `doctor`. A level shown as `NOT CHECKED` means the internal id could not be found, so that key was left out of the check.

## A probe returns `INSUFFICIENT_PERMISSION`

A probe runs under a role that holds only what it declares with `@permission` (an execution role for a Suitelet probe or a RESTlet probe that declares a permission or `@writes`, the runner's role for any other RESTlet probe), so a probe that reads a record its role cannot view gets this error (SuiteQL words it as a missing table: at 2026.2, `Record 'file' was not found.`). It comes after type validation, which is often still evidence. Declare the permission in the probe (see [Permissions](probes.md#permissions)) and redeploy; a probe that creates or edits a record declares `CREATE`, `EDIT` or `FULL`, which makes it a writing probe. A probe that leaves a permission out on purpose is a negative-permission probe, and this error is its result.

## Every call fails with `401 INVALID_LOGIN_ATTEMPT`

With the machine-to-machine grant alone, the token endpoint issues a token but every call fails. On the integration record, also check **Token-based Authentication** and **TBA: issuetoken Endpoint**, and the RESTlets and REST Web Services scopes.

## `setup-ci` fails with "an error with the private key"

The full message is "There was an error with the private key used to authenticate". The SDF pair is not RSA. Oracle's SDK signs the SDF login with PS256 and only parses an RSA key. Use an RSA-4096 key with an RSA-PSS certificate for the SDF pair, and an EC P-256 pair for the runner. They cannot share a pair (see [Setup](setup.md)).

## `setup-ci` fails with "This authentication ID is already in use"

An SDF login is already stored on the machine under the auth id `suitescript-verify`, usually by another project. At NetSuite 2026.2 with SuiteCloud CLI 4.1.1, the CLI refused on the auth id alone, before logging in: for a second project with the same account, role and SDF certificate, for another role, and for another sandbox account with no mapping for the certificate, whatever its message's "for this account-role combination" suggests. `setup-ci` then reads the stored login with `account:manageauth --info suitescript-verify`, which prints `Authentication ID:`, `Account Name:`, `Account ID:`, `Role:`, `Domain:` and `Account Type:` lines (as a run with SuiteCloud CLI 4.1.1 at NetSuite 2026.2 showed), and reads its `Account ID:` and `Role:` lines. In a real reuse with SuiteCloud CLI 4.1.1 at NetSuite 2026.2, `Account ID:` held the account in the same `digits_SBn` form as `SUITESCRIPT_VERIFY_ACCOUNT`, so `setup-ci` compares the two ignoring case only. Compare the role it reports with the role your SDF certificate maps to: `setup-ci` cannot know that role, so it compares the account only.

| What `setup-ci` says                   | Cause                                                          | Fix                                                                                                                                                                                                                                     |
| -------------------------------------- | -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Reusing the SDF login, with its role   | It is for this account: it wrote `sdf/project.json` and passed | None, if the role is the one your SDF certificate maps to; otherwise replace the login                                                                                                                                                  |
| A different account, with its role     | Another project registered it for another account              | Replace the login, or keep this project on another machine                                                                                                                                                                              |
| It could not read the account and role | `--info` failed or printed something unexpected                | Run the `--info` command it prints; for this account and role, write `{"defaultAuthId": "suitescript-verify"}` to `sdf/project.json`, otherwise replace the login. After the passkey hint, fix the passkey instead (see the next entry) |

To replace the login, the person removes it, with `SUITECLOUD_CI_PASSKEY` set to the project's passkey: `npx suitecloud account:manageauth --remove suitescript-verify`. Then run `setup-ci` (or `setup`) again. Every project on the machine deploys with this login, so check first: after the replacement they all deploy as the new account and role.

## `setup-ci` or `deploy` fails with "The current passkey cannot decrypt the credentials file"

The SuiteCloud CLI keeps the machine's SDF login in one file, `~/.suitecloud-sdk/credentials_ci.p12`, encrypted with the passkey it was registered with, and this project's passkey is not that one, usually because another project on the machine generated its own. At NetSuite 2026.2 with SuiteCloud CLI 4.1.1, `setup-ci` with another passkey failed with this message before the auth id check and left the file unchanged. For `deploy` and `cleanup`, which look the login up first and stop with "could not read which account" after the same fix (see [`deploy` or `cleanup` stops on the SDF login](#deploy-or-cleanup-stops-on-the-sdf-login)), it is **unverified**: no run has shown it. Copy `SUITESCRIPT_VERIFY_PASSKEY` from that project's `verification/.env.local` into this project's, by editing the file (`env set` does not set the passkey). Do not delete the credentials file as the message suggests: that removes the SDF login every other project on the machine deploys with.

## `deploy` fails with "You need the 'Bulk Manage Roles' permission"

The full message is `PermissionViolationError: Permission Violation: You need the 'Bulk Manage Roles' permission to access this page.`, on the role object. The SDF login's role cannot deploy a role: give it Bulk Manage Roles, or use Administrator. The deploy runs as the role of the SDF login `setup-ci` registered, so after moving the SDF login to a new role (with a new pair, see [Changing a certificate's role](setup.md#changing-a-certificates-role)), remove the stored login first and run `setup-ci` again (step 4 there says why).

## `doctor` fails with `Token request failed: HTTP 400 invalid_grant` after new certificates

The saved certificate ids still name the old mappings. Save the new ids with `env set ... --overwrite` (step 3 of [Changing a certificate's role](setup.md#changing-a-certificates-role)).

## The runner's role is not in the mapping's role list

A role without _Log in using OAuth 2.0 Access Tokens_ does not appear in the machine-to-machine mapping's role list. Give the role that permission at Full; the first deploy takes the role over.

## An authentication or "not found" error after a sandbox refresh

A refresh clears the token mappings and, presumably, the deployed runner. Redo the role, mapping and deploy steps.

## npm says install scripts were blocked or are not covered by `allowScripts`

npm 12.2.3 printed `1 package had install scripts blocked because they are not covered by allowScripts`, and npm 11.19.1 `1 package has install scripts not yet covered by allowScripts`, each naming `@oracle/suitecloud-cli@4.1.1`. npm 12.2.3 skipped the CLI's postinstall until it was approved, so no license was shown. The postinstall downloads the SDK jar, so on a machine without the jar in `~/.suitecloud-sdk/cli`, `doctor`'s "The SuiteCloud SDK jar is downloaded" should fail; that is **unverified**, since the run had the jar already. The maintainer approves it and runs it, as step 2 of [Doing it by hand](setup.md#doing-it-by-hand) shows: `npm install-scripts approve @oracle/suitecloud-cli`, then `npm rebuild @oracle/suitecloud-cli`. After upgrading the CLI, approve and rebuild again (see step 2 for why).

## The SuiteCloud CLI postinstall exits 3

On a headless machine, with `SUITECLOUD_CLI_ACCEPT_LICENSE` unset, the postinstall opens the license with `start`, `open` or `xdg-open`, which fails without a desktop. A desktop install is fine. A headless job needs the maintainer to accept the license, or an install with `--ignore-scripts`. On npm 12 the postinstall runs only once approved (see [the entry above](#npm-says-install-scripts-were-blocked-or-are-not-covered-by-allowscripts)).

## `doctor`, `deploy` and `run` fail in a git worktree but pass in the main checkout

`verification/.env.local` is gitignored, so a fresh git worktree does not have it, and every command that needs a credential fails there. Run those commands from the main checkout (merge the probes into the branch checked out there first), or copy `.env.local` into the worktree yourself. A probe added after the last deploy still needs a new deploy before `run` finds it.

## SuiteCloud browser login stopped working in another project

A user-wide `SUITECLOUD_CI_PASSKEY` stops browser login in your other SuiteCloud projects. Remove it from the environment and keep the passkey in `verification/.env.local`.

## Adding a lesson

A **lesson** is a short, generic account of a runner, deploy, probe or sandbox problem: what happened, what it cost and how to avoid it. Keep it concrete (the message, the cause, the fix), and never put an account number, id, token or real record id in it. Fix an entry that proves wrong instead of adding a second one that contradicts it.

- **A generic problem with this package or its flow:** open an issue or pull request at [nemchik/suitescript-verify](https://github.com/nemchik/suitescript-verify). It is added in the same pull request to the guide file of its topic, so it ships with the next version: a symptom and its fix go above in this file, one only an agent needs goes in [For agents](agents.md#lessons-for-agents), and anything else goes in [setup](setup.md), [deploy](deploy.md), [probes](probes.md), [User Event probes](user-event-probes.md) or [Suitelet probes](suitelet-probes.md).
- **A finding about NetSuite itself:** write a [results page](verification-method.md#documenting-a-verification) in your own project. It is not a lesson.
