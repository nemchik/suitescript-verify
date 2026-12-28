import {
  appendFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join, posix } from "node:path";
import vm from "node:vm";
import { columnValue, type Item, scratchFolder } from "./fake-account.ts";

/**
 * One fake NetSuite sandbox. The fake SuiteCloud CLI applies the generated SDF
 * project to it, and the fake NetSuite sends the CLI's calls to it, where the
 * generated scripts themselves run: the runner calls the Suitelet host, a slot
 * calls the RESTlet host, and each runs under the role its deployment gives it.
 * Only the platform is faked, so what one script passes to another is always
 * what the next one gets.
 *
 * It does what a sandbox run showed at 2026.2 (the guide says where), and is
 * never kinder: a module, object type, record field or search filter it does
 * not know throws. It does not model time limits.
 * Refusals whose wording no run recorded say so where they are thrown.
 */

const levels = ["NONE", "VIEW", "CREATE", "EDIT", "FULL"] as const;
type Level = (typeof levels)[number];

interface Deployment {
  /** The roles that may call it. */
  audience: string[];
  /** The execution contexts a User Event deployment lists. */
  contexts?: string[];
  deployed: boolean;
  /** The record type a User Event deployment is on. */
  recordType?: string;
  /** The role it runs as; none for a RESTlet, which runs as its caller. */
  runAs?: string;
}

interface Script {
  /** By deployment id, in lower case. */
  deployments: Record<string, Deployment>;
  file: string;
  kind: "restlet" | "suitelet" | "usereventscript";
}

export interface Account {
  envType: "PRODUCTION" | "SANDBOX";
  /** The internal id of each File Cabinet folder a deploy made, by path. */
  folders: Record<string, number>;
  /** Scratch records, folders and every file, deployed ones too. A deploy never removes one. */
  items: Item[];
  /** Makes `require` answer only after the script has returned, which no run showed. */
  loadsLate: boolean;
  /** Custom record types by script id: the internal id, and the level each role on the permission list has. */
  records: Record<string, { internalId: number; roles: Record<string, Level> }>;
  /** Makes every `record.delete` and `file.delete` fail, as for an item in use. */
  refusesDeletes: boolean;
  /** Makes every save over a file that is there fail. */
  refusesOverwrites: boolean;
  roles: Record<string, { active: boolean; held: Record<string, Level> }>;
  scripts: Record<string, Script>;
  /** The role the runner's certificate is mapped to, by hand. */
  tokenRole: string;
}

/** One call from a script to another, or from the CLI to the runner, as the two sides saw it. */
export interface Hop {
  answer: Reply;
  /** The deployment that was called. */
  deployment: string;
  /** What the caller passed, whole. */
  request: unknown;
  via: "https" | "requestRestlet" | "requestSuitelet";
}

/** The User Event entry points. */
type EventName = "afterSubmit" | "beforeLoad" | "beforeSubmit";

/** A record as a script sees it, in the one field this fake has. */
interface FakeRecord {
  getValue: (options: { fieldId: string }) => unknown;
  id: number | null;
  setValue: (options: { fieldId: string; value: unknown }) => void;
  type: string;
}

/** The account id, not a real one. */
export const accountId = "1234567_SB1";

const accountFile = (dir: string) => join(dir, "sandbox.json");
const hopsFile = (dir: string) => join(dir, "hops.log");

/** The sandbox as a person leaves it before the first deploy: the runner's role, made by hand with only its name and id. */
const freshAccount = (): Account => ({
  envType: "SANDBOX",
  folders: {},
  items: [],
  loadsLate: false,
  records: {},
  refusesDeletes: false,
  refusesOverwrites: false,
  roles: {
    customrole_suitescript_verify: {
      active: true,
      held: { LIST_OTHER_ADDRESS: "FULL" },
    },
  },
  scripts: {},
  tokenRole: "customrole_suitescript_verify",
});

export const readAccount = (dir: string): Account =>
  existsSync(accountFile(dir))
    ? JSON.parse(readFileSync(accountFile(dir), "utf8"))
    : freshAccount();

export const writeAccount = (dir: string, account: Account) =>
  writeFileSync(accountFile(dir), JSON.stringify(account));

