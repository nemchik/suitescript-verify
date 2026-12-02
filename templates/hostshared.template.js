/**
 * The helpers both script hosts (the Suitelet host and the RESTlet host) share,
 * deployed as their own file the way `./scratch` is: what a probe's result is
 * checked for (a Promise that was never awaited, a rejection), a script's usage
 * entry, and the levels an execution role really holds, read with
 * `getPermission`. The runner keeps its own copies of the first four helpers (it
 * is a separate script), and a test fails if they drift apart.
 *
 * @NApiVersion 2.1
 */
define(["N/runtime"], (runtime) => {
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

  /** What a rejection reports: `REJECTS: <name>: <message>` for an error, else the rejected value as text. */
  const rejection = (e) => {
    try {
      if (
        e !== null &&
        typeof e === "object" &&
        typeof e.name === "string" &&
        typeof e.message === "string"
      ) {
        return `REJECTS: ${e.name}: ${e.message}`;
      }
      return `REJECTS: ${String(e)}`;
    } catch (_) {
      return "REJECTS: (a value that cannot be shown)";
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
  /** The execution role's levels for the keys a probe declares: what the role really holds, read with getPermission. */
  const levelsFor = (keys) => {
    const levels = {};
    let user;
    try {
      user = runtime.getCurrentUser();
    } catch (_) {
      user = undefined;
    }
    for (const key of keys) {
      levels[key] = user
        ? heldLevel(user, key)
        : "UNREADABLE: the current user is not available";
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
   * does. The slot name comes from the request, so both hosts check the role
   * itself too: it must be the probe's execution role.
   */
  const levelRefusal = (set, levels) => {
    const lacking = set
      .split(",")
      .filter(Boolean)
      .map((entry) => entry.split(":"))
      .find(([key, level]) => levels[key] !== level);
    if (lacking === undefined) return undefined;
    return {
      error: `refused: the role this host runs under does not hold ${lacking[0]} at ${lacking[1]}, so it is not the probe's execution role`,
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
    usageEntry,
  };
});
