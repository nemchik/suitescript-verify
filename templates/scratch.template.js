/**
 * The scratch area's runtime, shared by the script hosts (the Suitelet host,
 * and the RESTlet host that runs RESTlet probes with a permission). A host that
 * runs a writing probe opens an area with `scratch.open()`, then:
 * - `area.sweep()` at the start of the run deletes scratch items older than
 *   the longest allowed timeout plus a margin (a run NetSuite killed never
 *   reaches its cleanup);
 * - `area.context` is what the probe gets as `context.scratch`:
 *   `{ recordType, folderId, prefix }`, with a prefix `ssv-<run id>-` that is
 *   unique to the run;
 * - `area.cleanup()` in a `finally` (or wherever the run settles) deletes
 *   every scratch record and file whose name starts with the run's prefix. It
 *   never throws and is safe to call twice; it returns `{ files, records }`
 *   (the counts it deleted) plus `error` when something could not be deleted.
 * - `area.empty()` (cleanup's emptying action) deletes every record of the
 *   scratch type and every file and subfolder of the scratch folder, however
 *   named, never the marker file or the folder itself.
 *
 * The run id is the time in milliseconds in base 36 (8 characters) followed
 * by 8 random hex digits, so the age of an item can be read from its name.
 *
 * @NApiVersion 2.1
 */
