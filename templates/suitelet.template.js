/**
 * The Suitelet host: runs one Suitelet probe by name when the suitescript-verify
 * runner asks. Its deployments are never available without login and are
 * limited to the runner's role, and the runner calls them from inside the
 * account with `N/https.requestSuitelet`.
 *
 * Each deployment is a slot that runs as an execution role holding exactly one
 * set of permissions, and a probe runs only through the slot of its own set:
 * the host knows its slot by `runtime.getCurrentScript().deploymentId` (never
 * by `getCurrentUser().roleId`, which names the caller's role inside a slot
 * that runs as another) and refuses a probe whose set is not the slot's. It
 * proves the role it runs under by reporting `getPermission` for each key the
 * probe declares, in every answer.
 *
 * It never runs code from the request: the probes below are the only code it
 * can run, generated from the probes folder into this file's dependency list
 * by `suitescript-verify deploy`. It refuses to run unless the account is a
 * sandbox, and checks the parameters again against each probe's declarations.
 * A request with `selfCheck` (never a probe name) asks for its self-check,
 * which only reads. A request with `emptyScratch` (also never a probe name)
 * deletes every scratch record and file, and only in the slot whose role holds
 * just the scratch permissions; it is cleanup's reserved emptying action.
 *
 * A writing probe also gets `context.scratch = { recordType, folderId, prefix }`
 * from the scratch area (`./scratch`, shared with the RESTlet host): the
 * sequence every script runs a probe through (`./hostshared`) sweeps old
 * scratch items before the run and, once the probe has settled (returned,
 * thrown or rejected), deletes every scratch record and file named with the
 * run's prefix, before the host answers, and reports both in `scratch`.
 *
 * A User Event probe is not run here either: the host saves a scratch record,
 * the User Event host runs the probe in the event and leaves its answer in the
 * scratch folder, and this host reports it and deletes what the run left.
 *
 * A probe gets `run(params, context)`: a request view of only the method and
 * its declared parameters, and a response that records every call and replays
 * nothing until the probe returns. The host then answers in one mode, named by
 * the X-SSV-Mode header, which a probe cannot set (nor any X-SSV- header):
 * - `wrapped`: the probe made no response calls (or threw), and its returned
 *   value (or `THROWS: …`) is written as JSON;
 * - `own`: the probe made response calls and returned nothing, and they are
 *   replayed in order, with its headers also listed in X-SSV-Headers; a replayed call that fails switches the marker back to
 *   `wrapped` and writes `THROWS: …`;
 * - both is refused, as wrapped JSON.
 *
 * A probe whose `run()` returns a thenable is awaited, and judged once it
 * settles by the same rules: a rejection is `REJECTS: <name>: <message>` with
 * the recorded calls discarded. The recorder is sealed at settle, so a stray
 * call a continuation makes later is ignored. The host catches the rejection
 * itself, because at 2026.2 an uncaught one from a Suitelet's own `onRequest`
 * gave HTTP 500 and only `UNEXPECTED_ERROR` in the execution log, without the
 * error's name.
 *
 * @NApiVersion 2.1
 * @NScriptType Suitelet
 */
