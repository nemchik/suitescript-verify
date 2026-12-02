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
 * of `run` from the scratch area (`./scratch`, shared with the Suitelet host):
 * the host sweeps old scratch items before the run and, once the probe has
 * settled (returned, thrown or rejected), deletes every scratch record and file
 * named with the run's prefix, before it answers, and reports both in `scratch`.
 *
 * @NApiVersion 2.1
 * @NScriptType Restlet
 */
define(["N/runtime" /*PROBE_PATHS*/, "./scratch", "./hostshared"], (
  runtime /*PROBE_NAMES*/,
  scratch,
  shared,
) => {
  /** Each probe: its module, its parameters, the text of its permission set, the keys it declares and whether it writes. */
  const probes = new Map([
    /*PROBE_ENTRIES*/
  ]);
  /** Each slot a probe uses: its deployment id (lower case) and the text of the permission set it runs as. */
  const slots = new Map([
    /*SLOT_ENTRIES*/
  ]);

  /** The declared parameters from the body, or an error. Parameters are data, never evaluated. */
  const checkParams = (body, declared) => {
    const sent = body.params === undefined ? {} : body.params;
    if (!sent || typeof sent !== "object" || Array.isArray(sent)) {
      return { error: "invalid params: expected an object" };
    }
    const params = {};
    for (const key of Object.keys(sent)) {
      if (!declared.some((param) => param.name === key)) {
        return { error: `undeclared param: ${key}` };
      }
    }
    for (const { name: key, pattern } of declared) {
      const value = sent[key];
      if (typeof value !== "string") {
        return { error: `missing or non-string param: ${key}` };
      }
      if (!new RegExp(`^(?:${pattern})$`, "u").test(value)) {
        return { error: `param does not match its pattern: ${key}` };
      }
      params[key] = value;
    }
    return { params };
  };

  // Shared with the other host: `./hostshared`.
  const {
    findLostAwait,
    isThenable,
    levelsFor,
    lostAwait,
    rejection,
    usageEntry,
  } = shared;

  return {
    post(body) {
      if (runtime.envType !== runtime.EnvType.SANDBOX) {
        return { error: "refused: the RESTlet host only runs in a sandbox" };
      }
      const name = body && typeof body.probe === "string" ? body.probe : "";
      const entry = probes.get(name);
      if (!entry) return { error: "unknown probe", known: [...probes.keys()] };
      const [probe, declared, set, keys, writing] = entry;
      const slot = String(body.slot === undefined ? "" : body.slot);
      if (slots.get(slot.toLowerCase()) !== set) {
        return {
          error:
            "refused: the probe's set of permissions does not match the slot it was reached through",
        };
      }
      const checked = checkParams(body, declared);
      if (checked.error) return { error: checked.error };
      // The slot name comes from the request, so the role itself is checked
      // too: it must hold each permission of the set at the level it declares.
      const levels = levelsFor(keys);
      const lacking = set
        .split(",")
        .filter(Boolean)
        .map((entry) => entry.split(":"))
        .find(([key, level]) => levels[key] !== level);
      if (lacking !== undefined) {
        return {
          error: `refused: the role this host runs under does not hold ${lacking[0]} at ${lacking[1]}, so it is not the probe's execution role`,
          permissions: levels,
        };
      }
      let area;
      let swept;
      if (writing) {
        try {
          area = scratch.open();
          swept = area.sweep();
        } catch (e) {
          return {
            error: `the scratch area is not available: ${e?.name}: ${e?.message}`,
          };
        }
      }
      // Usage is information only: this script's units just before the
      // probe's run() and just after it (once a returned Promise settles).
      const before = runtime.getCurrentScript().getRemainingUsage();
      const answer = (result, caught) => {
        let lost;
        let usage;
        let report;
        try {
          lost = findLostAwait(result);
          usage = usageEntry(
            before,
            runtime.getCurrentScript().getRemainingUsage(),
            caught,
          );
        } finally {
          // Whatever happens, even a throw above, the run's scratch items go now: the probe has settled.
          report = area
            ? { scratch: { cleanup: area.cleanup(), sweep: swept } }
            : {};
        }
        if (lost !== undefined) {
          return { error: lostAwait(lost), ...report, usage };
        }
        return {
          permissions: levels,
          probe: name,
          result,
          ...report,
          scriptType: "RESTlet",
          usage,
          version: String(runtime.version),
        };
      };
      let result;
      try {
        result = area
          ? probe.run(checked.params, { scratch: area.context })
          : probe.run(checked.params);
      } catch (e) {
        return answer(`THROWS: ${e.name}: ${e.message}`, e);
      }
      // Only a probe that returns a thenable gets a promise back: a synchronous
      // probe keeps its synchronous answer.
      if (!isThenable(result)) return answer(result);
      return Promise.resolve(result).then(answer, (e) =>
        answer(rejection(e), e),
      );
    },
  };
});
