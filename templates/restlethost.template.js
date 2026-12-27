/**
 * The RESTlet host: runs one RESTlet probe that declares a permission, by name,
 * under the execution role of its permission set. The runner never calls it:
 * a Suitelet host slot does, with `N/https.requestRestlet`, after the runner
 * reached the slot with `requestSuitelet`. A RESTlet deployment cannot name a
 * role to run as, so it runs as the role of its caller, the slot's execution
 * role, and its audience is the execution roles of the sets its probes
 * declare.
 *
 * The slot tells it which slot forwarded the request, and it refuses a probe
 * whose set is not the set that slot runs as. The request's word is not
 * trusted: it also refuses to run unless the role it runs under holds each
 * permission of the probe's set at the declared level. It proves the role it runs under
 * by reporting `getPermission` for each key the probe declares (never
 * `roleId`), in every answer.
 *
 * It never runs code from the request: the probes below are the only code it
 * can run, generated from the probes folder into this file's dependency list
 * by `suitescript-verify deploy`. It refuses to run unless the account is a
 * sandbox, and checks the parameters again against each probe's declarations.
 *
 * A writing probe (`@writes`, or a level above VIEW) gets
 * `context.scratch = { recordType, folderId, prefix }` as the second argument
 * of `run` from the scratch area (`./scratch`, shared with the Suitelet host).
 *
 * The run itself, from checking the parameters to the scratch cleanup, is the
 * sequence every script shares (`./hostshared`). This file holds only the
 * RESTlet host's list of probes and its check of the slot.
 *
 * @NApiVersion 2.1
 * @NScriptType Restlet
 */
define(["N/runtime" /*PROBE_PATHS*/, "./scratch", "./hostshared"], (
  runtime /*PROBE_NAMES*/,
  scratch,
  shared,
) => {
  const { runProbe, slotMismatch } = shared;

  /** Each probe: its module, its parameters, the text of its permission set, the keys it declares and whether it writes. */
  const probes = new Map([
    /*PROBE_ENTRIES*/
  ]);
  /** Each slot a probe uses: its deployment id (lower case) and the text of the permission set it runs as. */
  const slots = new Map([
    /*SLOT_ENTRIES*/
  ]);

  return {
    post(body) {
      if (runtime.envType !== runtime.EnvType.SANDBOX) {
        return { error: "refused: the RESTlet host only runs in a sandbox" };
      }
      const name = body && typeof body.probe === "string" ? body.probe : "";
      const entry = probes.get(name);
      if (!entry) return { error: "unknown probe", known: [...probes.keys()] };
      const [, , set] = entry;
      const slot = String(body.slot === undefined ? "" : body.slot);
      if (slots.get(slot.toLowerCase()) !== set) {
        return slotMismatch();
      }
      return runProbe(name, entry, body.params, {
        answer: (answer) => answer,
        scratch,
        scriptType: "RESTlet",
      });
    },
  };
});
