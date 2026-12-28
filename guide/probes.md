# Probes

A probe is a version-controlled module that exercises one platform behavior and returns the result as data.

## Writing a probe

A probe must declare `@scriptType Restlet`, `@scriptType Suitelet` or `@scriptType UserEvent` (see [User Event probes](user-event-probes.md)), and may declare `@writes` (see [Tags](#tags)). A probe that does not write may import only allowed modules (see [Modules](#modules)). Any other script type is refused by `run` and left out of `deploy`, and so is a User Event probe with no `@event`.

```js
/**
 * @scriptType Restlet
 * @param recordType ^[a-z_]+$
 */
define(["N/record"], (record) => ({
  run: ({ recordType }) => /* ... */,
}));
```

## Modules

A probe that does not write (no `@writes`, and no `@permission` above `VIEW`) may import only allowed modules. The package ships a classification of every known `N/` module as allowed (it only reads, or every write it makes needs a permission the role lacks) or writing. A module not on the list counts as writing.

- The check covers the `define` dependencies and every `require` call. A module name in either must be a string literal, so `require(name)`, `require("N/" + x)` and a list that is built or changed in place are refused. `define` must be called by that name too.
- `require` must be called by that name. A probe that renames it, stores it, passes it on or uses one of its properties (`const r = require`, `define(["require"], (r) => ...)`, `helper(require)`, `require.promise(...)`) is refused, because what it loads cannot be checked. A callback that receives it must be written inline in `define`: `define(["require"], factory)` is refused too. The check reads the source and catches mistakes, not a probe written to hide a module: it does not follow `globalThis.require` or `eval`.
- The check has to read the probe's text for certain. It refuses one where it cannot, and names the line. That is so for text such as a slash right after a `}` or at the start of a line (it can start a regular expression or divide), a quote that is not closed on its line, or a backslash escape in a name. Put the regular expression in a `const`, or the division on one line, in parentheses.
- A writing module, such as `N/email`, `N/https`, `N/file` or `N/task`, is refused by `run` and `deploy`. The message names the probe and the module, and says to add `@writes` or a permission level above `VIEW`, or to drop the import.
- An unknown module is refused with a pre-filled GitHub new-issue link for this repository. It carries the module name and the package version only. The package never posts it and makes no network call: ask the person to open it so the module can be classified.
- A probe with `@writes` or a level above `VIEW` is a writing probe and is not subject to the allowlist.
- The guardrails stop mistakes, not a probe written to get around them. At NetSuite 2026.2 a sandbox run showed `search.save()` working under `VIEW`, so `N/search` is allowed anyway and saving a search is a write the guardrails do not stop. In the same run `email.send` worked with no permission, so `N/email` is writing.
- A role made in the UI or by a deploy also holds Other Addresses (Full), so a probe that does not write can still do what that permission allows.

## What the guardrails do not stop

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

## Running one

```sh
suitescript-verify run <probe> [--param name=value ...] [--draft]
```

- The name must be one of the probes in the folder: the runner only runs the fixed list generated into it and never code from a request.
- Output is scrubbed of the account, client and certificate ids, and refused if it still looks like an identifier. An account number with a suffix (`_SB1`, `-rp`) is recognised whatever is beside it (a letter, `_` or `%5F`); the digits alone are not. The whole answer is checked before any long text is cut, so an identifier in a part that would not be shown refuses the output too. In the message of a failed call, or of a failure the runner reports, anything that looks like one is replaced with a placeholder such as `<an email address>` instead, so the rest can be read.
- **Never return a record or any other platform object: return plain values.** In a sandbox at 2026.2, `setSublistValue`, `insertLine`, `selectNewLine` and `setCurrentSublistValue` returned the record, and a probe that passed on what they gave back returned the whole record: the ids of the user, the role and other records, and the account's own `custbody_*` field ids. Return a field's value, a line count, an error's name and message, or a label such as `"returned the record"`. `run` refuses output that contains `nluser`, `nlrole` or `_eml_nkey_`, the names of a serialised record's fields, in that exact case and wherever they sit (a string or an error's message too), and does not show what it refused. That includes output that only names one, such as a list of field ids: return a count or another label instead. The probe's own source may name them. Other platform objects have no such check, and neither do other field ids: `run` prints a custom field id, since a probe may name one on purpose. If a saved expectation or results page already holds a record, delete it.
- **The answer must come from the file you have.** `deploy` puts a hash of each probe's file in the runner, and `run` sends the hash of your file with its request. When they differ the runner does not run the probe, so an outdated copy writes nothing, and `run` prints no result, compares nothing with the expected output, writes no `--draft` page, exits 1 and says to deploy. Any edit counts, a comment or a tag too; line endings do not. `run` checks the hash on the answer too. A runner deployed by an older version cannot refuse: it runs the copy it has, and `run` then refuses the answer, which carries no hash.
- **The hash covers the probe's own file only.** A probe that does not write can load nothing but `N/` modules. A writing probe can also load another file, such as another probe or a script already in the File Cabinet, and `run` does not notice when that file changed. `doctor` says "Redeploy" when any probe in the project changed, but nothing checks a File Cabinet file the package did not deploy. The hash is of the file as it was deployed, not read back from the account: a probe file edited by hand in the File Cabinet goes unnoticed, and so might one that a deploy that failed halfway left behind (**unverified**). A call that failed (`The runner call failed: HTTP ...`) or timed out brings no hash back. This version's runner ran no copy but yours, but an older runner may have run an old one, and a runner that did not load compared nothing. So both messages say that an edit takes effect only after a deploy.
- A probe with an `<probe>.expect.json` is compared with it, and a difference exits 2 as drift, naming the keys that differ (such as `response.headers.x-sv-multi` or `result`). The expectation is the `result` object (or, for a Suitelet probe that writes its own response, the `response` object), not the whole output. No command writes it: copy it from a real run's output, which `run` prints with keys sorted and indented, never a guess, so a new probe has none until it has run once. Capture the output with `npx suitescript-verify run ...` or `npm run --silent ...`, or npm's own warnings land before the JSON. A probe whose output changes on every run (a row count, a timestamp) cannot have one: it would report drift every time, so say on the results page why there is none. After upgrading suitescript-verify, rewrite each own probe's expectation from a fresh `run`: what `run` reports can change between versions with no platform change.
- `run` stops waiting for a probe at its limit, because a probe cannot time itself out: its `@timeout` (see [Tags](#tags)), else 60 seconds for a RESTlet probe and 45 for a Suitelet probe or a RESTlet probe that declares a permission or `@writes`. A timeout exits 1 (drift keeps exit 2), prints no result and writes no `--draft` page. At the most its script type allows (300 for a RESTlet probe with no permission, Oracle's documented RESTlet limit, which is **unverified**; 45 for a Suitelet probe or a RESTlet probe that declares a permission or `@writes`) the CLI waits 15 seconds longer, so a Suitelet probe's `requestSuitelet` failure is reported as the runner's error, not a CLI timeout; a RESTlet probe got no answer within it. In a sandbox at 2026.2: `requestSuitelet` gave up on a Suitelet probe at about 45 seconds with `SSS_REQUEST_TIME_EXCEEDED`; `requestRestlet` from the runner gave up after about 46 seconds with `SSS_REQUEST_TIME_EXCEEDED`, so the 45-second `@timeout` maximum of a RESTlet probe that declares a permission or `@writes` stays just under it; a RESTlet probe spinning in a loop threw `Script Execution Statement Count Exceeded.` (reported as `THROWS`) after about 90 seconds; a RESTlet probe waiting on `N/https` calls got no answer by 315 seconds in two runs, and in one of them was still running at 331 seconds, at least 16 seconds after the CLI gave up; and `setTimeout`, `setInterval`, `setImmediate`, `clearTimeout` and `queueMicrotask` were `undefined` in a RESTlet and in a Suitelet. **Note:** whether NetSuite stops a RESTlet at some limit, and with what answer, is **unverified**.
- The output says which script type ran the probe: `"scriptType": "RESTlet"`, `"scriptType": "Suitelet"` or `"scriptType": "User Event"`.
- `--draft` writes `<probe>.md` into your results folder, dated with your computer's local date, never over an existing page: `run` then prints `already exists; not overwriting` and keeps the old one. To draft again after a probe changes, move or delete the old page, then rerun. To keep what is written on it, refresh its Test and Results sections by hand from the probe and its output.

## Parameters

Declare each parameter in the probe's leading JSDoc block, one tag per parameter: `@param <name> <pattern>`.

- The name is lowercase-initial letters and digits (`recordType`).
- The pattern is a JavaScript regular expression (Unicode mode) that the whole value must match, so `[a-z_]+` cannot match `a;b`.
- Pass each value with `run <probe> --param name=value`. Every declared parameter is required and its value is always a string.
- The runner validates the parameters against the declarations before any request, rejecting an invalid, undeclared, missing or repeated one. A probe that declares none takes none.
- The generated runner checks them again (and the Suitelet host a third time, for a Suitelet probe) and hands the probe only declared strings in `run(params)` (`run(params, context)` for a Suitelet probe). A value goes in the JSON request body and is never evaluated or turned into code.
- A bad `@param` tag (no pattern, an invalid pattern, a duplicate name) stops `run` and `deploy`.

## Permissions

A probe declares the record permissions it needs in its leading JSDoc block, one tag per permission: `@permission <permkey> VIEW`.

```js
/**
 * @scriptType Suitelet
 * @permission LIST_CUSTJOB VIEW
 */
```

- The key is an SDF permission key (`permkey`), such as `LIST_CUSTJOB` (Customers) or `TRAN_SALESORD` (Sales Order), exactly as Oracle's list of permission names and IDs gives it. The package keeps that list and refuses a key not on it, including a custom record's script id.
- The level is `VIEW`, `CREATE`, `EDIT` or `FULL`, and is written into the probe's execution role as declared. A level above `VIEW` makes the probe a **writing probe**, as does `@writes`; a writing probe needs the stronger approval at deploy (see [Deploy](deploy.md)) and always runs through its slot, never directly in the runner.
- At 2026.2 a sandbox run (the execution-role check) showed `record.create` needing `CREATE` even with nothing saved: under `VIEW` it threw `INSUFFICIENT_PERMISSION`. `email.send` worked under a role with no permission beyond Other Addresses, at a cost of 20 governance units, so a probe that sends mail declares `@writes`.
- A malformed tag, an unknown key or level or a key declared twice in one probe stops `run` and `deploy`, naming the probe and the tag.

**Execution roles.** A Suitelet probe runs under a role that holds exactly the permissions it declares, not the runner's role. Each distinct set of `@permission` entries gets an **execution role**, which every deploy writes as an active SDF role, so probes with the same set share one and a probe with no permission runs under the role of the empty set. The runner's role holds only the token-login and REST web services permissions, so no probe gets a permission from it.

- **Names.** A role's id is `customrole_` and the first 20 characters of the runner id, `_` and 8 hex digits of a hash of the runner id and the set, so a changed set is a new role and the id stays within 40 characters. Its name is `ssv exec <hash> <runner id>`, also within 40.
- **Slots.** The Suitelet host has 36 deployments, `_s0` to `_s9` then `_sa` to `_sz`, and each deploy gives every set its own slot, in the order of the sets' text with the empty set first (`_s0`). A slot's `runasrole` is its set's role, its audience is the runner's role only, and none is available without login. The runner sends each Suitelet probe to its set's slot, and the host refuses a probe whose set is not the slot's, so a probe never runs under another probe's permissions. The set of only the scratch permissions always has a slot too (cleanup empties the scratch area through it), so a deploy refuses more than 35 different sets besides it. A slot no set uses is switched off and runs as the empty set's role, and `cleanup` switches every slot off and runs it as the runner's role.
- **Retired roles.** SDF can neither delete a role nor take permissions off one through the role's own `<permissions>` lines. A set that no probe declares any more gets no slot, and its role is written inactive by the next deploy, with nothing referring to it: the person can delete it by hand. The scratch-only set (the one every `@writes`-only probe shares) always keeps its slot, so its role is never retired; a set's role retires only when no probe declares that set any more, so adding a permission to a probe gives it a new role and retires nothing while another probe still declares the old set. The scratch record type is the exception to "nothing can be taken off": it carries its own list of roles, and at 2026.2 a deploy whose record type no longer named a retired role removed that role's grant of it (seen for a retired role in the second sandbox pass). The deploy finds them in the generated `Objects` folder, and retires only the ones `verification/sdf/applied-roles.json` records: a successful `deploy --approved` or `cleanup --approved` adds the roles it applied. A role that only a dry run wrote, or whose deploy failed SDF validation (such as an `Invalid permlevel reference key`), never reached the account, so it is dropped instead of being written inactive (which would create it). A deploy is not atomic (see [Deploy](deploy.md)), so a deploy that failed after validation can leave a role applied but unrecorded: if its probe changes before the next successful deploy, its file is deleted and the role stays active in the account, untracked. Look for an `ssv exec` role in the account's role list that no current probe's set uses, and deactivate or delete it by hand. A folder from an earlier version has no record; the first deploy starts one from every execution role in `Objects`. A role deleted by hand in the account stays in the record, so the next deploy that retires it creates it again inactive, as before; to stop that, delete its file from `Objects` and its id from the record. Deploy from the same checkout, and keep the record with the generated `src/` (gitignore both or neither): a fresh one knows no earlier role, and one it left active stays active until the person deactivates it by hand. A set that returns is written active again.
- **Levels in the output.** Every Suitelet probe's output has a `permissions` object with the level the execution role holds of each key the probe declares (`NONE`, `VIEW`, and so on), read in the host with `runtime.getCurrentUser().getPermission`. It sits beside `result` and `usage`, and is never part of an expectation. It lists only the keys the probe declares: a writing probe's scratch keys are checked but not listed in a result. A refusal lists every key of the set the host checked, the scratch keys too, and `run` prints it beside the error as `Permissions read`. A host knows its slot from `runtime.getCurrentScript().deploymentId`, never from `getCurrentUser().roleId`: inside a slot that runs as another role, `roleId` named the runner's role at 2026.2, while `getPermission` gave the execution role's levels.
- **Scratch permissions.** A writing probe's set also holds `FULL` on the scratch record type and on `LIST_FILECABINET` (Documents and Files), whatever it declares, so it gets its own role and slot (a probe that declares a lower level of `LIST_FILECABINET` is raised to `FULL`). A probe that does not write never gets them. See [The scratch area](#the-scratch-area).
- **Other Addresses.** Every role a deploy writes also held _Other Addresses_ (Full) at 2026.2, which nothing declares, as a role made in the UI does. So a probe that declares nothing can write nothing that needs a permission, beyond what Other Addresses allows.
- **A RESTlet probe with a permission runs in the RESTlet host.** It cannot run in the runner, whose role holds none of it. The runner sends it to its set's Suitelet slot like a Suitelet probe, and the slot forwards it with `N/https.requestRestlet` to the **RESTlet host**, a RESTlet (`_rh` ids, `ssv restlet <runner id>`) that every deploy writes and `cleanup` switches off. A RESTlet deployment cannot name a role to run as (SDF ignores `runasrole` on one, with a warning), so the RESTlet host runs as its caller, the slot's execution role: at 2026.2 a RESTlet reached from a slot reported the execution role. Its audience is therefore the execution roles of the sets its probes declare, never the runner's role, and the deployment is off when no RESTlet probe declares a permission. The RESTlet host refuses a probe whose set is not the slot's that forwarded it, proves the role with `getPermission` for each key the probe declares (never `roleId`), and the answer carries those levels through the chain. A RESTlet probe that neither declares a permission nor writes still runs in the runner, with up to 300 seconds. A RESTlet probe that declares `@writes` goes through its slot to the RESTlet host too, even with no permission of its own, since every writing probe holds the scratch area's permissions. The slot's own units and the RESTlet host's are reported in `usage` (see [Governance usage](#governance-usage)).
- A permission takes effect only after a deploy, so a new declaration needs one before `run` can use it.

**Note:** at 2026.2 the RESTlet host's multi-role audience (the references joined with `|`) deployed, and a probe ran through the whole chain (runner, slot, RESTlet host) there.

**Negative-permission probes.** Because a role holds only what its probe declares, a probe can show what the platform does without a permission: leave it out, run the call, and report the error. The output's `permissions` object proves the role really lacked it (`"LIST_CUSTJOB": "NONE"`). For example, a Suitelet probe that declares only `LIST_EMPLOYEE VIEW` and returns `THROWS: INSUFFICIENT_PERMISSION` from loading a customer shows the platform's refusal, with `LIST_CUSTJOB` reported as `NONE`.

## The scratch area

A writing probe gets a place of its own to write: a **scratch area** for each runner id, which every deploy writes. It is a custom record type, `customrecord_<runner id>_sc`, and a File Cabinet folder, `SuiteScripts/<runner folder>/scratch`. The record type's access is a permission list, so only a role that holds its permission can use it, and only the execution roles of writing probes hold it. SDF takes the permission only as a pair of references: each writing role names the record type, `<permkey>[customrecord_<runner id>_sc]</permkey>`, and the record type names every current writing role back at `FULL` (`<permittedrole>[customrole_...]</permittedrole>`); either side alone fails validation, and at 2026.2 with CLI 4.1.1 validation passes with the two-way reference (no circular-dependency warning appeared in 4 dry runs and 5 deploys). An execution role no probe uses any more is written inactive without the scratch record type on its own lines, and the record type does not name it, since a deploy that names an inactive role fails; the deploy that rewrites the record type's list also removes that role's grant of it. The folder is created through a small marker file in it, which the host leaves alone.

A writing probe's `run(params, context)` gets `context.scratch`, in a Suitelet probe and in a RESTlet probe alike:

```js
context.scratch; // { recordType: "customrecord_<runner id>_sc", folderId: 1234, prefix: "ssv-<run id>-" }
```

- Name everything you create in the scratch area with the prefix (`${context.scratch.prefix}invoice`): the record's name, or the file's name in the folder `folderId`. The run id is unique to each run, and carries the run's start time.
- **The host cleans up.** When the probe returns, throws or rejects, the host deletes every scratch record and file whose name starts with the run's prefix, before it answers, and puts what it deleted (and any delete that failed, as `error`) in the answer's `scratch.cleanup`. Cleanup never replaces the probe's own result. When the cleanup or the sweep failed or left items behind, `run` prints a `WARNING` beside the output (never inside it) with how many items may remain and why, even when it refuses the output (the reason is then always withheld); the next write run's sweep removes anything old enough, and `cleanup` removes the rest. A cleanup that went fine prints nothing. At 2026.2, in both sandbox passes, nothing was left in the scratch record type or folder (beyond the marker file) after a probe that saved a record and a file and a probe that threw after writing.
- **The host sweeps.** At the start of each write run, the host deletes scratch items older than 360 seconds: the longest `@timeout` a probe may declare (300) plus a minute. The age comes from the run start in the item's name; an item whose name does not follow the run's pattern is judged by its created date instead (a day of slack is added, because the account's date format and time zone are unknown to the script, so such an item is swept up to a day later than one named like a run; it is rare, since you name everything with the prefix. A date the account formats in a way the host cannot read leaves the item alone, which is **unverified** in a sandbox). A run NetSuite killed never reaches its cleanup, so the next write run clears what it left (`scratch.sweep`). The sweep never deletes the marker file. At 2026.2 the next write run deleted a hand-made record named with the prefix and a run start an hour old, and left an unprefixed record and an unprefixed file alone, with no warning (seen in the first sandbox pass).
- **A `.js` or HTML file needs one more permission.** At 2026.2 saving a `file.Type.JAVASCRIPT` file in the scratch folder threw `INSUFFICIENT_PERMISSION: You need the 'Allow JS / HTML Uploads' permission`, even with `LIST_FILECABINET` at `FULL`; with `@permission ADMI_ALLOW_JS_HTML_UPLOAD FULL` declared and deployed, it saved. That an HTML file needs it too is what the permission's name says, and is **unverified**.
- Only a writing probe gets the scratch area: a probe that does not write has no `context.scratch`, and its run never sweeps or cleans.

**Standard records.** Prove a behavior on the scratch record type first, and write to a standard record only when the claim is about that record. When a probe does, it is the probe's job to clean up:

1. Put the run's prefix in a name, memo or external id field of what you create, so a leftover is found by searching for `ssv-`.
2. Delete what you created in the probe's own `try/finally`, since the host's cleanup covers only the scratch area.

**The level check.** Before a writing probe runs, the host reads the level its role holds of every key of the probe's set and refuses unless each is at the declared level; the refusal names the key, the level it read and the level expected. At 2026.2, `getPermission` knew the scratch record type only as `LIST_CUSTRECORDENTRY<internal id>` (the record type's internal id, not its script id): the script id gave `NONE` without throwing, even for a role that held the permission at `FULL`. So the host finds the internal id at run time from the record URL `N/url` resolves for the script id, and reads that name; results report the level under the script id. If the lookup fails, the host leaves the scratch record type out of the check and reports it as `NOT CHECKED: ...`; `LIST_FILECABINET` at `FULL` still gates the run (that fallback is **unverified**: the lookup never failed in a sandbox run). **Note:** at 2026.2 `url.resolveRecord({ recordType: '<script id>' })` worked under an execution role, in a slot and in the RESTlet host, and returned `/app/common/custom/custrecordentry.nl?rectype=<internal id>&compid=<account>`. A record URL holds the account ID in `compid`, so a probe that returns one gets the ID replaced by `<ACCOUNT>` in the runner's scrubbed output. The lookup and the sweep cost 40 governance units before the probe runs: a write run started with 960 of 1,000 units in a slot and 4,960 of 5,000 in the RESTlet host.

**Note:** at NetSuite 2026.2 a sandbox check showed that `LIST_FILECABINET` at `FULL` lets an execution role write and delete in the scratch folder, and that the host's search and delete calls work under the scratch-only role. At 2026.2 the permission list let a role with the record's permission use the record type: probes writing records and files under it ran.

## Probes that return a Promise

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
- **A rejection** is reported as `REJECTS: <name>: <message>` (or `REJECTS: <value>` when the rejection is not an error, with an object or array by its kind and value, such as `REJECTS: object {"code":7}`). A synchronous throw, including one before the Promise is returned, is still `THROWS: <name>: <message>`. An object with both a `name` and a `message`, at least one of them a string, counts as an error, since a NetSuite error is not an `Error`. A thrown value that is not an error is reported by its kind and value: `THROWS: string "no"`, `THROWS: null`, `THROWS: undefined` or `THROWS: object {"code":7}`. Which errors surface synchronously and which as rejections is itself something a probe can verify.
- **A lost await is an error.** A result holding a nested Promise (checked for every result, synchronous or awaited) makes `run` fail with `the result holds a Promise that was not awaited at <path>`, because a nested Promise always serializes as `{}`. Await it, or return `typeof value?.then === "function"` to show that a value is a Promise. A fire-and-forget call (`search.lookupFields.promise(...); return "done"`) cannot be detected, so do not write one.
- Handle rejections you expect, and avoid `return await` (return the Promise itself): this is Oracle's advice.
- **What NetSuite did.** In a sandbox at 2026.2, NetSuite awaited a RESTlet `post` and a Suitelet `onRequest` that returned a Promise: resolved values, rejections and a response written after an `await` all arrived. An uncaught rejection from a Suitelet's own `onRequest` gave HTTP 500 and only `UNEXPECTED_ERROR` in the execution log, without the error's name, which is why the Suitelet host catches rejections itself. A Promise that never settles is not held until a time limit: see [Troubleshooting](troubleshooting.md#a-probe-that-returns-a-promise-fails-with-http-400-unexpected_error).

## Tags

The package validates the tags in a probe's leading JSDoc block: `@scriptType`, `@writes`, `@param`, `@permission`, `@timeout`, `@event` (only for a [User Event probe](user-event-probes.md)), the NetSuite `@NApiVersion`, `@NScriptType` and `@NModuleScope`, and the ordinary `@see`, `@link`, `@example`, `@returns`, `@since` and `@deprecated`. Any other tag is reported and stops `run` and `deploy`, so a typo cannot pass silently. The package's own tags (the first six) are read only as spelled here: one in another case, such as `@Writes` or `@ScriptType`, stops `run` and `deploy` with the right spelling, whatever the probe's script type (`@Event` only on a User Event probe). The case of the NetSuite and ordinary tags is not checked. `@writes` (for a write no permission shows, such as `email.send`) and a permission level above `VIEW` each make the probe a writing probe: they lift the module allowlist for it (see [Modules](#modules)) and need the deploy approval described in [Deploy](deploy.md). A project that keeps its own tags registers them with `SUITESCRIPT_VERIFY_EXTRA_TAGS`, a comma-separated list of tag names without the `@` (for example `flavor,other`). A project that registered `event` keeps it, and the package then reads `@event` only on a User Event probe that names one event and declares `@writes`. The package checks only that a registered tag is known; what a tag means is up to the project.

`@timeout <seconds>` sets how long `run` waits for the probe: a whole number from 1 to 300 for a RESTlet probe, and from 1 to 45 for a Suitelet or User Event probe or a RESTlet probe that declares a permission or `@writes`, since `requestSuitelet` gave up at about 45 seconds and `requestRestlet` at about 46 in a sandbox at 2026.2 (see [Running one](#running-one)). Without it the limit is 60 seconds for a RESTlet probe and 45 for the others. A malformed or out-of-range value, or a repeated tag, stops `run` and `deploy`, naming the probe and the tag. See [Running one](#running-one) for what happens when the limit passes.

**A probe tagged `@NApiVersion 2.0` runs on the 2.1 engine.** The entry script's tag picks the engine, not the module's, and the runner and its hosts are 2.1 scripts. In a sandbox at 2026.2 (account preference _Execute SuiteScript 2.0 Server Scripts as 2.1_ unchecked), a probe tagged 2.0 had `Promise` and no `Object.prototype.toSource`, and a deployed 2.0 script had the reverse. For a claim about 2.0, ask the person to deploy a 2.0 script by hand (see [Methods](verification-method.md#methods)); it answers as 2.0 only while that preference is unchecked.

## Governance usage

`run` prints `usage` beside `result` (or `response`): for each script that ran the probe, `{ "before": n, "after": n }`, its remaining governance units just before `run()` and just after it (after a returned Promise settles), plus `"exceeded": true` when it ran out. A RESTlet probe with no permission has a `RESTlet` entry. A RESTlet probe that declares a permission has three: `RESTlet` (the runner), `Suitelet` (the slot, which forwards it) and `RESTlet host`. A User Event probe has three too: `RESTlet`, `Suitelet` (the slot, which saves the record) and `User Event`. A Suitelet probe has a `Suitelet` entry (the host, which sends it in the wrapped answer or, for an `own` response, in the reserved `X-SSV-Usage` header) and a `RESTlet` entry (the runner), which includes what `requestSuitelet` spends (10 units in a sandbox at 2026.2, also when the call failed). A request refused before the probe ran carries none; a lost await is reported with its usage. A draft page shows it in a separate Usage block.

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

## Probes that do not cost a deploy

- **Keep module-scope code rare and tiny.** The runner loads every probe as a dependency of its own `define()`. A probe whose top-level code fails in a way its own `try/catch` cannot capture takes the whole runner down. If you need one, make it one governed call, run it last and one per deploy, so a failure points at one call. Do not keep a probe that is expected to take the runner down; its results page carries the code.
- **The role is minimal.** An execution role (a Suitelet probe's, or a RESTlet probe's that declares a permission or `@writes`) holds only what the probe declares (and _Other Addresses_, which NetSuite adds), and a RESTlet probe with no permission runs in the runner, whose role holds only the token-login and REST web services permissions (plus anything added by hand, which no deploy removes). A probe that searches or loads a record without the record's permission gets `INSUFFICIENT_PERMISSION`. That error comes after type validation, which is often still evidence. A probe that needs a record permission declares it with `@permission <permkey> VIEW` (see [Permissions](#permissions)); never add it to the role by hand. A transaction search also needs Find Transaction (`@permission TRAN_FIND VIEW`). Prefer objects that need no permission (`runtime`, `search.createColumn`).
- **Check how an API is chained before relying on it.** `crypto.createHash(...).update(...)` returns nothing, so chaining `.digest()` threw `Cannot read property 'digest' of undefined` and cost a deploy. Read the method page for the return type.
- **Pick rows per group for a grouping check.** A `DISTINCT` or `GROUP BY` probe that picked its rows with one `ROWNUM` query got rows of a single type, so its comparison showed nothing. Pick a few rows for each group (each transaction type, say) and return how many groups you got.
- **Outbound calls rate-limit.** A public echo service answered four requests in a row and failed the fifth with a body that had no `headers`. Keep a probe to four requests or fewer and put the status code in the failure, not just a `TypeError`.
- **Read the execution log with SuiteQL.** A probe can read `scriptnote`, the script execution log, with `query.runSuiteQL` (columns `date`, `type`, `title`, `detail`, `scripttype`; `type` is the log level, such as `ERROR`). `search.create({ type: "scriptnote" })` throws `INVALID_RCRD_TYPE`, and Oracle documents no such table. Return counts and levels rather than a log's title or detail: log text can carry identifiers, which makes `run` refuse the output. Under the runner's minimal role the query can fail with `Record 'scriptnote' was not found.`: a missing permission worded as a missing table (which permission is not yet identified).
- **`N/cache` cannot watch a running probe.** In a sandbox at 2026.2, a probe that `put` its progress in a `Scope.PRIVATE` cache after each call, read by a second probe while it ran, showed only its first `put` for minutes or for good, even with a new key per call; in one run all its writes appeared 7 to 9 minutes later. That cost a deploy; no channel is known yet for a probe that outlives the CLI.
