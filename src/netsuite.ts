import { createPrivateKey, sign } from "node:crypto";

/** The script types deployed for a runner id: the runner (`rl`), the Suitelet host (`sl`) and the RESTlet host (`rh`: `rl` is the runner's). */
export type ScriptType = "rl" | "sl" | "rh";

const scriptFiles = {
  rh: { file: "restlethost.js", title: "ssv restlet" },
  rl: { file: "restlet.js", title: "ssv runner" },
  sl: { file: "suitelet.js", title: "ssv suitelet" },
} as const;

/**
 * The names a script of `type` takes from the runner id: the script and
 * deployment ids (ending in the type), the File Cabinet folder the runner and
 * its hosts share, the script file and the name shown in the account (at most
 * 37 characters). Each fits the platform's 40 characters with an id of up to
 * 24.
 */
export const scriptNames = (runnerId: string, type: ScriptType) => ({
  deployId: `customdeploy_${runnerId}_${type}`,
  file: scriptFiles[type].file,
  folder: runnerId.replaceAll("_", "-"),
  scriptId: `customscript_${runnerId}_${type}`,
  title: `${scriptFiles[type].title} ${runnerId}`,
});

/**
 * The runner a generated object file belongs to, from its name: its id, and
 * whether 1.x wrote it (the `_runner` suffix). The runner's own object (`_rl`)
 * its Suitelet host's (`_sl`) and its RESTlet host's (`_rh`) all belong to it. Undefined for any other
 * file.
 */
export function runnerOfObjectFile(
  file: string,
): { id: string; legacy: boolean } | undefined {
  const match = /^customscript_([a-z0-9_]+)_(rl|sl|rh|runner)\.xml$/.exec(file);
  return match?.[1] === undefined
    ? undefined
    : { id: match[1], legacy: match[2] === "runner" };
}

const host = (account: string) =>
  account.trim().toLowerCase().replace(/_/g, "-");

export const tokenUrl = (account: string) =>
  `https://${host(account)}.suitetalk.api.netsuite.com/services/rest/auth/oauth2/v1/token`;

export const restletUrl = (account: string, runnerId: string) => {
  const { deployId, scriptId } = scriptNames(runnerId, "rl");
  return `https://${host(account)}.restlets.api.netsuite.com/app/site/hosting/restlet.nl?script=${scriptId}&deploy=${deployId}`;
};

/** The REST Web Services SuiteQL endpoint. */
export const suiteqlUrl = (account: string) =>
  `https://${host(account)}.suitetalk.api.netsuite.com/services/rest/query/v1/suiteql`;

const base64url = (data: Buffer | string) =>
  Buffer.from(data).toString("base64url");