/** Every call between scripts so far, in the order they were answered. */
export const readHops = (dir: string): Hop[] =>
  existsSync(hopsFile(dir))
    ? readFileSync(hopsFile(dir), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
    : [];

const fail = (name: string, message: string): never => {
  throw Object.assign(new Error(message), { name });
};

/** Adds an item under the next free id. The ids start above those a test types. */
const addItem = (account: Account, item: Omit<Item, "id">) => {
  const id = 1 + Math.max(500, ...account.items.map((other) => +other.id));
  account.items.push({
    ...item,
    created: new Date().toString(),
    id: String(id),
  });
  return id;
};

/** The file at a File Cabinet path, if it is still there. */
const fileAt = (account: Account, path: string) => {
  const cut = path.lastIndexOf("/");
  const folder = account.folders[path.slice(0, cut)];
  return folder === undefined
    ? undefined
    : account.items.find(
        (item) =>
          item.kind === "file" &&
          item.folder === folder &&
          item.name === path.slice(cut + 1),
      );
};

// ---- SDF -------------------------------------------------------------------

/** SDF refused the project. What it applied before that stays applied. */
class SdfRefusal extends Error {}
const refuse = (message: string): never => {
  throw new SdfRefusal(message);
};

const idOf = (xml: string) => /scriptid="([^"]+)"/.exec(xml)?.[1] ?? "";
const field = (xml: string, name: string) =>
  new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml)?.[1];
const blocks = (xml: string, name: string) =>
  xml.match(new RegExp(`<${name}[ >][\\s\\S]*?</${name}>`, "g")) ?? [];
/** The script ids a field names as references: `[a]|[b]`. */
const references = (text = "") =>
  [...text.matchAll(/\[([^\]]+)\]/g)].map((match) => match[1] as string);

/** What SDF's validation refuses, in a dry run too. `manifest` is the project's, whose dependencies an object may name. */
function validate(objects: string[], manifest: string) {
  const roles = objects.filter((xml) => xml.startsWith("<role "));
  const records = objects.filter((xml) => xml.startsWith("<customrecordtype "));
  for (const xml of objects) {
    if (
      !/^<(customrecordtype|restlet|role|suitelet|usereventscript) /.test(xml)
    ) {
      refuse(`the fake sandbox does not know this object: ${xml.slice(0, 80)}`);
    }
    // The two 40-character limits are the platform's; the wording is this fake's own.
    for (const [, id] of xml.matchAll(/scriptid="([^"]+)"/g)) {
      if ((id ?? "").length > 40) refuse(`The script ID ${id} is too long.`);
    }
    for (const name of ["name", "title", "recordname"]) {
      if ((field(xml, name) ?? "").length > 40) {
        refuse(`The ${name} field of ${idOf(xml)} is too long.`);
      }
    }
    for (const [, audience] of xml.matchAll(/<audslctrole>([^<]*)</g)) {
      if (!/^\[[^\]]+\](\|\[[^\]]+\])*$/.test(audience ?? "")) {
        refuse(`The object reference '${audience}' uses an invalid format`);
      }
    }
  }
  for (const xml of objects.filter((one) =>
    one.startsWith("<usereventscript "),
  )) {
    for (const deployment of blocks(xml, "scriptdeployment")) {
      const [type] = references(field(deployment, "recordtype"));
      const known =
        records.some((other) => idOf(other) === type) ||
        manifest.includes(`<object>${type}</object>`);
      // The wording is this fake's own.
      if (!type || !known) {
        refuse(`${idOf(deployment)} names a record type the project lacks`);
      }
    }
  }
  for (const xml of roles) {
    for (const permission of blocks(xml, "permission")) {
      const key = field(permission, "permkey") ?? "";
      const level = field(permission, "permlevel");
      if (key.startsWith("customrecord")) {
        refuse(
          `The permkey field for the (permission) subrecord must not be ${key}`,
        );
      }
      // The one key and level a run saw refused.
      if (key === "REPO_ANALYTICS" && level === "VIEW") {
        refuse(`Invalid permlevel reference key ${level} for permkey ${key}`);
      }
      for (const record of references(key)) {
        const named = records.find((other) => idOf(other) === record);
        if (!named || !references(named).includes(idOf(xml))) {
          refuse("the customrecordtype does not reference the role");
        }
      }
    }
  }
  for (const xml of records) {
    for (const id of references(xml)) {
      const role = roles.find((other) => idOf(other) === id);
      if (!role || !references(role).includes(idOf(xml))) {
        // The other side alone was refused too; the wording is this fake's own.
        refuse("the role does not reference the customrecordtype");
      }
    }
  }
}