define(["N/runtime", "N/https" /*PROBE_PATHS*/, "./scratch", "./hostshared"], (
  runtime,
  https /*PROBE_NAMES*/,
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
  /** Each RESTlet probe that declares a permission: its parameters and the text of its permission set. Its code is in the RESTlet host, never here. */
  const restletProbes = new Map(
    [
      /*RESTLET_ENTRIES*/
    ].map(([slug, params, set]) => [slug, [params, set]]),
  );
  /** Each User Event probe: its parameters, the text of its permission set, the keys of that set and its event. Its code is in the User Event host, never here. */
  const eventProbes = new Map([
    /*EVENT_ENTRIES*/
  ]);
  /** The RESTlet host these probes are forwarded to. */
  const restletHost = {
    deploymentId: "%%RESTLET_DEPLOY_ID%%",
    scriptId: "%%RESTLET_SCRIPT_ID%%",
  };
  /** The text of the set that holds only the scratch permissions: the one slot that may empty the scratch area (cleanup's reserved action). */
  const SCRATCH_SET = "%%SCRATCH_SET%%";
  const MARKER = "X-SSV-Mode";
  /**
   * The host's report of the probe's own headers, for an `own` answer: the
   * runner's `ClientResponse.headers` keeps one value per name (the first), so
   * a second `addHeader` value or a probe's `Set-Cookie` behind the platform's
   * session cookie never reaches it otherwise.
   */
  const HEADERS = "X-SSV-Headers";
  /** The host's reading of its own remaining units, for an `own` answer: `{ before, after }` as JSON. */
  const USAGE = "X-SSV-Usage";
  /** The execution role's levels for the probe's declared keys, for an `own` answer: `{ key: level }` as JSON. */
  const PERMISSIONS = "X-SSV-Permissions";
  /** The scratch area's sweep and cleanup, for an `own` answer: `{ cleanup, sweep }` as JSON. */
  const SCRATCH = "X-SSV-Scratch";
  /** Every `X-SSV-` header is the host's; a probe cannot set one. */
  const RESERVED = /^x-ssv-/i;

  const answer = (response, body) => {
    response.setHeader({ name: MARKER, value: "wrapped" });
    response.setHeader({ name: "Content-Type", value: "application/json" });
    response.write({ output: JSON.stringify(body) });
  };

  /** What a refusal calls the parameters, which reach this host as JSON text. */
  const PARAMS = "a JSON object";
  /** The parameters from the JSON the runner sent: undefined for none, null for text that is not JSON. */
  const readParams = (text) => {
    if (text === undefined || text === "") return undefined;
    try {
      return JSON.parse(text);
    } catch (_) {
      return null;
    }
  };

  const headerName = (options) =>
    String(options && options.name !== undefined ? options.name : "").trim();

  /**
   * A response that records every write, page, file and header call for
   * replay, and answers header reads from what it recorded. It refuses every
   * X-SSV- header, so a probe cannot choose how the runner reads its answer,
   * and refuses a redirect: `requestSuitelet` follows it, so the runner would
   * see the page it leads to (often the login page), never the redirect. Once
   * sealed, it ignores every call, so nothing lands while the host replays.
   */
  const recorder = () => {
    const calls = [];
    const headers = {};
    let sealed = false;
    const record = (method) => (options) => {
      if (sealed) return;
      calls.push([method, options]);
    };
    const header = (method, replace) => (options) => {
      if (sealed) return;
      const name = headerName(options);
      if (RESERVED.test(name)) {
        const e = new Error(
          `the probe cannot set ${name}: X-SSV- headers (${MARKER}, ${HEADERS}, ${USAGE}, ${PERMISSIONS}, ${SCRATCH}) are the host's`,
        );
        e.name = "SSV_RESERVED_HEADER";
        throw e;
      }
      const value = options.value;
      const key =
        Object.keys(headers).find(
          (known) => known.toLowerCase() === name.toLowerCase(),
        ) || name;
      if (replace || headers[key] === undefined) {
        headers[key] = value;
      } else {
        headers[key] = [].concat(headers[key], value);
      }
      calls.push([method, options]);
    };
    const response = Object.freeze({
      addHeader: header("addHeader", false),
      getHeader: (options) => {
        const name = headerName(options).toLowerCase();
        const key = Object.keys(headers).find((k) => k.toLowerCase() === name);
        return key === undefined ? null : headers[key];
      },
      get headers() {
        return { ...headers };
      },
      renderPdf: record("renderPdf"),
      sendRedirect: () => {
        const e = new Error(
          "a Suitelet probe cannot redirect: requestSuitelet follows redirects, so the runner never sees one",
        );
        e.name = "SSV_REDIRECT_REFUSED";
        throw e;
      },
      setCdnCacheable: record("setCdnCacheable"),
      setHeader: header("setHeader", true),
      write: record("write"),
      writeFile: record("writeFile"),
      writeLine: record("writeLine"),
      writePage: record("writePage"),
    });
    /** The recorded headers as the response ends up with them, in order: `{ name, value }` per value. */
    const list = () =>
      Object.keys(headers).flatMap((name) =>
        [].concat(headers[name]).map((value) => ({
          name,
          value: String(value),
        })),
      );
    /** Ends recording: a call made after this (a stray continuation) is ignored. */
    const seal = () => {
      sealed = true;
    };
    return { calls, headers: list, response, seal };
  };

  const {
    checkParams,
    isThenable,
    reading,
    runProbe,
    slotMismatch,
    thrown,
    usageEntry,
  } = shared;
  /** The deployment this request reached, lower case, as `runtime.getCurrentScript().deploymentId` names it. */
  const currentSlot = () => {
    try {
      return String(runtime.getCurrentScript().deploymentId).toLowerCase();
    } catch (_) {
      return "";
    }
  };

  /**
   * Forwards a RESTlet probe to the RESTlet host with `requestRestlet`, naming
   * this slot, and answers with what the host reported: this slot's units
   * around the call as `usage`, the RESTlet host's own as `restletUsage`, and
   * its scratch report as `scratch`.
   * A failed or unexpected answer is reported, never thrown.
   */
  const forward = (response, name, params, slot) => {
    const before = runtime.getCurrentScript().getRemainingUsage();
    const used = (caught) =>
      usageEntry(
        before,
        runtime.getCurrentScript().getRemainingUsage(),
        caught,
      );
    let reply;
    try {
      reply = https.requestRestlet({
        body: JSON.stringify({ params, probe: name, slot }),
        deploymentId: restletHost.deploymentId,
        headers: { "Content-Type": "application/json" },
        method: "POST",
        scriptId: restletHost.scriptId,
      });
    } catch (e) {
      const { message, name: kind } = e || {};
      return answer(response, {
        error: `the RESTlet host call failed: ${kind}: ${message}`,
        usage: used(e),
      });
    }
    const usage = used();
    const status = reply ? reply.code : undefined;
    const text = reply && reply.body !== undefined ? String(reply.body) : "";
    let sent;
    try {
      sent = JSON.parse(text);
    } catch (_) {
      sent = undefined;
    }
    if (status !== 200 || !sent || typeof sent !== "object") {
      return answer(response, {
        error: `the RESTlet host answered HTTP ${status}: ${text}`,
        usage,
      });
    }
    const restletUsage = reading(sent.usage);
    if (sent.error) {
      return answer(response, {
        error: `the RESTlet host refused: ${sent.error}`,
        ...(sent.permissions ? { permissions: sent.permissions } : {}),
        ...(restletUsage ? { restletUsage } : {}),
        ...(sent.scratch ? { scratch: sent.scratch } : {}),
        usage,
      });
    }
    return answer(response, {
      permissions: sent.permissions,
      probe: name,
      result: sent.result,
      ...(restletUsage ? { restletUsage } : {}),
      ...(sent.scratch ? { scratch: sent.scratch } : {}),
      scriptType: "RESTlet",
      usage,
      version: String(runtime.version),
    });
  };

  /**
   * Saves a scratch record so that the User Event host runs the probe, and
   * returns what each step did beside the host's `answer`. A throw in
   * `afterSubmit` leaves the record there: the scratch cleanup deletes it.
   */
  const trigger = (area, probe, event, params) => {
    const loads = event === "beforeLoad";
    area.request({ event, params, probe, type: loads ? "edit" : "create" });
    const steps = {};
    const step = (name, done, work) => {
      try {
        const made = work();
        steps[name] = done;
        return made;
      } catch (e) {
        steps[name] = thrown(e);
        return undefined;
      }
    };
    const id = step("save", "saved", area.saveRecord);
    if (loads && id !== undefined) {
      step("load", "loaded", () => area.loadRecord(id));
    }
    return { answer: area.answer(), steps };
  };

  /**
   * Runs a User Event probe through the shared sequence, with the save in the
   * probe's place: this host opens the scratch area, checks the role, and
   * cleans up whatever the save did. The result holds what the probe returned
   * and how the save ended. The event script's own units go in `eventUsage`.
   */
  const runEvent = (response, name, [declared, set, keys, event], sent) => {
    let area;
    const probe = { run: (params) => trigger(area, name, event, params) };
    return runProbe(name, [probe, declared, set, keys, true], sent, {
      answer: (body) => answer(response, body),
      conclude: (ran, run) => {
        const refuse = (error, more) =>
          answer(response, { error, ...more, ...run.report, usage: run.usage });
        if (run.failed) {
          return refuse(`the scratch record could not be saved: ${ran}`);
        }
        const { answer: got, steps } = ran;
        const told = Object.keys(steps)
          .map((step) => `${step}: ${steps[step]}`)
          .join("; ");
        if (!got || typeof got !== "object") {
          return refuse(
            `the User Event host gave no answer, so ${event} did not run the probe or could not report it (${told})`,
          );
        }
        const eventUsage = reading(got.usage);
        const own = {
          ...(got.permissions ? { permissions: got.permissions } : {}),
          ...(eventUsage ? { eventUsage } : {}),
        };
        if (got.error) {
          return refuse(`the User Event host refused: ${got.error}`, own);
        }
        return answer(response, {
          ...own,
          probe: name,
          result: { event, ...got.result, ...steps },
          ...run.report,
          scriptType: "User Event",
          usage: run.usage,
          version: String(runtime.version),
        });
      },
      expected: PARAMS,
      scratch: {
        open: () => {
          area = scratch.open();
          return area;
        },
      },
      scriptType: "User Event",
    });
  };

  /** Answers with the probe's own response: the host's headers about the run, then the recorded calls, replayed in order. */
  const answerOwn = (response, recorded, run) => {
    response.setHeader({ name: MARKER, value: "own" });
    response.setHeader({ name: USAGE, value: JSON.stringify(run.usage) });
    if (run.report.scratch) {
      response.setHeader({
        name: SCRATCH,
        value: JSON.stringify(run.report.scratch),
      });
    }
    response.setHeader({
      name: PERMISSIONS,
      value: JSON.stringify(run.levels),
    });
    try {
      // JSON with every non-ASCII character escaped, so it is a valid header value.
      response.setHeader({
        name: HEADERS,
        value: JSON.stringify(recorded.headers()).replace(
          /[\u007f-\uffff]/g,
          (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
        ),
      });
    } catch (_) {
      // The runner falls back to the platform's headers alone.
    }
    try {
      for (const [method, options] of recorded.calls) {
        response[method](options);
      }
    } catch (e) {
      // A replayed call the real response refuses ends the replay. The host
      // cannot take back what it already wrote, so it switches the marker to
      // `wrapped` and appends the `THROWS` answer: with nothing written yet
      // the runner reads a clean THROWS result, and after a write it reads
      // the partial output plus the answer as a body that is not JSON, which
      // it reports as an error, never as `own` output. The platform still
      // takes a header set after a write (confirmed in a sandbox).
      run.answerWith(thrown(e));
    }
  };

  /** What the deploy baked in: the package version, the build fingerprint (shared with the runner) and this host's probes. */
  const deployment = {
    build: "%%BUILD%%",
    packageVersion: "%%PACKAGE_VERSION%%",
    probes: "%%PROBES%%".split(",").filter(Boolean),
  };

  return {
    onRequest({ request, response }) {
      if (request.parameters?.selfCheck !== undefined) {
        const sandbox = runtime.envType === runtime.EnvType.SANDBOX;
        return answer(response, {
          selfCheck: sandbox ? { ...deployment, sandbox } : { sandbox },
        });
      }
      if (runtime.envType !== runtime.EnvType.SANDBOX) {
        return answer(response, {
          error: "refused: the Suitelet host only runs in a sandbox",
        });
      }
      const sent = request.parameters || {};
      if (sent.emptyScratch !== undefined) {
        if (slots.get(currentSlot()) !== SCRATCH_SET) {
          return answer(response, {
            error:
              "refused: only the slot of the scratch-only set empties the scratch area",
          });
        }
        try {
          return answer(response, { emptyScratch: scratch.open().empty() });
        } catch (e) {
          return answer(response, {
            error: `the scratch area is not available: ${e?.name}: ${e?.message}`,
          });
        }
      }
      const name = typeof sent.probe === "string" ? sent.probe : "";
      const forwarded = restletProbes.get(name);
      if (forwarded) {
        const [declared, set] = forwarded;
        const slot = currentSlot();
        if (slots.get(slot) !== set) {
          return answer(response, slotMismatch());
        }
        const checked = checkParams(readParams(sent.params), declared, PARAMS);
        if (checked.error) return answer(response, { error: checked.error });
        return forward(response, name, checked.params, slot);
      }
      const evented = eventProbes.get(name);
      if (evented) {
        if (slots.get(currentSlot()) !== evented[1]) {
          return answer(response, slotMismatch());
        }
        return runEvent(response, name, evented, readParams(sent.params));
      }
      const entry = probes.get(name);
      if (!entry) {
        return answer(response, {
          error: "unknown probe",
          known: [...probes.keys()],
        });
      }
      const [, , set] = entry;
      if (slots.get(currentSlot()) !== set) {
        return answer(response, slotMismatch());
      }
      const recorded = recorder();
      const answered = runProbe(name, entry, readParams(sent.params), {
        answer: (body) => answer(response, body),
        conclude: (result, run) => {
          if (run.failed) recorded.calls.length = 0;
          if (recorded.calls.length === 0) return run.answerWith(result);
          if (result === undefined) return answerOwn(response, recorded, run);
          return answer(response, {
            error:
              "the probe both wrote a response and returned a value; a Suitelet probe does one or the other",
            ...run.report,
            usage: run.usage,
          });
        },
        context: (params) => ({
          request: Object.freeze({
            method: request.method,
            parameters: Object.freeze({ ...params }),
          }),
          response: recorded.response,
        }),
        expected: PARAMS,
        scratch,
        scriptType: "Suitelet",
        settled: recorded.seal,
      });
      if (!isThenable(answered)) return answered;
      return answered.catch((e) => {
        // Answering failed (a result that cannot be serialized, say). Never
        // let it reject: that is an HTTP 500 page the runner cannot read.
        try {
          answer(response, {
            error: `the host could not answer after the probe settled: ${e?.name}: ${e?.message}`,
          });
        } catch (_) {
          // Nothing more can be written.
        }
      });
    },
  };
});
