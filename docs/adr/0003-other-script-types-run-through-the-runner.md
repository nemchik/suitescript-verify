# Other script types run through the runner, in script hosts

The runner (a RESTlet) stays the only entry point, because OAuth 2.0 machine-to-machine tokens reach RESTlets and no Oracle page says they reach Suitelets. A probe of another script type runs in a script host deployed beside the runner, which the runner calls from inside the account: the Suitelet host through `N/https.requestSuitelet`, with the deployment never available without login. Every script takes its id suffix from Oracle's suggested script-type abbreviation (`customscript_<runner id>_rl`, `_sl`, and later `_mr`, `_sc`, `_ue`, `_cs`), so each id fits the platform's 40 characters with a runner id of up to 24, and its display name says its role (`ssv runner <id>`, `ssv suitelet <id>`).

A Suitelet probe gets `run(params, context)`. Its response calls are buffered and replayed only after it returns, so a host answers either with the probe's own response or with the returned value as JSON, never a mix, and a throw leaves no partial output. The probe sees a request view of only the method and its declared parameters, never the request's headers, cookies or body.

**User Event probes (#175).** A User Event script cannot be called, so a Suitelet host slot saves a record of the scratch type and the User Event host (`_ue`) runs the probe in the event. It rests on a sandbox check at 2026.2 (#170): with no role to run as, the event ran with the restricted role of the script that saved, a file it saved survived the failed save, and one deployment of a script per record type is all NetSuite kept. So:

- The slot runs the shared sequence with the save in the probe's place, and the event script runs the same sequence for the probe. The slot leaves the request, and the event script the answer, as files named with the run's prefix, so the scratch cleanup covers them, and Scheduled and Map/Reduce hosts can use the same way back. The probe runs with the same role and can write there too, so the request holds a random mark that the answer must repeat, and before it loads the probe the event script saves the record's id over the request. With no answer, that id is how the slot finds a record that the probe renamed.
- The event script loads a probe with `require` only once the save is known to be that probe's run. Every save and delete of a scratch record from a Suitelet runs this script, so loading them all would let one broken probe fail other probes' saves and the cleanup.
- The deployment lists one execution context, `SUITELET`, and the script checks it again, so a save by a person or an import does not run it. The cost is that a probe shows events in that one context, which the result names.
- Its audience is the execution roles of the slots its probes use, and the runner's role. The check used all roles. Inside a slot `getCurrentUser().roleId` names the runner's role while the permissions are the execution role's, and no run showed which one NetSuite compares with an event's audience, so both are listed. With both, and `SUITELET` as the only context, all three events ran at 2026.2 (#175).
- The result holds what the probe returned, the execution context and how the save ended, so that an expected output covers all three.
- It is deployed only for a project that has such a probe. SDF cannot delete it, so the deploy records it before sending it, and from then on writes it switched off when no probe needs it. Cleanup also looks for it in the account. A deploy does not, since a listing takes seconds, so `doctor` warns of one from another checkout, from the file listing it makes anyway. Cleanup leaves the scratch record type out of its project, so the manifest names it as a dependency (seen to work in #170).

## Considered options

- Calling a Suitelet directly from the CLI: rejected, token authentication does not cover Suitelets.
- A Suitelet available without login, guarded by a secret: rejected, it is an anonymous URL on an account that holds real data.
- One Suitelet per probe: rejected, more objects to deploy, turn off and fit in 40 characters.
- `run(params)` only, with no response access: rejected, the claims that need a Suitelet (`serverWidget`, `Set-Cookie`, `sendRedirect`) are about the response.
- Starting script hosts through `N/task` instead of HTTPS: `N/task` starts only Scheduled and Map/Reduce scripts, so the Suitelet host keeps `requestSuitelet`. For `_mr` and `_sc` it is the only path (#31).
- One User Event probe with several events: rejected for now, one `@event` keeps `run(params, context)` and one result.
- Refusing a User Event probe without `@event`: rejected, projects keep such probes to run by hand, so it is left out as before.
- A User Event probe with `@event` and no `@writes`: rejected, its role holds the scratch permissions, so the person has to see it among the writing probes they approve.
- Keeping the `_runner` suffix: rejected, a 7-character suffix caps the runner id at 20, and a role name is no guide for the ids of later script types.

## Consequences

2.0 is a breaking change: a 1.x project has `customscript_<id>_runner` deployed, and the SuiteCloud CLI cannot delete a script, so the upgrade notes ask for `cleanup --approved` with 1.x first. The Suitelet path ships only after a real sandbox run proves that `requestSuitelet` reaches the host from a runner called with a machine-to-machine token.
