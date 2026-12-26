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

const identifierPatterns: Array<[string, RegExp]> = [
  ["an account number", /\b\d{5,8}[_-](?:SB|RP|TSTDRV)\w*\b/i],
  ["an account number", /\bTSTDRV\d+\b/i],
  ["a NetSuite host", /(?<![a-z0-9.-])[a-z0-9-]+\.[a-z0-9.-]*netsuite\.com/i],
  ["a JWT", /\beyJ[\w-]{10,}\.[\w-]{10,}\./],
  ["a long hex token", /\b[a-f0-9]{40,}\b/i],
  ["a PEM block", /-----BEGIN [A-Z ]+-----/],
  ["an email address", /(?<![\w.+-])[\w.+-]+@[\w-]+\.[\w.-]+/],
];

/** Fields NetSuite puts in every serialised record: the user, the role, and a key that holds both and the account. */
const recordMarker = "(?:nluser|nlrole|_eml_nkey_)";
/** A quote as it is, or escaped by any number of JSON strings, HTML or a URL. */
const quote = String.raw`(?:(?:\\|%5C)*(?:["']|u0022|&quot;|&#34;|%22))`;
/**
 * A serialised record, found by a marker that carries a value: a quoted key, a
 * quoted name then its id in a list, or a bare name set to an id. A marker that
 * is only named (a list of field ids, a sentence, the probe's source) is not one.
 */
const serialisedRecord = [
  `${quote}${recordMarker}${quote}(?::|%3A)`,
  String.raw`${recordMarker}${quote}\s*(?:,|%2C)\s*${quote}?-?\d`,
  String.raw`${recordMarker}${quote}?\s*(?:[:=>]|%3[AD])\s*${quote}?-?\d`,
].map((source) => new RegExp(source, "i"));

export interface KnownIds {
  account?: string;
  certificateId?: string;
  clientId?: string;
  sdfCertificateId?: string;
}

/**
 * Replaces the configured account, client and certificate ids with
 * placeholders, then reports anything that still looks like an identifier.
 * Callers fail closed: they print or write nothing when `problems` is not empty.
 * A serialised record is withheld from `text` too, so that a caller showing an
 * error message without reading `problems` cannot print one: replacing ids would
 * leave its record ids and the account's own field ids.
 */
export function scrub(
  text: string,
  known: KnownIds,
): { problems: string[]; text: string } {
  if (serialisedRecord.some((pattern) => pattern.test(text))) {
    const problem =
      "the output holds a serialised NetSuite record, which names the user, the role and the account's own fields. Return plain values from the probe (a field's value, a count, an error's name and message), never a record or what a setter returned";
    return { problems: [problem], text: `(withheld: ${problem})` };
  }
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
  const problems = identifierPatterns
    .filter(([, pattern]) => pattern.test(out))
    .map(([label]) => `the output looks like it contains ${label}`);
  return { problems: [...new Set(problems)], text: out };
}
