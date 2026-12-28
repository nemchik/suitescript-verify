# User Event probes

A probe that declares `@scriptType UserEvent` runs in the **User Event host**, a User Event script on the [scratch record type](probes.md#the-scratch-area) and on nothing else. The package saves a scratch record, NetSuite runs the event, and the probe runs inside it. No business record is touched.

## Writing one

Name one event with `@event beforeLoad`, `@event beforeSubmit` or `@event afterSubmit`, and declare `@writes`: a record is saved to run the probe, so its role can write, and a person approves it at deploy like any [writing probe](deploy.md). With `@event` and no `@writes`, `run` and `deploy` stop. One with no `@event` is a script that a person runs by hand: `deploy` leaves it out and says so, and `run` says how to change it.

```js
/**
 * @scriptType UserEvent
 * @event beforeSubmit
 * @writes
 */
define([], () => ({
    run: (params, { event }) => ({
        name: typeof event.newRecord.getValue({ fieldId: "name" }),
        type: event.type,
    }),
}));
```

- `context.event` is the object NetSuite gave the entry point (`newRecord`, `type` and so on), unchanged. Return values from it, never the object or a record.
- `context.scratch` is the scratch area, as for any writing probe.
- Parameters, permissions and Promises work as in [other probes](probes.md). The limit is 45 seconds, as for a Suitelet probe.
- The record has only a name. For `beforeSubmit` and `afterSubmit` it is created (`type` is `create`). For `beforeLoad` it is created and then loaded with `record.load` (`type` is `edit`).

Run it like any other: `suitescript-verify run <probe>`.

## The result

```json
{
    "event": "beforeSubmit",
    "executionContext": "SUITELET",
    "returned": { "name": "string", "type": "create" },
    "save": "saved"
}
```

- `returned` is what the probe returned, or its `THROWS: ...` or `REJECTS: ...`.
- `save` is `saved`, or the error that the script that saved the record caught. A `beforeLoad` probe also has `load`, in the same way.
- The whole object is the `result`, so an expected output holds all of it.
- `usage` has three entries: `RESTlet` (the runner), `Suitelet` (the slot that saves) and `User Event` (the probe).

**A throw is reported and then thrown on,** so the save fails as it would for any User Event script. In a sandbox at 2026.2 the error reached the script that saved, with its name. The record did not exist after a throw in `beforeSubmit`, and did after one in `afterSubmit`. For `beforeLoad` it was the load that failed, and the save before it had succeeded.

**NetSuite waits for a Promise that the event returns.** At 2026.2 it did so in `beforeLoad`, `beforeSubmit` and `afterSubmit`, for a Promise that was settled already and for one that waited for `query.runSuiteQL.promise`. One that rejected made the save (for `beforeLoad`, the load) fail with its error, as a throw does.

The slot deletes the record, by its name and by its id, and the files of the run, whether or not the save failed.

**`run` fails when the User Event host left no answer,** for example because the probe used up the script's units. The answer comes back through a file in the scratch folder, where the probe can write too. So before it loads the probe, the host saves the record's id over the request, which held a random mark, and the slot takes only an answer that repeats the mark: a file that the probe wrote itself is not taken for its result. This guards against mistakes, not against a probe that replaces a built-in function the host uses to write its answer.

## What a result does not show

**A save from another context can skip the event.** A User Event deployment lists the execution contexts it runs in, and a save from any other context skips it without an error. These probes run in one context, `SUITELET`, the only one their deployment lists, so a result says nothing about a save in the UI, a CSV import, a RESTlet or client-side `N/record`. Name the context when you write down a finding, and check the contexts on your own script's deployment before you rely on it.

The record is a custom record with one field, so a claim about a transaction or another standard record needs a script a person deploys. So does a claim about `delete`, `xedit`, `copy` or any other event type.

## How it is kept apart

- **One deployment, for every User Event probe,** because at 2026.2 NetSuite kept only one deployment of a User Event script for each record type. Its ids end in `_ue`.
- **It adds no permissions.** The deployment names no role to run as, and at 2026.2 the event then ran with the role of the script that saved the record: the probe's own [execution role](probes.md#permissions). The User Event host reads that role's levels itself, and refuses the probe if they are not the declared ones.
- **A save with no request runs no probe.** The slot leaves a request in the scratch folder before it saves. The User Event host runs a probe only when the record's name belongs to a run whose request is there, for that event, from a Suitelet, and it takes each request once. Every other save of a scratch record goes through. This keeps ordinary saves apart, not writing probes: a Suitelet probe that writes such a request and saves the record itself does run the User Event probe it names, but only one with the same set of permissions as its own.
- **The deployment's audience** is the execution roles of the User Event probes and the runner's role. At 2026.2 all three events ran with this audience, and with `SUITELET` as the only execution context of the deployment. A probe that declares a permission had that level in the event, and one that does not had none.
- **It exists only when a project has such a probe.** SDF cannot delete a script, so once deployed it stays in the account: the next `deploy` without a User Event probe switches it off, and so does `cleanup`. `deploy` knows only of one that a `deploy` or `cleanup` from the same checkout sent (see [Deploy](deploy.md)). `cleanup` also looks in the account.

The User Event host loads only the probe that runs, once it knows that the save is that probe's own and that the role is right. A probe that cannot load fails alone, with `the probe could not be loaded`. It is loaded with `require`, which at 2026.2 answered before it returned, in an event as in a RESTlet and a Suitelet. If it ever does not, `run` says that the probe did not finish loading.