/**
 * Applies an SDF project folder as `project:deploy` did at 2026.2. It is not
 * atomic: a reference to an inactive role is only refused here, after
 * validation passed and with the steps before it applied. No line takes a
 * permission off a role, and no deploy removes a file.
 */
function apply(account: Account, objects: string[], cabinet: string) {
  const active = (id: string, what: string) => {
    if (!account.roles[id]?.active) refuse(`Invalid ${what} reference key`);
  };
  const isActive = (xml: string) => field(xml, "isinactive") !== "T";
  const ofKind = (kind: string) =>
    objects.filter((xml) => xml.startsWith(`<${kind} `));
  // A new role exists before the record type names it. One already there keeps
  // its state until its own turn, which comes after the record type's.
  for (const xml of ofKind("role")) {
    account.roles[idOf(xml)] ??= {
      active: isActive(xml),
      held: { LIST_OTHER_ADDRESS: "FULL" },
    };
  }
  for (const xml of ofKind("customrecordtype")) {
    account.records[idOf(xml)] ??= {
      internalId: 1000 + Object.keys(account.records).length,
      roles: {},
    };
    const named = blocks(xml, "permission").map((permission) => {
      const [role = ""] = references(field(permission, "permittedrole"));
      active(role, "permittedrole");
      return [role, field(permission, "permittedlevel") as Level] as const;
    });
    // Unlike a role's own lines, this list is the whole of it.
    (account.records[idOf(xml)] as Account["records"][string]).roles =
      Object.fromEntries(named);
  }
  for (const xml of ofKind("role")) {
    const role = account.roles[idOf(xml)] as Account["roles"][string];
    role.active = isActive(xml);
    for (const permission of blocks(xml, "permission")) {
      const key = field(permission, "permkey") ?? "";
      if (key.startsWith("[")) continue;
      role.held[key] = field(permission, "permlevel") as Level;
    }
  }
  for (const kind of ["restlet", "suitelet", "usereventscript"] as const) {
    for (const xml of ofKind(kind)) {
      const deployments: Script["deployments"] = {};
      for (const deployment of blocks(xml, "scriptdeployment")) {
        const audience = references(field(deployment, "audslctrole"));
        for (const role of audience) active(role, "audslctrole");
        // SDF ignores a run-as role on a RESTlet's deployment.
        const [runAs] =
          kind === "restlet" ? [] : references(field(deployment, "runasrole"));
        if (runAs !== undefined) active(runAs, "runasrole");
        const [recordType] = references(field(deployment, "recordtype"));
        // The wording is this fake's own: a dependency in the manifest is only looked up here.
        if (recordType !== undefined && !account.records[recordType]) {
          refuse(`The record type ${recordType} does not exist`);
        }
        // Of three deployments on one record type, only the first was there after the deploy.
        if (
          recordType !== undefined &&
          Object.values(deployments).some(
            (other) => other.recordType === recordType,
          )
        ) {
          continue;
        }
        deployments[idOf(deployment).toLowerCase()] = {
          audience,
          deployed: field(deployment, "isdeployed") === "T",
          ...(runAs === undefined ? {} : { runAs }),
          ...(recordType === undefined
            ? {}
            : {
                contexts: (field(deployment, "executioncontext") ?? "").split(
                  "|",
                ),
                recordType,
              }),
        };
      }
      const [file = ""] = references(field(xml, "scriptfile"));
      account.scripts[idOf(xml)] = { deployments, file, kind };
    }
  }
  if (!existsSync(cabinet)) return;
  for (const entry of readdirSync(cabinet, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (!entry.isFile()) continue;
    const text = readFileSync(join(entry.parentPath, entry.name), "utf8");
    const path = entry.parentPath.slice(cabinet.length).replaceAll("\\", "/");
    // The scratch folder's id is fixed, so that a test can put items in it.
    account.folders[path] ??= path.endsWith("/scratch")
      ? scratchFolder
      : 100 + Object.keys(account.folders).length;
    const known = fileAt(account, `${path}/${entry.name}`);
    if (known) known.text = text;
    else {
      addItem(account, {
        folder: account.folders[path],
        kind: "file",
        name: entry.name,
        text,
      });
    }
  }
}

/**
 * Deploys the SDF project in `sdfDir` to the sandbox kept in `dir`. Returns
 * SDF's message when it refuses, and what it warned about.
 */
export function deploySdf(
  dir: string,
  sdfDir: string,
  dryRun: boolean,
): { refused?: string; warnings: string[] } {
  const folder = join(sdfDir, "src", "Objects");
  const objects = existsSync(folder)
    ? readdirSync(folder).map((name) =>
        readFileSync(join(folder, name), "utf8"),
      )
    : [];
  const warnings = objects.flatMap((xml) => [
    ...(/<permissions>\s*<\/permissions>/.test(xml)
      ? ["The permissions object field is invalid."]
      : []),
    // The wording is this fake's own.
    ...(xml.startsWith("<restlet ") && field(xml, "runasrole")
      ? [`The runasrole field of ${idOf(xml)} is ignored.`]
      : []),
  ]);
  const account = readAccount(dir);
  try {
    validate(
      objects,
      readFileSync(join(sdfDir, "src", "manifest.xml"), "utf8"),
    );
    if (!dryRun) apply(account, objects, join(sdfDir, "src", "FileCabinet"));
  } catch (error) {
    if (!(error instanceof SdfRefusal)) throw error;
    return { refused: error.message, warnings };
  } finally {
    if (!dryRun) writeAccount(dir, account);
  }
  return { warnings };
}

// ---- The account's scripts --------------------------------------------------

/** The comments NetSuite appends to an HTML page, with invented values. */
const pageTrailer = `
<!-- Host [ host-a1 ] App Version [ 2026.2.0 ] -->
<!-- COMPID [ ${accountId} ] EMAIL [ person@example.com ] URL [ /app/site/hosting/scriptlet.nl ] Time [ Tue Nov 17 10:00:00 PST 2026 ] -->
<!-- Not logging slowest SQL -->
`;

/** The units a script of each type starts with. */
const unitLimits = { restlet: 5000, suitelet: 1000, usereventscript: 1000 };

/** The execution context a script's own saves have. An event script's is that of the script that saved. */
const contextOf = (kind: Script["kind"]) =>
  kind === "suitelet" ? "SUITELET" : "RESTLET";

/** What `requestSuitelet` and `requestRestlet` hand back. */
interface Reply {
  body: string;
  code: number;
  headers: Record<string, string>;
}

/** What `requestSuitelet` takes. */
interface SuiteletCall {
  deploymentId: string;
  scriptId: string;
  urlParams: Record<string, string>;
}

/** The entry points of a generated script. */
interface Entry {
  onRequest: (context: object) => unknown;
  post: (body: unknown) => unknown;
}

/** The entry points of a User Event script. */
type EventEntry = Partial<Record<EventName, (context: object) => unknown>>;

/** The server's side of a Suitelet's response: what was written, and each header's values under its last-used casing. */
function serverResponse() {
  const page: string[] = [];
  const headers = new Map<string, { name: string; values: string[] }>();
  const setHeader = (o: { name: string; value: string }) => {
    headers.set(o.name.toLowerCase(), { name: o.name, values: [o.value] });
  };
  const write = (o: string | { output: string }) => {
    page.push(typeof o === "string" ? o : o.output);
  };
  const response = {
    addHeader: (o: { name: string; value: string }) => {
      const known = headers.get(o.name.toLowerCase());
      if (known) known.values.push(o.value);
      else setHeader(o);
    },
    setHeader,
    write,
    writeLine: (o: string | { output: string }) => {
      write(o);
      page.push("\n");
    },
  };
  return { headers, page, response };
}

/**
 * What ends an execution whose Promise never settles. At 2026.2 a RESTlet then
 * answered HTTP 400 with this error, and a Suitelet HTTP 200 with an empty body.
 */
const neverSettled = Object.assign(
  new Error("An unexpected SuiteScript error has occurred"),
  { name: "UNEXPECTED_ERROR" },
);

/**
 * The page as `requestSuitelet` hands it over: only the first value of each
 * header, in two casings, with the platform's own headers and its session
 * cookie ahead of the probe's, and NetSuite's comments after an HTML page.
 */
function received(
  code: number,
  {
    headers,
    page,
  }: Pick<ReturnType<typeof serverResponse>, "headers" | "page">,
): Reply {
  const type = headers.get("content-type")?.values[0] ?? "text/html";
  const html = /^text\/html/i.test(type);
  const all: Record<string, string> = {};
  for (const { name, values } of headers.values()) all[name] = values[0] ?? "";
  Object.assign(all, {
    "Content-Type": html ? "text/html;charset=utf-8" : type,
    Date: new Date().toUTCString(),
    "Set-Cookie": "JSESSIONID=platform-session; Path=/; Secure",
    "X-N-OperationId": "operation-1",
  });
  for (const name of Object.keys(all)) {
    all[name.toLowerCase()] = all[name] as string;
  }
  return {
    body: page.join("") + (html ? pageTrailer : ""),
    code,
    headers: all,
  };
}

/** Answers calls to the deployed scripts of the sandbox kept in `dir`. */
class ScriptServer {
  readonly #account: Account;
  readonly #dir: string;

  constructor(dir: string) {
    this.#dir = dir;
    this.#account = readAccount(dir);
  }

  /** A POST to a RESTlet from outside, with the token's role. */
  fromOutside(
    scriptId: string,
    deploymentId: string,
    body: unknown,
  ): { body: string; status: number } {
    const { body: text, code } = this.#restlet(
      "https",
      scriptId,
      deploymentId,
      this.#account.tokenRole,
      body,
      body,
    );
    writeAccount(this.#dir, this.#account);
    return { body: text, status: code };
  }

  #log(hop: Hop) {
    appendFileSync(hopsFile(this.#dir), `${JSON.stringify(hop)}\n`);
  }

  /** A deployment `role` may call, or undefined when it is off, missing or not for that role. */
  #reachable(scriptId: string, deploymentId: string, role: string) {
    const script = this.#account.scripts[scriptId];
    const deployment = script?.deployments[deploymentId.toLowerCase()];
    return script && deployment?.deployed && deployment.audience.includes(role)
      ? { deployment, script }
      : undefined;
  }

  #restlet(
    via: Hop["via"],
    scriptId: string,
    deploymentId: string,
    role: string,
    body: unknown,
    request: unknown,
  ): Reply {
    const headers = { "Content-Type": "application/json; charset=utf-8" };
    const errorReply = (code: number, name: string, message: string) => ({
      body: JSON.stringify({ error: { code: name, message } }),
      code,
      headers,
    });
    const target = this.#reachable(scriptId, deploymentId, role);
    let reply: Reply;
    if (target?.script.kind !== "restlet") {
      reply = errorReply(
        404,
        "SSS_INVALID_SCRIPTLET_ID",
        "That Suitelet is invalid, disabled, or no longer exists.",
      );
    } else {
      try {
        const answer = this.#run(target.script, deploymentId, role, (entry) =>
          entry.post(body),
        );
        reply = { body: JSON.stringify(answer), code: 200, headers };
      } catch (error) {
        const { message, name } = error as Error;
        reply = errorReply(400, name, message);
      }
    }
    this.#log({ answer: reply, deployment: deploymentId, request, via });
    return reply;
  }

  #suitelet(options: SuiteletCall, role: string): Reply {
    const { deploymentId, scriptId, urlParams } = options;
    const target = this.#reachable(scriptId, deploymentId, role);
    if (target?.script.kind !== "suitelet") {
      return fail("UNEXPECTED_ERROR", "An unexpected error occurred.");
    }
    let sent = serverResponse();
    let code = 200;
    let empty = false;
    try {
      this.#run(
        target.script,
        deploymentId,
        target.deployment.runAs ?? role,
        (entry) =>
          entry.onRequest({
            request: {
              body: "",
              headers: { cookie: "JSESSIONID=platform-session" },
              method: "GET",
              parameters: { ...urlParams, deploy: "1", script: "2" },
            },
            response: sent.response,
          }),
      );
    } catch (error) {
      sent = serverResponse();
      if (error !== neverSettled) {
        // An error a Suitelet does not catch is an error page that does not name it.
        code = 500;
        sent.response.write("<html><body>UNEXPECTED_ERROR</body></html>");
      } else empty = true;
    }
    const reply = received(code, sent);
    if (empty) reply.body = "";
    this.#log({
      answer: reply,
      deployment: deploymentId,
      request: options,
      via: "requestSuitelet",
    });
    return reply;
  }

  /**
   * One execution: a global scope, units and a role of its own. A Promise is
   * settled before it returns, since NetSuite waits for it.
   */
  #run(
    script: Script,
    deploymentId: string,
    role: string,
    call: (entry: Entry) => unknown,
    executionContext = contextOf(script.kind),
  ): unknown {
    const context = vm.createContext({}, { microtaskMode: "afterEvaluate" });
    const modules = this.#modules(script, deploymentId, role, executionContext);
    const loaded = new Map<string, unknown>();
    const factoryErrors = new Set<unknown>();
    /**
     * `require([path], callback, errback)` as a RESTlet and a Suitelet saw it:
     * it answers before it returns, a factory that throws goes to the errback,
     * and any other failure is thrown. Only an absolute path without `.js` was
     * tried.
     */
    const requireLater = (
      [path = ""]: string[],
      callback: (made: unknown) => void,
      errback: (error: unknown) => void,
    ) => {
      if (this.#account.loadsLate) return;
      if (!path.startsWith("/SuiteScripts/") || path.endsWith(".js")) {
        fail("MODULE_DOES_NOT_EXIST", `the fake does not resolve ${path}`);
      }
      let made: unknown;
      try {
        made = loadFile(`${path}.js`);
      } catch (error) {
        if (!factoryErrors.has(error)) throw error;
        errback(error);
        return;
      }
      callback(made);
    };
    const loadFile = (path: string): unknown => {
      if (loaded.has(path)) return loaded.get(path);
      const text = fileAt(this.#account, path)?.text;
      if (text === undefined) {
        return fail("MODULE_DOES_NOT_EXIST", `Module does not exist: ${path}`);
      }
      const folder = path.slice(0, path.lastIndexOf("/"));
      const dependency = (name: string) =>
        name === "require"
          ? requireLater
          : name.startsWith("N/")
            ? (modules[name] ??
              fail("MODULE_DOES_NOT_EXIST", `the fake sandbox has no ${name}`))
            : loadFile(`${posix.join(folder, name)}.js`);
      let made: unknown;
      context.define = (
        names: string[],
        factory: (...given: unknown[]) => unknown,
      ) => {
        const given = names.map(dependency);
        try {
          made = factory(...given);
        } catch (error) {
          factoryErrors.add(error);
          throw error;
        }
      };
      vm.runInContext(text, context, { filename: path });
      loaded.set(path, made);
      return made;
    };
    const entry = loadFile(script.file) as Entry;
    context.callEntry = () => call(entry);
    // Settled inside the scope the Promise belongs to: its microtasks run before this returns.
    const settled = vm.runInContext(
      `(() => {
        const settled = {};
        const keep = (value) => { settled.value = value; settled.done = true; };
        const answer = callEntry();
        if (answer && typeof answer.then === "function") {
          answer.then(keep, (error) => { settled.error = error; settled.done = true; });
        } else keep(answer);
        return settled;
      })()`,
      context,
    ) as { done?: true; error?: unknown; value?: unknown };
    if (!settled.done) throw neverSettled;
    if ("error" in settled) throw settled.error;
    return settled.value;
  }

  /**
   * Runs the User Event deployments on a record type for one event of a save,
   * a load or a delete by a script that runs as `role` in `executionContext`.
   * At 2026.2 the event ran as that role and in that context, and its throw
   * reached the caller with its name.
   *
   * What no run showed is read the strict way here: the audience must hold both
   * the role the script runs as and the one the token logged in with. That a
   * Promise is waited for is not known either.
   */
  #fire(
    event: EventName,
    type: string,
    newRecord: FakeRecord,
    role: string,
    executionContext: string,
  ) {
    for (const script of Object.values(this.#account.scripts)) {
      for (const [id, deployment] of Object.entries(script.deployments)) {
        const { audience, contexts, deployed, recordType, runAs } = deployment;
        if (
          !deployed ||
          recordType !== newRecord.type ||
          !contexts?.includes(executionContext) ||
          ![role, this.#account.tokenRole].every((one) =>
            audience.includes(one),
          )
        ) {
          continue;
        }
        this.#run(
          script,
          id,
          runAs ?? role,
          (entry) => (entry as EventEntry)[event]?.({ newRecord, type }),
          executionContext,
        );
      }
    }
  }

  /** The `N/` modules one execution sees. */
  #modules(
    script: Script,
    deploymentId: string,
    role: string,
    executionContext: string,
  ): Record<string, unknown> {
    const account = this.#account;
    let left = unitLimits[script.kind];
    const spend = (units: number) => {
      if (left < units) {
        left = 0;
        fail(
          "SSS_USAGE_LIMIT_EXCEEDED",
          "Script Execution Usage Limit Exceeded",
        );
      }
      left -= units;
    };
    /** A level as `getPermission` finds it: a custom record type's only under its internal id. */
    const held = (name: string): Level => {
      const internalId = /^LIST_CUSTRECORDENTRY(\d+)$/.exec(name)?.[1];
      if (internalId === undefined) {
        return account.roles[role]?.held[name] ?? "NONE";
      }
      return (
        Object.values(account.records).find(
          (record) => record.internalId === Number(internalId),
        )?.roles[role] ?? "NONE"
      );
    };
    const need = (kind: string, level: Level) => {
      const has =
        kind === "file" || kind === "folder"
          ? held("LIST_FILECABINET")
          : (account.records[kind]?.roles[role] ?? "NONE");
      if (levels.indexOf(has) < levels.indexOf(level)) {
        fail("INSUFFICIENT_PERMISSION", "Permission Violation");
      }
    };
    /** An event script's own saves run no events (Oracle's documentation, not seen in a run). */
    const fire = (event: EventName, type: string, record: FakeRecord) => {
      if (script.kind === "usereventscript") return;
      this.#fire(event, type, record, role, executionContext);
    };
    /** A record in memory. `item` is the one it was loaded from. */
    const recordOf = (type: string, item?: Item): FakeRecord => {
      let name = item?.name ?? "";
      const only = (fieldId: string) => {
        if (fieldId !== "name") {
          fail("SSS_INVALID_FIELD", `the fake has no ${fieldId}`);
        }
      };
      return {
        getValue: ({ fieldId }) => {
          only(fieldId);
          return name;
        },
        id: item ? Number(item.id) : null,
        setValue: ({ fieldId, value }) => {
          only(fieldId);
          name = String(value);
        },
        type,
      };
    };
    const remove = (kind: string, id: number | string) => {
      need(kind, "FULL");
      if (account.refusesDeletes) fail("RCRD_IN_USE", "in use");
      const at = account.items.findIndex(
        (item) => item.kind === kind && item.id === String(id),
      );
      if (at < 0) fail("RCRD_DSNT_EXIST", "That record does not exist.");
      account.items.splice(at, 1);
    };
    const matches = (item: Item, filter: unknown) => {
      if (filter === "AND") return true;
      if (!Array.isArray(filter)) {
        return fail("SSS_INVALID_SRCH_FILTER_EXPR", String(filter));
      }
      const [name, operator, value] = filter as [string, string, unknown];
      if (name === "name" && operator === "startswith") {
        return item.name.startsWith(String(value));
      }
      if ((name === "folder" || name === "parent") && operator === "anyof") {
        return String(item[name]) === String([value].flat());
      }
      if (name === "internalid" && operator === "anyof") {
        return [value].flat().map(String).includes(item.id);
      }
      return fail("SSS_INVALID_SRCH_FILTER", `${name} ${operator}`);
    };
    return {
      "N/file": {
        create: ({
          contents,
          fileType,
          folder,
          name,
        }: {
          contents?: string;
          fileType?: string;
          folder: number;
          name: string;
        }) => ({
          save: () => {
            spend(20);
            need("file", "CREATE");
            if (
              fileType === "JAVASCRIPT" &&
              held("ADMI_ALLOW_JS_HTML_UPLOAD") !== "FULL"
            ) {
              fail(
                "INSUFFICIENT_PERMISSION",
                "You need the 'Allow JS / HTML Uploads' permission",
              );
            }
            // A save under a name the folder has replaces that file (Oracle's documentation, not seen in a run).
            const known = account.items.find(
              (item) =>
                item.kind === "file" &&
                item.folder === folder &&
                item.name === name,
            );
            if (known && account.refusesOverwrites) {
              fail("FILE_IN_USE", "in use");
            }
            if (known && contents !== undefined) {
              known.contents = contents;
              return Number(known.id);
            }
            return addItem(account, { contents, folder, kind: "file", name });
          },
        }),
        delete: ({ id }: { id: string }) => {
          spend(20);
          remove("file", id);
        },
        load: ({ id }: { id: string }) => {
          spend(10);
          need("file", "VIEW");
          const found = fileAt(account, id);
          return found
            ? {
                folder: found.folder,
                getContents: () => found.contents ?? found.text ?? "",
                id: Number(found.id),
              }
            : fail("RCRD_DSNT_EXIST", "That record does not exist.");
        },
        Type: { JAVASCRIPT: "JAVASCRIPT", PLAINTEXT: "PLAINTEXT" },
      },
      "N/https": {
        requestRestlet: (options: {
          body: string;
          deploymentId: string;
          scriptId: string;
        }) => {
          spend(10);
          return this.#restlet(
            "requestRestlet",
            options.scriptId,
            options.deploymentId,
            role,
            JSON.parse(options.body),
            options,
          );
        },
        requestSuitelet: (options: SuiteletCall) => {
          spend(10);
          return this.#suitelet(options, role);
        },
      },
      "N/query": {
        runSuiteQL: () => {
          spend(10);
          return { asMappedResults: () => [{ one: 1 }] };
        },
      },
      "N/record": {
        create: ({ type }: { type: string }) => {
          spend(2);
          need(type, "CREATE");
          const made = recordOf(type);
          return {
            ...made,
            // After a throw in beforeSubmit there was no record; after one in afterSubmit there was.
            save: () => {
              spend(4);
              fire("beforeSubmit", "create", made);
              const name = String(made.getValue({ fieldId: "name" }));
              made.id = addItem(account, { kind: type, name });
              fire("afterSubmit", "create", made);
              return made.id;
            },
          };
        },
        delete: ({ id, type }: { id: string; type: string }) => {
          spend(4);
          const item = account.items.find(
            (one) => one.kind === type && one.id === String(id),
          );
          if (item) fire("beforeSubmit", "delete", recordOf(type, item));
          remove(type, id);
          if (item) fire("afterSubmit", "delete", recordOf(type, item));
        },
        /** That a throw in beforeLoad fails the load is this fake's own reading. */
        load: ({ id, type }: { id: number | string; type: string }) => {
          spend(2);
          need(type, "VIEW");
          const item =
            account.items.find(
              (one) => one.kind === type && one.id === String(id),
            ) ?? fail("RCRD_DSNT_EXIST", "That record does not exist.");
          const loaded = recordOf(type, item);
          fire("beforeLoad", "edit", loaded);
          return loaded;
        },
        /** Its events are left out: no probe here needs them. */
        submitFields: ({
          id,
          type,
          values,
        }: {
          id: number | string;
          type: string;
          values: { name: string };
        }) => {
          spend(2);
          need(type, "EDIT");
          const item =
            account.items.find(
              (one) => one.kind === type && one.id === String(id),
            ) ?? fail("RCRD_DSNT_EXIST", "That record does not exist.");
          item.name = values.name;
          return Number(id);
        },
      },
      "N/runtime": {
        EnvType: { PRODUCTION: "PRODUCTION", SANDBOX: "SANDBOX" },
        envType: account.envType,
        executionContext,
        getCurrentScript: () => ({
          deploymentId,
          getRemainingUsage: () => left,
          id: script.file,
        }),
        getCurrentUser: () => ({
          getPermission: ({ name }: { name: string }) =>
            levels.indexOf(held(name)),
          // In a slot that runs as another role this named the runner's. No run
          // recorded it for the RESTlet host, which no script reads it in.
          roleId: account.tokenRole,
        }),
        Permission: Object.fromEntries(
          levels.map((level, index) => [level, index]),
        ),
        version: "2026.2",
      },
      "N/search": {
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
            each: (take: (row: object) => boolean) => {
              spend(10);
              need(type, "VIEW");
              for (const item of account.items.filter(
                (one) =>
                  one.kind === type &&
                  filters.every((filter) => matches(one, filter)),
              )) {
                const row = {
                  getValue: ({ name }: { name: string }) =>
                    columnValue(item, columns, name),
                  id: item.id,
                };
                if (!take(row)) break;
              }
            },
          }),
        }),
      },
      "N/url": {
        resolveRecord: ({ recordType }: { recordType: string }) => {
          const record = account.records[recordType];
          return record
            ? `/app/common/custom/custrecordentry.nl?rectype=${record.internalId}&compid=${accountId}`
            : fail("SSS_INVALID_RECORD_TYPE", recordType);
        },
      },
    };
  }
}

/** Answers a call from the CLI to a RESTlet of the sandbox kept in `dir`, by the ids in its URL. */
export function answerRestlet(dir: string, url: string, body: string) {
  const { searchParams } = new URL(url);
  return new ScriptServer(dir).fromOutside(
    searchParams.get("script") ?? "",
    searchParams.get("deploy") ?? "",
    JSON.parse(body),
  );
}
