import { packageVersion } from "./version.ts";

/**
 * Whether a probe that does not write may import a module: `allowed` when the
 * module only reads or every write it can make needs a permission the role
 * lacks, `writing` otherwise. A module not listed counts as writing.
 */
export type ModuleClass = "allowed" | "writing";

/**
 * Every known `N/` module. `N/record` is allowed because in-memory record work
 * needs CREATE (sandbox check at NetSuite 2026.2, #85). `N/search` is allowed
 * by the maintainer's decision, although `search.save()` worked under VIEW:
 * refusing it would make almost every read probe a writing probe. `N/email` is
 * writing because `email.send` worked with no permission. The rest are
 * classified by what the module can do, not yet by a sandbox run. Modules whose
 * help page left a write unruled out (promising, webstore order and shopper,
 * dataStore) are writing; `N/pgp` only encrypts, decrypts and signs, and makes no write, so it is allowed; `N/scriptTypes/restlet` only types entry points.
 */
export const moduleClasses: Readonly<Record<string, ModuleClass>> = {
  "N/action": "writing",
  "N/auth": "writing",
  "N/cache": "writing",
  "N/certificateControl": "writing",
  "N/commerce/promising": "writing",
  "N/commerce/recordView": "allowed",
  "N/commerce/webSite": "allowed",
  "N/commerce/webstore/order": "writing",
  "N/commerce/webstore/shopper": "writing",
  "N/compress": "allowed",
  "N/config": "allowed",
  "N/crypto": "allowed",
  "N/crypto/certificate": "allowed",
  "N/crypto/random": "allowed",
  "N/currency": "allowed",
  "N/currentRecord": "allowed",
  "N/dataStore": "writing",
  "N/dataset": "allowed",
  "N/datasetLink": "allowed",
  "N/documentCapture": "writing",
  "N/email": "writing",
  "N/encode": "allowed",
  "N/error": "allowed",
  "N/file": "writing",
  "N/format": "allowed",
  "N/format/i18n": "allowed",
  "N/http": "writing",
  "N/https": "writing",
  "N/https/clientCertificate": "writing",
  "N/keyControl": "writing",
  "N/llm": "writing",
  "N/log": "allowed",
  "N/machineTranslation": "writing",
  "N/manufacturing/productionCharges": "writing",
  "N/pgp": "allowed",
  "N/piremoval": "writing",
  "N/plugin": "writing",
  "N/portlet": "allowed",
  "N/query": "allowed",
  "N/record": "allowed",
  "N/recordContext": "allowed",
  "N/redirect": "allowed",
  "N/render": "allowed",
  "N/runtime": "allowed",
  "N/scriptTypes/restlet": "allowed",
  "N/search": "allowed",
  "N/sftp": "writing",
  "N/sso": "writing",
  "N/suiteAppInfo": "allowed",
  "N/task": "writing",
  "N/task/accounting/recognition": "writing",
  "N/task/accountMigration": "writing",
  "N/transaction": "writing",
  "N/translation": "allowed",
  "N/ui/dialog": "allowed",
  "N/ui/message": "allowed",
  "N/ui/serverWidget": "allowed",
  "N/url": "allowed",
  "N/util": "allowed",
  "N/workbook": "allowed",
  "N/workflow": "writing",
  "N/xml": "allowed",
};

/** The pseudo-modules AMD passes to a `define` callback; they load no code. */
const amdBuiltins = new Set(["require", "exports", "module"]);

type Token =
  { kind: "string"; value: string } | { kind: "other"; text: string };

/** The words an expression follows, so a slash after one starts a regular expression. */
const keywordsBeforeRegex = new Set([
  "return",
  "typeof",
  "case",
  "in",
  "instanceof",
  "delete",
  "void",
  "throw",
  "new",
  "else",
  "do",
  "default",
  "extends",
]);

/** The words that are a name in one place and a keyword in another, or end a statement without a semicolon. */
const unclearWords = new Set([
  "of",
  "yield",
  "await",
  "break",
  "continue",
  "debugger",
]);

/** The words whose parentheses a statement follows, not an operator. */
const statementHeads = new Set(["if", "while", "for", "with"]);

