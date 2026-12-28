/**
 * The User Event host: runs one User Event probe by name, in the event the
 * probe declares, when a Suitelet host slot saves a scratch record for it. It
 * is deployed on the scratch record type alone, and only when a project has
 * such a probe.
 *
 * The slot leaves its request in the run's scratch folder before it saves, and
 * this script leaves the answer beside it, so nothing passes through the
 * record. Any other save, load or delete of a scratch record runs no probe: the
 * record's name must be a run's own, that run's request must be there and name
 * this event, and the save must come from a Suitelet. Such a save goes through
 * untouched, so nothing here throws until a probe has run, and no probe's code
 * is loaded.
 *
 * The request holds a mark that the slot looks for in the answer. This script
 * replaces the request with the record's id before it loads the probe, so a
 * probe cannot read the mark, and an answer file that it writes itself is not taken for its result.
 *
 * Only the probe that runs is loaded, with `require`, so one that cannot load
 * fails alone. Its callback has to come before `require` returns, as it did in a
 * RESTlet and a Suitelet at 2026.2 (not seen in an event): if it has not, that
 * is what the slot is told.
 *
 * Its deployment names no role to run as, so it runs with the role of the slot
 * that saved (seen at 2026.2). It does not trust that: like the other hosts it
 * refuses to run the probe unless that role holds each permission of the
 * probe's set at the declared level.
 *
 * A probe that throws or rejects is reported, and then its error is thrown on,
 * so the save fails as it would for any User Event script.
 *
 * The run itself is the sequence every script shares (`./hostshared`), but the
 * slot opened the scratch area, and sweeps it and cleans it up.
 *
 * @NApiVersion 2.1
 * @NScriptType UserEventScript
 */
define(["N/runtime", "require", "./scratch", "./hostshared"], (
  runtime,
  require,
  scratch,
  shared,
) => {
  /** Each probe: its event, then its parameters, the text of its permission set, the keys of that set and whether it writes. */
  const probes = new Map([
    /*EVENT_ENTRIES*/
  ]);

  /** Loads a probe of the list above by name, and returns its module. Throws what stopped it. */
  const load = (name) => {
    let loaded;
    let failure = {
      message: "it did not finish loading within the event",
      name: "SSV_NOT_LOADED",
    };
    // A `define` function that throws goes to the last argument, and any other failure is thrown.
    require([`%%PROBES_FOLDER%%/${name}`], (module) => {
      loaded = { module };
    }, (e) => {
      failure = e;
    });
    if (!loaded) throw failure;
    return loaded.module;
  };

  /** The run this event belongs to, with its probe, or undefined for any save that is not a probe run's. */
  const runOf = (event, context) => {
    try {
      if (
        runtime.envType !== runtime.EnvType.SANDBOX ||
        String(runtime.executionContext) !== "SUITELET"
      ) {
        return undefined;
      }
      const name = context.newRecord.getValue({ fieldId: "name" });
      const area = scratch.join(String(name));
      if (!area) return undefined;
      const { request } = area;
      const entry = probes.get(request.probe);
      return entry?.[0] === event &&
        request.event === event &&
        request.type === String(context.type).toLowerCase()
        ? { area, entry, request }
        : undefined;
    } catch (_) {
      // The slot reports that no answer came back.
      return undefined;
    }
  };

  const handle = (event) => (context) => {
    const found = runOf(event, context);
    if (!found) return undefined;
    const { area, entry, request } = found;
    // The slot deletes the record by this id too: the probe may have renamed it.
    const answer = (body) =>
      area.answer({ ...body, recordId: context.newRecord.id });
    try {
      area.claim(context.newRecord.id);
    } catch (e) {
      return answer({
        error: `its request could not be taken: ${e?.name}: ${e?.message}`,
      });
    }
    let unloaded;
    /** Loaded only here, so after the role is checked. */
    const probe = {
      run: (...given) => {
        let module;
        try {
          module = load(request.probe);
        } catch (e) {
          unloaded = `${e?.name}: ${e?.message}`;
          return undefined;
        }
        return module.run(...given);
      },
    };
    const [, ...facts] = entry;
    return shared.runProbe(request.probe, [probe, ...facts], request.params, {
      answer,
      conclude: (result, run) => {
        if (unloaded) {
          return answer({
            error: `the probe could not be loaded: ${unloaded}`,
            permissions: run.levels,
            usage: run.usage,
          });
        }
        run.answerWith({
          executionContext: String(runtime.executionContext),
          returned: result,
        });
        if (run.failed) throw run.caught;
        return undefined;
      },
      context: () => ({ event: context }),
      scratch: { open: () => area },
      scriptType: "User Event",
    });
  };

  return {
    afterSubmit: handle("afterSubmit"),
    beforeLoad: handle("beforeLoad"),
    beforeSubmit: handle("beforeSubmit"),
  };
});
