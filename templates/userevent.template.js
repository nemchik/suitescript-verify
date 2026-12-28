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
 * untouched, so nothing here throws until a probe has run.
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
define(["N/runtime" /*PROBE_PATHS*/, "./scratch", "./hostshared"], (
  runtime /*PROBE_NAMES*/,
  scratch,
  shared,
) => {
  /** Each probe: its module, its parameters, the text of its permission set, the keys of that set, whether it writes and its event. */
  const probes = new Map([
    /*PROBE_ENTRIES*/
  ]);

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
      return entry?.[5] === event &&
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
    return shared.runProbe(request.probe, entry, request.params, {
      // The slot deletes the record by this id too: the probe may have renamed it.
      answer: (body) =>
        area.answer({ ...body, recordId: context.newRecord.id }),
      conclude: (result, run) => {
        run.answerWith({
          executionContext: String(runtime.executionContext),
          returned: result,
        });
        if (run.failed) throw run.caught;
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