const wordAt = /[$_\p{ID_Start}](?:[$\p{ID_Continue}]|\u200c|\u200d)*/uy;
/** A number that starts with a digit or a dot. An old octal one (`017`) has no fraction, so a dot after it reads a property. */
const numberAt =
  /0[box][\da-f_]+n?|0[0-7]+(?!\d)|(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:e[+-]?[\d_]+)?n?/iy;
/** What ends a line comment and a regular expression. A quoted string may hold the last two. */
const lineEnd = /[\n\r\u2028\u2029]/;

interface Tokens {
  tokens: Token[];
  /** The first line that cannot be read for certain, so that what comes after it may have been misread. */
  unclearLine?: number;
}

/**
 * Splits JavaScript into string literals and everything else, skipping comments.
 * A template with `${` becomes a non-literal token, then each `${...}` as code in
 * parentheses. A slash that is a division in one reading and starts a regular
 * expression in the other can hide the code after it, so where the tokens before
 * it do not settle that, the line is reported instead of guessed at. A slash that
 * starts a line is one of those: it may start a statement, since a line end can
 * stand for a semicolon. So is text that no valid script holds, since only a
 * misreading leads to it.
 */
function tokenize(source: string): Tokens {
  const tokens: Token[] = [];
  let i = 0;
  let unclearAt: number | undefined;
  const unclear = (at: number) => {
    unclearAt ??= at;
  };
  /** Whether only white space and comments come before this place on its line. */
  let startsLine = true;
  /** For each open `${`, how many braces are open inside it. */
  const templates: number[] = [];
  /** Where each open parenthesis is, and for each closed one, where it opened. */
  const open: number[] = [];
  const opened = new Map<number, number>();
  /** The `++` and `--` tokens that start a line, so they cannot belong to the value before them. */
  const prefixes = new Set<number>();
  const push = (token: Token) => {
    if (token.kind === "other" && token.text === "(") open.push(tokens.length);
    if (token.kind === "other" && token.text === ")") {
      opened.set(tokens.length, open.pop() ?? -1);
    }
    tokens.push(token);
    startsLine = false;
  };
  const other = (text: string) => push({ kind: "other", text });
  const textAt = (at: number) => {
    const token = tokens[at];
    return token?.kind === "other" ? token.text : undefined;
  };
  /** Reads a template's text up to its end, or up to a `${`, whose code the main loop reads. */
  const readTemplate = (resumed: boolean) => {
    const start = i;
    let value = "";
    while (i < source.length && source[i] !== "`") {
      if (source[i] === "$" && source[i + 1] === "{") {
        if (!resumed) other("`");
        other("(");
        templates.push(0);
        i += 2;
        return;
      }
      if (source[i] === "\\") i++;
      value += source[i++] ?? "";
    }
    if (i >= source.length) unclear(start);
    i++;
    if (!resumed) push({ kind: "string", value });
  };
  /** Whether the word at a token is a property's name, not a keyword. */
  const isProperty = (at: number) =>
    textAt(at - 1) === "#" ||
    (textAt(at - 1) === "." && textAt(at - 2) !== ".");
  /** What the slash after a token is. */
  const slashAfter = (at: number): "division" | "regex" | "unclear" => {
    const token = tokens[at];
    if (!token) return "regex";
    if (token.kind === "string") return "division";
    const { text } = token;
    if (/^[$_\p{ID_Start}]/u.test(text)) {
      if (isProperty(at)) return "division";
      if (unclearWords.has(text)) return "unclear";
      return keywordsBeforeRegex.has(text) ? "regex" : "division";
    }
    if (text === ")") {
      let head = (opened.get(at) ?? -1) - 1;
      if (textAt(head) === "await" && textAt(head - 1) === "for") head--;
      return statementHeads.has(textAt(head) ?? "") && !isProperty(head)
        ? "regex"
        : "division";
    }
    if (text === "}") return "unclear";
    // After a value on their line these end it. Before one, what follows is not settled here.
    if (text === "++" || text === "--") {
      return !prefixes.has(at) && slashAfter(at - 1) === "division"
        ? "division"
        : "unclear";
    }
    return text === "]" || text === "0" || text === "/re/"
      ? "division"
      : "regex";
  };
  /** What a slash here is, after the last token. */
  const slashHere = () => {
    const slash = slashAfter(tokens.length - 1);
    return slash === "division" && startsLine ? "unclear" : slash;
  };
  // A first line for a shell is a comment with a syntax of its own.
  if (source.startsWith("#!")) unclear(0);
  while (i < source.length) {
    const start = i;
    const ch = source[i] ?? "";
    const next = source[i + 1];
    wordAt.lastIndex = i;
    const word = wordAt.exec(source)?.[0];
    numberAt.lastIndex = i;
    const number = numberAt.exec(source)?.[0];
    if (/\s/.test(ch)) {
      if (lineEnd.test(ch)) startsLine = true;
      i++;
    } else if (source.startsWith("...", i)) {
      // Before a number: the last dot is not the start of one.
      for (const end = i + 3; i < end; i++) other(".");
    } else if (ch === "/" && next === "/") {
      while (i < source.length && !lineEnd.test(source[i] ?? "")) i++;
    } else if (ch === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      if (end === -1) unclear(start);
      i = end === -1 ? source.length : end + 2;
      if (lineEnd.test(source.slice(start, i))) startsLine = true;
    } else if (
      // Each starts a comment in a script, by an old rule for HTML pages.
      source.startsWith("<!--", i) ||
      (startsLine && source.startsWith("-->", i))
    ) {
      unclear(start);
      i += 3;
    } else if (ch === "`") {
      i++;
      readTemplate(false);
    } else if (ch === "}" && templates.at(-1) === 0) {
      templates.pop();
      other(")");
      i++;
      readTemplate(true);
    } else if (ch === '"' || ch === "'") {
      let value = "";
      i++;
      while (i < source.length && source[i] !== ch) {
        if (source[i] === "\\") {
          value += source[i + 1] ?? "";
          i += source.startsWith("\r\n", i + 1) ? 3 : 2;
          continue;
        }
        if (source[i] === "\n" || source[i] === "\r") break;
        value += source[i];
        i++;
      }
      if (source[i] !== ch) unclear(start);
      i++;
      push({ kind: "string", value });
    } else if (ch === "/" && slashHere() !== "division") {
      if (slashHere() === "unclear") unclear(start);
      let inClass = false;
      i++;
      while (i < source.length && (inClass || source[i] !== "/")) {
        if (source[i] === "\\") i++;
        else if (source[i] === "[") inClass = true;
        else if (source[i] === "]") inClass = false;
        if (lineEnd.test(source[i] ?? "")) break;
        i++;
      }
      if (source[i] !== "/") unclear(start);
      i++;
      while (/[A-Za-z]/.test(source[i] ?? "")) i++;
      other("/re/");
    } else if (word !== undefined) {
      i += word.length;
      other(word);
    } else if (number !== undefined) {
      i += number.length;
      other("0");
    } else if ((ch === "+" || ch === "-") && next === ch) {
      if (startsLine) prefixes.add(tokens.length);
      other(ch + ch);
      i += 2;
    } else {
      // A name can be spelled with an escape, which this does not read.
      if (ch === "\\") unclear(start);
      const depth = templates.length - 1;
      if (depth >= 0 && ch === "{")
        templates[depth] = (templates[depth] ?? 0) + 1;
      if (depth >= 0 && ch === "}")
        templates[depth] = (templates[depth] ?? 0) - 1;
      other(ch);
      i++;
    }
  }
  return {
    tokens,
    ...(unclearAt === undefined
      ? {}
      : {
          unclearLine: source
            .slice(0, unclearAt)
            .split(/\r\n|[\n\r\u2028\u2029]/).length,
        }),
  };
}

