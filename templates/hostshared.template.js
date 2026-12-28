/**
 * The run sequence, written once: how the runner, the Suitelet host, the
 * RESTlet host and the User Event host each check a probe's parameters and the role's levels, open the
 * scratch area, run the probe, await it, read its units, clean up and report
 * (`runProbe`). A script adds only its own context and how it answers. The
 * helpers around it are here too, such as what a throw and a rejection report.
 * Like the runner, it never cuts a text short.
 *
 * It is one deployed file that all four load, the way the hosts load
 * `./scratch`. It takes only `N/runtime` and `N/url`, which only read, and
 * never `./scratch` itself: a script that runs writing probes hands that in,
 * so the runner still loads no record, file or search module.
 *
 * @NApiVersion 2.1
 */
define(["N/runtime", "N/url"], (runtime, url) => {
  /** Whether a value is a thenable (has a `then` method), such as a Promise; a throwing getter is not one. */
  const isThenable = (value) => {
    if (value === null) return false;
    if (typeof value !== "object" && typeof value !== "function") return false;
    try {
      return typeof value.then === "function";
    } catch (_) {
      return false;
    }
  };

  /**
   * The path to the first Promise (any thenable) nested in a result, or
   * undefined. A nested Promise always serializes as `{}`, so it is never a
   * meaningful value: it means a probe forgot to await. The result itself is
   * not checked, since the caller has awaited it. A path reads
   * `page.items[1].cursor`; a cycle is visited once.
   */
  const findLostAwait = (value, path = "", seen = new Set()) => {
    if (value === null || typeof value !== "object" || seen.has(value)) {
      return undefined;
    }
    seen.add(value);
    for (const key of Object.keys(value)) {
      let child;
      try {
        child = value[key];
      } catch (_) {
        continue;
      }
      const at = Array.isArray(value)
        ? `${path}[${key}]`
        : path
          ? `${path}.${key}`
          : key;
      if (isThenable(child)) return at;
      const found = findLostAwait(child, at, seen);
      if (found !== undefined) return found;
    }
    return undefined;
  };

  /**
   * `<name>: <message>` for an error, else the value's kind and value:
   * `string "no"`, `object {"code":7}`, `null`. A NetSuite error is not an
   * Error, so anything with both a name and a message, at least one of them a
   * string, is an error too.
   */
  const describe = (e) => {
    if (e === null || e === undefined) return String(e);
    const held = Object(e);
    if (
      e instanceof Error ||
      ("name" in held &&
        "message" in held &&
        (typeof e.name === "string" || typeof e.message === "string"))
    ) {
      return `${e.name}: ${e.message}`;
    }
    const kind = Array.isArray(e) ? "array" : typeof e;
    return `${kind} ${["array", "object", "string"].includes(kind) ? JSON.stringify(e) : String(e)}`;
  };
  /** What a throw reports: `THROWS: ` and what was thrown. */
  const thrown = (e) => {
    try {
      return `THROWS: ${describe(e)}`;
    } catch (_) {
      return `THROWS: ${typeof e} (a value that cannot be shown)`;
    }
  };
  /** What a rejection reports: `REJECTS: ` and what a throw would report, but a string or other primitive as its plain text, as saved expected outputs hold it. */
  const rejection = (e) => {
    try {
      return `REJECTS: ${typeof e === "object" ? describe(e) : String(e)}`;
    } catch (_) {
      return `REJECTS: ${typeof e} (a value that cannot be shown)`;
    }
  };
  /** A script's usage entry. `exceeded: true` is added when the caught error's `name` is SSS_USAGE_LIMIT_EXCEEDED (never parsed from text: a NetSuite error is not an Error) or the after reading is 0. */
  const usageEntry = (before, after, caught) => {
    let hit = false;
    try {
      hit =
        caught !== null &&
        typeof caught === "object" &&
        caught.name === "SSS_USAGE_LIMIT_EXCEEDED";
    } catch (_) {
      hit = false;
    }
    return hit || after === 0
      ? { after, before, exceeded: true }
      : { after, before };
  };
  /** A script's reading `{ before, after }` of another's units as finite numbers (and `exceeded` only when exactly true), or undefined: a malformed one is dropped, never trusted. */
  const reading = (value) =>
    value &&
    typeof value === "object" &&
    Number.isFinite(value.before) &&
    Number.isFinite(value.after)
      ? {
          after: value.after,
          before: value.before,
          ...(value.exceeded === true ? { exceeded: true } : {}),
        }
      : undefined;

  /** The level the running role holds of a permission, by its name in `runtime.Permission`; a key it cannot read is reported, never thrown. */
  const heldLevel = (user, name) => {
    try {
      const held = user.getPermission({ name });
      const level = Object.keys(runtime.Permission).find(
        (key) => runtime.Permission[key] === held,
      );
      return level === undefined ? String(held) : level;
    } catch (e) {
      const { message, name: kind } = e || {};
      return `UNREADABLE: ${kind}: ${message}`;
    }
  };
  /**
   * The name `getPermission` knows a key by, or undefined when it cannot be
   * found. A standard key is its own name. NetSuite stores a custom record's
   * permission under the record type's internal id and reads it only as
   * `LIST_CUSTRECORDENTRY<internal id>`: the script id gives NONE without
   * throwing. The internal id is in the record URL `N/url` resolves for the
   * script id, which needs no permission.
   */
  const permissionName = (key) => {
    if (!key.toLowerCase().startsWith("customrecord")) return key;
    try {
      const found = /[?&]rectype=(\d+)/.exec(
        String(url.resolveRecord({ recordType: key })),
      );
      return found ? `LIST_CUSTRECORDENTRY${found[1]}` : undefined;
    } catch (_) {
      return undefined;
    }
  };
  /** What a level reads when its permission's name could not be found: the key is left out of the check. */
  const NOT_CHECKED = "NOT CHECKED: ";
  /** The execution role's levels for the keys a probe's set holds, under the keys' own names: what the role really holds, read with getPermission. */
  const levelsFor = (keys) => {
    const levels = {};
    let user;
    try {
      user = runtime.getCurrentUser();
    } catch (_) {
      user = undefined;
    }
    for (const key of keys) {
      const name = permissionName(key);
      if (name === undefined) {
        levels[key] =
          `${NOT_CHECKED}the record type's internal id could not be found`;
      } else {
        levels[key] = user
          ? heldLevel(user, name)
          : "UNREADABLE: the current user is not available";
      }
    }
    return levels;
  };

  /** The refusal both hosts give when a probe's set of permissions is not the one its slot holds. */
  const slotMismatch = () => ({
    error:
      "refused: the probe's set of permissions does not match the slot it was reached through",
  });
  /**
   * The refusal for a role that does not hold each permission of the probe's
   * set (`KEY:LEVEL,...`) at exactly the declared level, or undefined when it
   * does. A key that was not checked is skipped. The slot name comes from the
   * request, so the role itself is checked too: it must be the probe's
   * execution role.
   */
  const levelRefusal = (set, levels) => {
    const lacking = set
      .split(",")
      .filter(Boolean)
      .map((entry) => entry.split(":"))
      .find(
        ([key, level]) =>
          !String(levels[key]).startsWith(NOT_CHECKED) && levels[key] !== level,
      );
    if (lacking === undefined) return undefined;
    return {
      error: `refused: the role this host runs under does not hold ${lacking[0]} at ${lacking[1]} (it reads ${levels[lacking[0]]}), so it is not the probe's execution role`,
      permissions: levels,
    };
  };

  /** The declared parameters from what was sent, or an error naming what was `expected`. Parameters are data, never evaluated. */
  const checkParams = (sent, declared, expected = "an object") => {
    const given = sent === undefined ? {} : sent;
    if (!given || typeof given !== "object" || Array.isArray(given)) {
      return { error: `invalid params: expected ${expected}` };
    }
    const params = {};
    for (const key of Object.keys(given)) {
      if (!declared.some((param) => param.name === key)) {
        return { error: `undeclared param: ${key}` };
      }
    }
    for (const { name: key, pattern } of declared) {
      const value = given[key];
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

  /**
   * Runs one probe and answers. `entry` is the probe's line in the script's
   * table: its module and its declared parameters, then in a script host the
   * text of its permission set, the keys of that set and whether it writes.
   * `sent` is the parameters as the request gave them. The script adds, in
   * `script`:
   * - `answer(body)`: answers with `{ error }` or the probe's result;
   * - `scriptType`: what the result names;
   * - `scratch`: the scratch area's module, when it runs writing probes;
   * - `context(params)`: its own part of the probe's context;
   * - `settled()`: called once the probe has settled, before its result is
   *   read;
   * - `conclude(result, run)`: answers for a settled probe when a result alone
   *   does not decide the answer. `run` holds `failed` (it threw or
   *   rejected), `caught` (what it threw or rejected with), `levels`, `report` (the scratch report as an answer carries
   *   it), `usage` and `answerWith(result)`, the answer without `conclude`;
   * - `expected`: what a refusal calls the parameters;
   * - `noRole: true`: only for the runner, whose probes declare no
   *   permission. Without it the role's levels are always checked.
   *
   * A synchronous probe is answered synchronously. For one that returns a
   * thenable this returns a Promise, which rejects only if reporting on the
   * settled probe fails.
   */
  const runProbe = (name, entry, sent, script) => {
    const { answer } = script;
    const [probe, declared, set, keys, writes] = entry;
    const { error, params } = checkParams(sent, declared, script.expected);
    if (error) return answer({ error });
    const levels = script.noRole ? undefined : levelsFor(keys);
    const refusal = levels && levelRefusal(set, levels);
    if (refusal) return answer(refusal);
    let area;
    let sweep;
    if (writes) {
      try {
        area = script.scratch.open();
        sweep = area.sweep();
      } catch (e) {
        return answer({
          error: `the scratch area is not available: ${e?.name}: ${e?.message}`,
        });
      }
    }
    const own = script.context ? script.context(params) : undefined;
    const context = area ? { ...own, scratch: area.context } : own;
    // Usage is information only: this script's units just before the probe's
    // run() and just after it (once a returned Promise settles). Reads cost nothing.
    const before = runtime.getCurrentScript().getRemainingUsage();
    const settle = (result, failed, caught) => {
      let lostAt;
      let usage;
      let report;
      try {
        if (script.settled) script.settled();
        // Before the units and the cleanup, since it reads the result's getters: what one spends or saves still counts and is still cleaned up.
        try {
          const at = findLostAwait(result);
          lostAt = () => at;
        } catch (e) {
          // A result whose keys cannot be listed. It fails only an answer that would hold it.
          lostAt = () => {
            throw e;
          };
        }
        usage = usageEntry(
          before,
          runtime.getCurrentScript().getRemainingUsage(),
          caught,
        );
      } finally {
        // Whatever happens, even a throw above, the run's scratch items go now: the probe has settled.
        report = area ? { scratch: { cleanup: area.cleanup(), sweep } } : {};
      }
      const answerWith = (value) => {
        const lost = lostAt();
        if (lost !== undefined) {
          return answer({
            error: `the result holds a Promise that was not awaited at ${lost}`,
            ...report,
            usage,
          });
        }
        return answer({
          ...(levels ? { permissions: levels } : {}),
          probe: name,
          result: value,
          ...report,
          scriptType: script.scriptType,
          usage,
          version: String(runtime.version),
        });
      };
      return script.conclude
        ? script.conclude(result, {
            answerWith,
            caught,
            failed,
            levels,
            report,
            usage,
          })
        : answerWith(result);
    };
    let result;
    try {
      // A probe with no context gets one argument.
      result = context ? probe.run(params, context) : probe.run(params);
    } catch (e) {
      return settle(thrown(e), true, e);
    }
    if (!isThenable(result)) return settle(result, false);
    return Promise.resolve(result).then(
      (value) => settle(value, false),
      (e) => settle(rejection(e), true, e),
    );
  };

  // Frozen: a probe that loads this file gets the same object as the scripts, and could replace a check or the cleanup for them.
  return Object.freeze({
    checkParams,
    isThenable,
    levelsFor,
    reading,
    runProbe,
    slotMismatch,
    thrown,
    usageEntry,
  });
});
