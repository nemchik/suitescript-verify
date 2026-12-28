# User Event probes

A probe that declares `@scriptType UserEvent` runs in the **User Event host**, a User Event script on the [scratch record type](probes.md#the-scratch-area) and on nothing else. The package saves a scratch record, NetSuite runs the event, and the probe runs inside it. No business record is touched.

## Writing one

Name one event with `@event beforeLoad`, `@event beforeSubmit` or `@event afterSubmit`, and declare `@writes`: a record is saved to run the probe, so its role can write, and a person approves it at deploy like any [writing probe](deploy.md). Without either tag, `run` and `deploy` stop.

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

**A throw is reported and then thrown on,** so the save fails as it would for any User Event script. In a sandbox at 2026.2 the error reached the script that saved, with its name. The record did not exist after a throw in `beforeSubmit`, and did after one in `afterSubmit`. For `beforeLoad` it is the load that should fail (**unverified**), and so is that NetSuite waits for an event that returns a Promise. If it does not wait, `run` says that no answer came back.

The slot deletes the record, by its name and by its id, and the files of the run, whether or not the save failed.

## What a result does not show

**A save from another context can skip the event.** A User Event deployment lists the execution contexts it runs in, and a save from any other context skips it without an error. These probes run in one context, `SUITELET`, the only one their deployment lists, so a result says nothing about a save in the UI, a CSV import, a RESTlet or client-side `N/record`. Name the context when you write down a finding, and check the contexts on your own script's deployment before you rely on it.

The record is a custom record with one field, so a claim about a transaction or another standard record needs a script a person deploys. So does a claim about `delete`, `xedit`, `copy` or any other event type.

## How it is kept apart

- **One deployment, for every User Event probe,** because at 2026.2 NetSuite kept only one deployment of a User Event script for each record type. Its ids end in `_ue`.
- **It adds no permissions.** The deployment names no role to run as, and at 2026.2 the event then ran with the role of the script that saved the record: the probe's own [execution role](probes.md#permissions). The User Event host reads that role's levels itself, and refuses the probe if they are not the declared ones.
- **Only a probe run runs a probe.** The slot leaves a request in the scratch folder before it saves. The User Event host runs a probe only when the record's name belongs to a run whose request is there, for that event, from a Suitelet. Every other save of a scratch record goes through.
- **The deployment's audience** is the execution roles of the User Event probes and the runner's role. That this audience lets the event run is **unverified**.
- **It exists only when a project has such a probe.** SDF cannot delete a script, so once deployed it stays in the account: the next `deploy` without a User Event probe switches it off, and so does `cleanup`. `deploy` knows of it from `applied-roles.json` (see [Deploy](deploy.md)), and `cleanup` also looks in the account.

A User Event probe that cannot load makes every save and delete of a scratch record from a Suitelet fail, also for other probes, because the User Event host loads all its probes at once (**unverified**). Keep code at module scope rare.