export interface ProbeImports {
  /** `define` or `require` when it is used other than by calling it by that name, so what it loads is not in `modules`. */
  aliased?: "define" | "require";
  /** A `define` dependency list or `require` call that names a module without a plain string. */
  dynamic: boolean;
  /** `require` is handed to a callback that is not written inline, so what it calls `require` is not known. */
  handedOn: boolean;
  /** Every module named by a string literal, without repeats. */
  modules: string[];
  /** The first line that cannot be read for certain, so the rest may be wrong. */
  unclearLine?: number;
}

const opens = new Set(["(", "[", "{"]);
const closes = new Set([")", "]", "}"]);

/**
 * The modules a probe's `define` dependencies and `require` calls name. It reads
 * the source without running it, to catch a mistake: a probe written to hide
 * what it loads (through `globalThis` or `eval`, say) can.
 */
export function probeImports(source: string): ProbeImports {
  const { tokens, unclearLine } = tokenize(source);
  const modules: string[] = [];
  let aliased: ProbeImports["aliased"];
  let dynamic = false;
  let handedOn = false;
  /** Where a callback receives `require` under its own name: the one use besides a call that hides nothing. */
  const received = new Set<number>();
  const text = (i: number) => {
    const t = tokens[i];
    return t?.kind === "other" ? t.text : undefined;
  };
  /** The elements of a list from its opening bracket, each as its first token and its length, and where the list closes. */
  const elements = (open: number) => {
    const found: { at: number; length: number }[] = [];
    let i = open + 1;
    while (i < tokens.length && !closes.has(text(i) ?? "")) {
      const at = i;
      let depth = 0;
      for (; i < tokens.length; i++) {
        const s = text(i) ?? "";
        if (opens.has(s)) depth++;
        else if (closes.has(s)) {
          if (depth === 0) break;
          depth--;
        } else if (s === "," && depth === 0) break;
      }
      found.push({ at, length: i - at });
      if (text(i) === ",") i++;
    }
    return { close: i, found };
  };
  /** Whether an argument ends here: nothing may be done to the value before it. */
  const endsArgument = (at: number) => text(at) === "," || text(at) === ")";
  /** Checks that the callback at `at` receives `require`, its parameter number `index`, under that name or not at all. */
  const readCallback = (at: number, index: number) => {
    let i = at;
    // Parentheses around the whole callback, not around an arrow function's parameters.
    while (text(i) === "(") {
      const { close, found } = elements(i);
      const after = text(close + 1);
      if (after === "=" && text(close + 2) === ">") break;
      if (found.length !== 1 || (after !== "," && after !== ")")) {
        handedOn = true;
        return;
      }
      i++;
    }
    if (text(i) === "{") {
      if (!endsArgument(elements(i).close + 1)) handedOn = true;
      return;
    }
    if (text(i) === "async") i++;
    if (text(i) === "function") {
      while (i < tokens.length && text(i) !== "(") i++;
      // Not called there, which would give what it returns.
      const body = elements(i).close + 1;
      if (!endsArgument(elements(body).close + 1)) handedOn = true;
    }
    let params = [{ at: i, length: 1 }];
    if (text(i) === "(") params = elements(i).found;
    else if (text(i + 1) !== "=" || text(i + 2) !== ">") {
      handedOn = true;
      return;
    }
    const param = params[index];
    if (param?.length === 1 && text(param.at) === "require") {
      received.add(param.at);
    } else if (param || params.some((p) => text(p.at) === "."))
      aliased = "require";
  };
  /** Reads a `[...]` list from its `[`: a lone string is a module, anything else is dynamic. The callback after it may receive `require`. */
  const readList = (start: number) => {
    const { close, found } = elements(start);
    if (!endsArgument(close + 1)) dynamic = true;
    for (const [index, { at, length }] of found.entries()) {
      const first = tokens[at];
      if (length === 1 && first?.kind === "string") {
        modules.push(first.value);
        if (first.value === "require" && text(close + 1) === ",") {
          readCallback(close + 2, index);
        }
      } else if (length > 0) dynamic = true;
    }
  };
  for (let i = 0; i < tokens.length; i++) {
    const name = text(i);
    const before = text(i - 1);
    if (
      (name !== "define" && name !== "require") ||
      (before === "." && text(i - 2) !== ".")
    ) {
      continue;
    }
    const next = text(i + 1);
    if (next !== "(") {
      const isKey = next === ":" && (before === "{" || before === ",");
      const isTypeof =
        before === "typeof" && next !== "." && next !== "[" && next !== "?";
      // `define.amd` is how a module that also runs elsewhere asks for AMD.
      const isAmd = name === "define" && next === "." && text(i + 2) === "amd";
      if (!received.has(i) && !isKey && !isTypeof && !isAmd) aliased = name;
      continue;
    }
    let at = i + 2;
    if (name === "define") {
      if (tokens[at]?.kind === "string" && text(at + 1) === ",") at += 2;
      if (text(at) === "[") readList(at);
      else {
        const t = text(at);
        const callback =
          t === "(" ||
          t === "{" ||
          t === "function" ||
          t === "async" ||
          (t !== undefined && /^[A-Za-z_$]/.test(t) && text(at + 1) === "=");
        if (!callback) dynamic = true;
        // Without a dependency list the callback receives `require` first.
        else readCallback(at, 0);
      }
    } else {
      const first = tokens[at];
      if (text(at) === "[") readList(at);
      else if (first?.kind === "string" && endsArgument(at + 1)) {
        modules.push(first.value);
        if (first.value === "require") aliased = "require";
      } else dynamic = true;
    }
  }
  return {
    ...(aliased === undefined ? {} : { aliased }),
    dynamic,
    handedOn,
    modules: [...new Set(modules)],
    ...(unclearLine === undefined ? {} : { unclearLine }),
  };
}

