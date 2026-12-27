/**
 * The helpers both script hosts (the Suitelet host and the RESTlet host) share,
 * deployed as their own file the way `./scratch` is: what a probe's result is
 * checked for (a Promise that was never awaited, a rejection), a script's usage
 * entry, and the levels an execution role really holds, read with
 * `getPermission` (a custom record's by the name NetSuite stores it under, found
 * through `N/url`). The runner is a separate script, so it keeps its own copy of
 * each helper it needs too, and a test fails if the copies drift apart.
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
   * undefined: the same check as the runner's (a copy: the two are deployed
   * as separate scripts, and a test fails if they drift apart), since a nested Promise always
   * serializes as `{}` and means a probe forgot to await. A path reads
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
  const lostAwait = (path) => {
    return `the result holds a Promise that was not awaited at ${path}`;
  };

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
   * does. A key that was not checked is skipped. The slot name comes from the request, so both hosts check the role
   * itself too: it must be the probe's execution role.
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

  return {
    findLostAwait,
    isThenable,
    levelRefusal,
    levelsFor,
    lostAwait,
    rejection,
    slotMismatch,
    thrown,
    usageEntry,
  };
});
