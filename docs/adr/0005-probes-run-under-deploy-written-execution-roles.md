# Probes run under execution roles the deploy writes

Each set of permissions that probes declare (`@permission <permkey> VIEW|CREATE|EDIT|FULL`, NetSuite's own levels) gets its own execution role, written by the deploy. A probe runs under its set's role through a Suitelet host deployment whose `runasrole` is that role. A RESTlet probe with a permission continues from the host to a RESTlet host through `N/https.requestRestlet`, which runs with the calling script's privileges. The runner's role keeps only the token-login permissions, so a probe that declares nothing runs in the runner and can write nothing that needs a permission, beyond the Other Addresses permission that roles made in the UI and by a deploy both held (see Consequences). This replaces ADR 0004's rule that each deploy adds the probes' declared permissions to the runner's role. ADR 0004 still holds in that the deploy owns the runner's role, a person creates it once by hand, and each project has its own. A probe writes only if it declares a level above VIEW or `@writes`, for writes that no permission shows, and the person approves writes once, at deploy, by typing the highest level being deployed. This keeps one runner key pair and one hand-made role, and gives each probe exactly the permissions it declares, so a probe can also show what the platform does without a permission.

The Suitelet host has a fixed set of deployments, called slots, and each deploy points every slot at a current role, because SDF can neither delete an object nor remove a permission from a role. A changed set gets a new role, and the old one is marked inactive with nothing referring to it, so a person can delete it. Roles are named after the permission set they hold.

The RESTlet host's script id suffix is `_rh`. ADR 0003 takes each suffix from Oracle's abbreviation for the script type, which would give a RESTlet `_rl`, but `_rl` already names the runner, which is also a RESTlet. The host is a RESTlet in everything but its role in this design, so it takes `_rh` (RESTlet host) and the Suitelet host keeps `_sl`. The slots take `_s0` to `_sz` (36 of them, one character after `_s`, so an id still fits 40 characters with a runner id of 24).

## Considered options

- Changing a role's permissions at runtime, or creating and deleting a role per run: rejected, a script running as an execution role could not load, delete or even query a role in the sandbox run below, and a RESTlet runs under the role of the token that called it.
- A second token mapping for a write role: rejected, another key pair and mapping for every project, and the permissions of all writing probes mixed in one role.
- One shared write role reached through `runasrole`: rejected, a deploy cannot remove a permission, so the role only ever grows, and writing probes share each other's permissions.
- A Suitelet as the entry point instead of the RESTlet: rejected, machine-to-machine tokens reach RESTlets, and a Suitelet available without login is anonymous (ADR 0003).
- Browser login for deploys instead of the SDF key pair: rejected, a key pair mapped in the sandbox cannot log in anywhere else, while a browser login reaches whatever account the person picks, so a check would replace a lock built into the login.
- Approval per write run: rejected, the role's permissions are granted at deploy, so the deploy is where the person sees and accepts them.

## Consequences

A RESTlet probe with a permission is capped at the limit of the nested HTTPS call, about 46 seconds measured from the runner in the run below, instead of 300. Suitelet probes stop sharing the runner's role. This ships as 3.0.

A sandbox run at NetSuite 2026.2 (#85, results on #84) confirmed the platform behavior this rests on, so neither fallback (a second token mapping, or refusing RESTlet probes with a permission) is needed:

- `runasrole` took effect through `requestSuitelet` from a runner called with a machine-to-machine token, for a role the deploy created and nobody was assigned. A RESTlet reached from that Suitelet through `requestRestlet` ran under the same execution role.
- One deploy created roles and the deployments pointing at them. A later deploy repointed a deployment and marked the old role inactive in the same deploy, and a deleted script id and role id were deployed again.
- Inside the Suitelet, `runtime.getCurrentUser().roleId` still named the runner's role while `getPermission` gave the execution role's levels. So a host proves its role with `getPermission` and knows its slot by its deployment id, never by `roleId`.
- Every role the deploy created also held Other Addresses at FULL, which nothing declared, as the hand-made runner's role does. So every probe, whatever it declares and wherever it runs, can do what that permission allows.
- `requestRestlet` from the runner gave up after about 46 seconds, and a 30-second call from a slot finished.

The guardrails stop mistakes, not a probe written to get around them. Writes that need a permission are blocked by the roles. Writes that need none are caught by refusing, in a probe that does not write, any module outside a shipped allowlist and any `require` of a module name that is not a literal. `N/search` is on the allowlist although `search.save()` worked under VIEW in the same run: refusing it would make almost every read probe a writing probe, so saving a search is a write the guardrails do not stop. A probe that calls a host directly to run another probe is not stopped.

The RESTlet host's audience is the execution roles of the slots its probes use, and the runner's role only when the deployment is off. A RESTlet deployment takes no `runasrole`, and a RESTlet reached from a slot through `requestRestlet` runs as the execution role (#85 check 2), so the audience has to name those roles, not the runner's. The consequence is that `doctor` cannot self-check the RESTlet host: the runner's role is not in its audience, so the runner cannot call it directly, and it is reached only from a slot.

## Departures recorded here

- `cleanup` marks inactive only the execution roles in the local generated `Objects` folder, not every role in the account that carries this runner's prefix. A role known only from `object:list` has no local definition to rewrite, and rewriting it from the name alone could wipe its permissions, since SDF replaces a role's permissions with what the file says. `cleanup` lists such a role in its inventory, and the person deletes it there. A role from a deploy made in another checkout is left active until that checkout runs `cleanup`.
- The approval word counts the levels probes declare, not the scratch area's FULL permissions. Counting them would make every writing probe's word `FULL`, so `WRITES` (a probe that only declares `@writes`, with nothing above `VIEW`) could never occur and the word would stop telling the person anything. The table printed with the approval still lists the scratch permissions (flagged `scratch area`), so the person sees them before they type the word.