define(["N/file", "N/record", "N/search"], (file, record, search) => {
  const BASE = "ssv-";
  const MAX_AGE_SECONDS = Number("%%MAX_AGE_SECONDS%%");
  const RECORD_TYPE = "%%SCRATCH_RECORD%%";
  const MARKER_PATH = "%%SCRATCH_MARKER%%";
  /** The age is in the item's name: `ssv-<8 base-36 characters of the time><8 hex digits>-`. */
  const NAME = /^ssv-([0-9a-z]{8})[0-9a-f]{8}-/;
  /** A scratch search returns at most this many items per pass; a pass repeats while it finds some. */
  const PASSES = 5;
  const DAY = 24 * 60 * 60 * 1000;

  const runId = (now) =>
    `${now.toString(36).padStart(8, "0")}${Math.random()
      .toString(16)
      .slice(2)
      .padEnd(8, "0")
      .slice(0, 8)}`;

  /** The ids of the items of `type` (a record type, `file` or `folder`) that `filters` select and `skip` does not spare. `skip` gets `{ created, id, name }`. */
  const find = (type, filters, skip) => {
    const found = [];
    search
      .create({
        columns: type === "folder" ? ["name"] : ["name", "created"],
        filters,
        type,
      })
      .run()
      .each((row) => {
        const item = {
          created: type === "folder" ? "" : row.getValue({ name: "created" }),
          id: row.id,
          name: String(row.getValue({ name: "name" })),
        };
        if (!skip(item)) found.push(item.id);
        return true;
      });
    return found;
  };

  /** Deletes one item of `type`, noting a failure in `errors`; returns whether it went. */
  const drop = (type, id, errors) => {
    try {
      if (type === "file") file.delete({ id });
      else record.delete({ id, type });
      return true;
    } catch (e) {
      errors.push(`${type} ${id}: ${e?.name}: ${e?.message}`);
      return false;
    }
  };

  /** Deletes what `filters` and `skip` select, in passes; returns how many it deleted. */
  const remove = (type, filters, skip, errors) => {
    let deleted = 0;
    for (let pass = 0; pass < PASSES; pass++) {
      const ids = find(type, filters, skip);
      if (ids.length === 0) break;
      let progress = 0;
      for (const id of ids) if (drop(type, id, errors)) progress++;
      deleted += progress;
      if (progress === 0) break;
    }
    return deleted;
  };

  /** How deep `empty` follows subfolders of the scratch folder. */
  const DEPTH = 10;

  /**
   * Deletes the files in folder `id` except the one with id `keepId`, then each
   * subfolder with what it holds; returns `{ files, folders }` deleted.
   */
  const emptyFolder = (id, keepId, errors, depth) => {
    let files = remove(
      "file",
      [["folder", "anyof", [String(id)]]],
      (item) => String(item.id) === keepId,
      errors,
    );
    let folders = 0;
    if (depth < DEPTH) {
      for (const sub of find(
        "folder",
        [["parent", "anyof", [String(id)]]],
        () => false,
      )) {
        const inner = emptyFolder(sub, "", errors, depth + 1);
        files += inner.files;
        folders += inner.folders;
        if (drop("folder", sub, errors)) folders++;
      }
    }
    return { files, folders };
  };

  /** The scratch folder's id: the folder of the marker file the deploy put in it. */
  const folderOf = () => file.load({ id: MARKER_PATH }).folder;

  const open = () => {
    const now = Date.now();
    const prefix = `${BASE}${runId(now)}-`;
    const folderId = folderOf();
    const context = Object.freeze({
      folderId,
      prefix,
      recordType: RECORD_TYPE,
    });
    const filters = (start) => [["name", "startswith", start]];
    const inFolder = (start) => [
      ["folder", "anyof", [String(folderId)]],
      "AND",
      ["name", "startswith", start],
    ];
    /**
     * Whether a sweep spares an item: one not old enough. The rule: an item
     * named like a run goes once it is older than the longest timeout plus the
     * margin, by the time in its name. An item not named like a run (rare: the
     * guide tells authors to use the prefix) is judged by its created date,
     * and a day of slack is added, because the account's date format and time
     * zone are unknown here; a date that cannot be read spares the item.
     */
    const spared = (item) => {
      const match = NAME.exec(item.name);
      const made =
        match === null
          ? Date.parse(item.created) + DAY
          : parseInt(match[1], 36);
      return !(now - made > MAX_AGE_SECONDS * 1000);
    };
    /** The sweep never judges the marker file. */
    const sweepSpares = (markerId) => (item) =>
      String(item.id) === markerId || spared(item);
    let finished;
    return {
      /** Deletes the run's items, then returns what it did. Never throws; a second call returns the first call's report. */
      cleanup() {
        if (finished) return finished;
        const errors = [];
        let records = 0;
        let files = 0;
        try {
          records = remove(RECORD_TYPE, filters(prefix), () => false, errors);
          files = remove("file", inFolder(prefix), () => false, errors);
        } catch (e) {
          errors.push(`${e?.name}: ${e?.message}`);
        }
        finished =
          errors.length === 0
            ? { files, records }
            : {
                error: errors.join("; "),
                failed: errors.length,
                files,
                records,
              };
        return finished;
      },
      context,
      /** Deletes every scratch record and file, whatever run made it or however it is named, and the subfolders (cleanup's emptying action); never the marker file or the folder itself. Never throws; returns what it deleted. */
      empty() {
        const errors = [];
        let records = 0;
        let files = 0;
        let folders = 0;
        try {
          records = remove(RECORD_TYPE, [], () => false, errors);
          const emptied = emptyFolder(
            folderId,
            String(file.load({ id: MARKER_PATH }).id),
            errors,
            0,
          );
          files = emptied.files;
          folders = emptied.folders;
        } catch (e) {
          errors.push(`${e?.name}: ${e?.message}`);
        }
        return errors.length === 0
          ? { files, folders, records }
          : {
              error: errors.join("; "),
              failed: errors.length,
              files,
              folders,
              records,
            };
      },
      /** Deletes scratch items older than the longest timeout plus the margin, read from the run's name or else the item's created date; never the marker file. Never throws; returns what it deleted. */
      sweep() {
        const errors = [];
        let records = 0;
        let files = 0;
        try {
          const markerId = String(file.load({ id: MARKER_PATH }).id);
          records = remove(RECORD_TYPE, [], spared, errors);
          files = remove(
            "file",
            [["folder", "anyof", [String(folderId)]]],
            sweepSpares(markerId),
            errors,
          );
        } catch (e) {
          errors.push(`${e?.name}: ${e?.message}`);
        }
        return errors.length === 0
          ? { files, records }
          : {
              error: errors.join("; "),
              failed: errors.length,
              files,
              records,
            };
      },
    };
  };

  // Frozen: a probe that loads this file gets the same object as the hosts, and could replace the cleanup for them.
  return Object.freeze({ open });
});