/** The signed JWT NetSuite's OAuth 2.0 client credentials flow expects: ES256 with an EC P-256 key. */
export function clientAssertion(options: {
  certificateId: string;
  clientId: string;
  now?: number;
  privateKeyPem: string;
  /** The token's scope; `restlets` unless a caller needs another (SuiteQL needs `rest_webservices`). */
  scope?: string;
  tokenEndpoint: string;
}): string {
  const key = createPrivateKey(options.privateKeyPem);
  const curve = key.asymmetricKeyDetails?.namedCurve;
  if (key.asymmetricKeyType !== "ec" || curve !== "prime256v1") {
    throw new Error(
      "The runner private key must be an EC P-256 key (ES256). Generate one with `suitescript-verify certificate`.",
    );
  }
  const iat = Math.floor((options.now ?? Date.now()) / 1000);
  const header = { alg: "ES256", kid: options.certificateId, typ: "JWT" };
  const claims = {
    aud: options.tokenEndpoint,
    exp: iat + 55 * 60,
    iat,
    iss: options.clientId,
    scope: options.scope ?? "restlets",
  };
  const input = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(claims))}`;
  const signature = sign("sha256", Buffer.from(input), {
    dsaEncoding: "ieee-p1363",
    key,
  });
  return `${input}.${base64url(signature)}`;
}

/** The start of a word, also right after a JSON escape (`\n`, `\u0001`), whose last character would hide it: the text is often raw JSON. */
const start = String.raw`(?:\b|(?<=\\(?:[bfnrt]|u[\da-fA-F]{4})))`;

/** The `_` or `-` of an account number, as it is, URL-encoded any number of times or as a JSON escape. */
const separator = String.raw`(?:[_-]|(?:%(?:25)*|\\+u00)(?:5f|2d))`;

/** Each match is replaced whole. The order matters: an email can hold a host, and a host an account number. */
const identifierPatterns: Array<[string, RegExp]> = [
  ["an email address", /(?<![\w.+-])[\w.+-]+@[\w-]+\.[\w.-]+/g],
  ["a NetSuite host", /(?<![a-z0-9.-])[a-z0-9-]+\.[a-z0-9.-]*netsuite\.com/gi],
  [
    "an account number",
    new RegExp(String.raw`${start}\d{5,8}[_-](?:SB|RP|TSTDRV)\w*\b`, "gi"),
  ],
  // Whatever is beside it (a letter, `_`, `%5F`): the ending is stricter, so few names with a date in them look like one.
  [
    "an account number",
    new RegExp(
      String.raw`\d{5,12}${separator}(?:(?:SB|RP)\d+|RP(?![a-z])|TSTDRV)`,
      "gi",
    ),
  ],
  ["an account number", /TSTDRV\d+/gi],
  // Tried once for each run of word characters and hyphens, and only when two dots follow as in a JWT. Tried at each `eyJ`, it would read the rest of the run every time, which takes minutes on a long one.
  [
    "a JWT",
    new RegExp(
      String.raw`(?<![\w-])(?=[\w-]+\.[\w-]{10,}\.)[\w-]*?${start}eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]*`,
      "g",
    ),
  ],
  ["a long hex token", new RegExp(String.raw`${start}[a-f0-9]{40,}\b`, "gi")],
  [
    "a PEM block",
    /-----BEGIN [A-Z ]+-----[\s\S]*?(?:-----END [A-Z ]+-----|$)/g,
  ],
];

/**
 * Fields seen in a serialised record at 2026.2: the user, the role, and a key
 * that holds both and the account. Only the names are looked for, since no
 * encoding changes them; the case is exact, because NLUserError is a real error.
 */
const recordFields = /nluser|nlrole|_eml_nkey_/;

/** The part of a scrubbed text a message shows. Never cut a text before it is scrubbed: a cut can split an identifier, or drop the field that gives a record away. */
export const cutShown = (text: string) => text.slice(0, 1000);

export interface KnownIds {
  account?: string;
  certificateId?: string;
  clientId?: string;
  sdfCertificateId?: string;
}

/**
 * Replaces the configured account, client and certificate ids with
 * placeholders, then anything that still looks like an identifier, which
 * `problems` reports. Callers printing or writing output fail closed when
 * `problems` is not empty; one showing an error message shows `text`.
 */
export function scrubIds(
  text: string,
  known: KnownIds,
): { problems: string[]; text: string } {
  let out = text;
  const replacements: Array<[string | undefined, string]> = [
    [known.account, "<ACCOUNT>"],
    [known.clientId, "<CLIENT-ID>"],
    [known.certificateId, "<CERTIFICATE-ID>"],
    [known.sdfCertificateId, "<SDF-CERTIFICATE-ID>"],
  ];
  for (const [value, placeholder] of replacements) {
    if (value && value.length >= 4) {
      out = out.split(value).join(placeholder);
      out = out.split(value.toLowerCase()).join(placeholder);
      out = out.split(value.replace(/_/g, "-").toLowerCase()).join(placeholder);
    }
  }
  const problems = new Set<string>();
  for (const [label, pattern] of identifierPatterns) {
    const before = out;
    out = out.replace(pattern, `<${label}>`);
    if (out !== before) {
      problems.add(`the output looks like it contains ${label}`);
    }
  }
  return { problems: [...problems], text: out };
}

/** `scrubIds`, and withholds the whole text when it names a serialised record's fields: with its ids replaced, a record still holds the account's own. */
export function scrub(
  text: string,
  known: KnownIds,
): { problems: string[]; text: string } {
  if (!recordFields.test(text)) return scrubIds(text, known);
  const problem =
    "the output names nluser, nlrole or _eml_nkey_, the fields of a serialised NetSuite record, which holds ids of the user, the role and the account. Return plain values from the probe (a field's value, a count, an error's name and message), never a record or what a setter returned, and rename a key of your own that has one of these names";
  return { problems: [problem], text: `(withheld: ${problem})` };
}
