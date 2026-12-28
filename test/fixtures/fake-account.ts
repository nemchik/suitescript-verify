/** One item in a fake account: a scratch record, a file or a folder. */
export type Item = {
  /** What a script put in the file it saved. */
  contents?: string;
  /** The date the item was created, as the fake search reports it (a string `Date.parse` reads). */
  created?: string;
  /** The folder a file is in. */
  folder?: number;
  id: string;
  kind: string;
  name: string;
  /** The folder a folder is in. */
  parent?: number;
  /** What a deployed file holds. A script's own files keep none. */
  text?: string;
};

/** The scratch folder's id in the fake account. */
export const scratchFolder = 77;

/**
 * What a search result gives for a column. One the search did not ask for is
 * null: no sandbox run recorded that, so it is this fake's own reading of
 * `N/search`, whose lookups give null when they match no column.
 */
export const columnValue = (
  item: Item,
  columns: string[] | undefined,
  name: string,
): string | null => {
  if (!columns?.includes(name)) return null;
  if (name === "name") return item.name;
  if (name === "created") return item.created ?? "";
  throw Object.assign(new Error(`the fake search has no column ${name}`), {
    name: "SSS_INVALID_SRCH_COL",
  });
};

/**
 * A fake account's scratch area: items with names, and fake `N/file`,
 * `N/record` and `N/search` over them, in the order the scratch module takes
 * them. `markerId` is the id `file.load` reports for the marker file; the item
 * itself is only there when a test adds it.
 */
export function fakeAccount(markerId = "marker") {
  const items: Item[] = [];
  let next = 1;
  const add = (kind: string, name: string, folder?: number) => {
    const item: Item = { id: String(next++), kind, name };
    if (kind === "folder") item.parent = folder;
    else item.folder = folder;
    items.push(item);
    return item;
  };
  const remove = (kind: string, id: string) => {
    const at = items.findIndex((i) => i.kind === kind && i.id === id);
    if (at === -1) throw Object.assign(new Error("gone"), { name: "GONE" });
    items.splice(at, 1);
  };
  const file = {
    delete: ({ id }: { id: string }) => remove("file", id),
    load: ({ id }: { id: string }) => {
      if (!id.endsWith("/scratch/readme.txt")) throw new Error(`no ${id}`);
      return { folder: scratchFolder, id: markerId };
    },
  };
  const record = {
    delete: ({ id, type }: { id: string; type: string }) => remove(type, id),
  };
  /** Each filter is `[field, operator, value]` (or `"AND"`); the fake knows `name startswith`, `folder anyof` and `parent anyof`. */
  const matches = (item: Item, filters: unknown[]) =>
    filters.every((filter) => {
      if (!Array.isArray(filter)) return true;
      const [field, operator, value] = filter as [string, string, unknown];
      if (field === "name" && operator === "startswith") {
        return item.name.startsWith(String(value));
      }
      if (field === "folder")
        return String(item.folder) === String([value].flat());
      if (field === "parent")
        return String(item.parent) === String([value].flat());
      throw new Error(`the fake search does not know ${field} ${operator}`);
    });
  const search = {
    create: ({
      columns,
      filters,
      type,
    }: {
      columns?: string[];
      filters: unknown[];
      type: string;
    }) => ({
      run: () => ({
        each: (cb: (row: unknown) => boolean) => {
          for (const item of [...items]) {
            if (item.kind !== type || !matches(item, filters)) continue;
            cb({
              getValue: ({ name }: { name: string }) =>
                columnValue(item, columns, name),
              id: item.id,
            });
          }
        },
      }),
    }),
  };
  return { add, items, modules: [file, record, search] };
}
