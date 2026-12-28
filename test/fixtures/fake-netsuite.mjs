// Preloaded into the CLI under test (NODE_OPTIONS=--import): replaces fetch with
// canned NetSuite answers, so no test reaches a network or an account. With no
// FAKE_NETSUITE_SCRIPT (or a missing file), every call fails as an unreachable
// host would. The script is read on every call, so a fake deploy in the same
// run can change what the runner answers. With FAKE_SANDBOX (a project's folder),
// the token and the runner's answer come from that project's fake sandbox (see
// sandbox.ts) unless the script types them. A typed answer to a probe gets the
// hash of the probe's file in the project, as from a runner deployed from it,
// unless the script says the answer is `exact`.
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const unreachable = { body: "no fake answer", status: 599 };
const sandbox = process.env.FAKE_SANDBOX;
const answers = () => {
  const file = process.env.FAKE_NETSUITE_SCRIPT;
  if (file && existsSync(file)) return JSON.parse(readFileSync(file, "utf8"));
  return sandbox ? {} : { restlet: unreachable, token: unreachable };
};
const token = { body: { access_token: "tok-abc" }, status: 200 };
const fromSandbox = async (url, body) =>
  (await import("./sandbox.ts")).answerRestlet(sandbox, url, body);
/** A typed answer with the hash a deploy from the project's files bakes into the runner. */
const fromDeployed = (answer, request) => {
  const { probe } = request ? JSON.parse(request) : {};
  const { body } = answer;
  if (!sandbox || !probe || answer.exact || typeof body !== "object") {
    return answer;
  }
  // A project nested in a subfolder is run from there, with `--dir .`.
  const file = [join(sandbox, "verification"), process.cwd()]
    .map((dir) => join(dir, "probes", `${probe}.js`))
    .find(existsSync);
  const probeHash = createHash("sha256")
    .update(readFileSync(file, "utf8").replaceAll("\r\n", "\n"))
    .digest("hex")
    .slice(0, 12);
  return { ...answer, body: { ...body, probeHash } };
};

globalThis.fetch = async (url, init = {}) => {
  const body = init.body ? String(init.body) : "";
  if (process.env.FAKE_NETSUITE_LOG) {
    appendFileSync(
      process.env.FAKE_NETSUITE_LOG,
      `${JSON.stringify({ body, dispatcher: Boolean(init.dispatcher), headers: init.headers, url: String(url) })}\n`,
    );
  }
  const script = answers();
  // A SuiteQL call answers with the first `suiteql` entry whose `contains` is in the query.
  const suiteql = () =>
    (script.suiteql ?? []).find((entry) => body.includes(entry.contains))
      ?.answer ?? unreachable;
  const answer = String(url).includes("/oauth2/v1/token")
    ? (script.token ?? (sandbox && token))
    : String(url).includes("/query/v1/suiteql")
      ? suiteql()
      : script.restlet
        ? fromDeployed(script.restlet, body)
        : sandbox && (await fromSandbox(String(url), body));
  // An answer may take a while; the caller gives up through its signal, as a real fetch does.
  if (answer.delayMs) {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, answer.delayMs);
      init.signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(init.signal.reason);
      });
    });
  }
  return new Response(
    typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body),
    { status: answer.status },
  );
};