/** A pre-filled new-issue link asking for a module to be classified. It carries the module name and the package version only; the package never sends it. */
export const classifyIssueUrl = (module: string) => {
  const query = new URLSearchParams({
    body: `Module: ${module}\nPackage version: ${packageVersion}\n\nPlease classify this module as allowed or writing for a probe that does not write.`,
    title: `Classify ${module}`,
  });
  return `https://github.com/nemchik/suitescript-verify/issues/new?${query}`;
};

/** A module name safe to put in the issue link: a plain `N/` path. */
const linkable = /^N\/[A-Za-z0-9/]{1,60}$/;

const addTag = "add @writes (or a permission level above VIEW) to the probe";

/** Why a probe that cannot be read for certain is refused, and what to write instead. */
const unclearText = (line: number) =>
  `cannot be read for certain at line ${line}, so what it loads cannot be checked. Usual causes are a slash right after a closing brace or at the start of a line, and a quote that is not closed: put the regular expression in a const, or the division on one line, in parentheses`;

/** What stops a probe that does not write from using the modules it imports. */
export function moduleProblems(
  slug: string,
  { aliased, dynamic, handedOn, modules, unclearLine }: ProbeImports,
): string[] {
  const problems: string[] = [];
  if (unclearLine !== undefined) {
    problems.push(`${slug} ${unclearText(unclearLine)}, or ${addTag}.`);
  }
  for (const name of modules) {
    if (amdBuiltins.has(name)) continue;
    const kind = Object.hasOwn(moduleClasses, name)
      ? moduleClasses[name]
      : undefined;
    if (kind === "allowed") continue;
    if (kind === "writing") {
      problems.push(
        `${slug} imports ${name}, which can write, but declares neither @writes nor a @permission above VIEW. Either ${addTag}, or remove the import.`,
      );
    } else if (linkable.test(name)) {
      problems.push(
        `${slug} imports ${name}, which the package does not know, so it counts as writing. Ask the person to open this issue so the module can be classified (the package never posts it): ${classifyIssueUrl(name)}`,
      );
    } else {
      problems.push(
        `${slug} imports "${name}", which is not a known N/ module, and a probe that does not write may import only allowed N/ modules. Either ${addTag}, or remove the import.`,
      );
    }
  }
  if (dynamic) {
    problems.push(
      `${slug} names a module in define or require with a name that is not a literal string, so it cannot be checked. Write each module name as a string literal, or ${addTag}.`,
    );
  }
  if (handedOn) {
    problems.push(
      `${slug} hands require to a callback that is not written inline in define (a named function, say), so what it loads cannot be checked. Write the callback inline, name the parameter that receives it require and call require("N/...") directly, or ${addTag}.`,
    );
  }
  if (aliased) {
    problems.push(
      `${slug} uses ${aliased} other than by calling it by that name (it is renamed, stored, passed on or used through a property), so what it loads cannot be checked. Call ${aliased === "define" ? 'define(["N/..."], ...) directly' : 'require("N/...") directly, naming the parameter that receives it require'}, or ${addTag}.`,
    );
  }
  return problems;
}
