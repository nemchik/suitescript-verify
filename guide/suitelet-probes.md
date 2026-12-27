# Suitelet probes

A probe that declares `@scriptType Suitelet` runs in the **Suitelet host**, a Suitelet deployed beside the runner.

## The probe and its context

It exports `run(params, context)`, with the same declared parameters as a RESTlet probe:

- `context.request` holds only `method` and `parameters` (the declared parameters). The request's headers, cookies and body are never shown, so a probe cannot return them.
- `context.response` records every write, page, file and header call (`write`, `writeLine`, `writePage`, `writeFile`, `renderPdf`, `setCdnCacheable`, `setHeader`, `addHeader`). Nothing reaches the real response until the probe returns. `getHeader` and `headers` answer from what it recorded. A header set after a write still arrives.
- `sendRedirect` is refused: `requestSuitelet` follows a redirect, so the runner would see the page it leads to (often the login page), never the redirect. A redirect cannot be probed this way.
- The host runs in the `SUITELET` execution context under the execution role of its slot: exactly the permissions the probe declares with `@permission` (see [Permissions](probes.md#permissions)), and the runner's role never.

## Response modes

When the probe returns, the host answers in one of two modes. `run` does not print the mode: a `result` means `wrapped`, a `response` means `own`.

| The probe                                   | Mode      | What `run` reports                                                                                            |
| ------------------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------- |
| Returns a value and makes no response calls | `wrapped` | `result`, like a RESTlet probe, compared with its expected output the same way                                |
| Makes response calls and returns nothing    | `own`     | `response`: `{ status, headers, body }` of the HTTP response the runner saw, with the calls replayed in order |
| Does both                                   | error     | `the probe both wrote a response and returned a value`                                                        |
| Throws, before or after writing             | `wrapped` | `result` is `THROWS: <name>: <message>`; nothing it wrote is replayed                                         |
| Makes a call the real response refuses      | `wrapped` | `THROWS: <name>: <message>` for the refused call, or an error when replayed output came first (see below)     |

A thrown value that is not an error is reported by its kind and value instead of a name and message (see [Probes that return a Promise](probes.md#probes-that-return-a-promise)).

```js
/**
 * @scriptType Suitelet
 */
define([], () => ({
    run: (params, { response }) => {
        response.addHeader({
            name: "Set-Cookie",
            value: "sv_flavor=sweet; Path=/",
        });
        response.write({ output: "<p>hello</p>" });
    },
}));
```

A Suitelet probe that returns a Promise (see [Probes that return a Promise](probes.md#probes-that-return-a-promise)) is judged by the table once it settles: a resolved value is `wrapped`, response calls with `undefined` are `own`, and both is refused. A rejection is `wrapped` and the calls recorded before it are discarded, like a `THROWS`. The recorder is sealed when the Promise settles, so a response call a stray continuation makes later is ignored.

## Errors

The host names the mode in an `X-SSV-Mode` header, and the runner reads the body as JSON only when it says `wrapped`. An answer without it is reported as an error, never read. The errors particular to Suitelet probes:

| Error                                                  | Raised by                            | Cause and fix                                                                                                                                                                              |
| ------------------------------------------------------ | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `SSV_RESERVED_HEADER`                                  | The probe's `setHeader`, `addHeader` | The probe set an `X-SSV-` header, such as `X-SSV-Mode` or `X-SSV-Headers` (in any case). Only the host sets them; reported as `THROWS`.                                                    |
| `SSV_REDIRECT_REFUSED`                                 | The probe's `sendRedirect`           | `requestSuitelet` follows redirects, so a redirect cannot be probed; reported as `THROWS`.                                                                                                 |
| `the probe both wrote a response and returned a value` | The host                             | A Suitelet probe writes its own response or returns a value, never both. Drop the return value or the response calls.                                                                      |
| `THROWS` from a replayed call                          | The real response, during replay     | A recorded call the real response refused. Replayed output cannot be taken back, so when some came first, `run` reports a `wrapped` body that is not JSON instead: an error, not a result. |
| `UNKNOWN_PARAM`                                        | `requestSuitelet`                    | Its answer to a `params` option. The runner never passes one: it sends the parameters in `urlParams`.                                                                                      |
| `UNEXPECTED_ERROR`                                     | `requestSuitelet`                    | The generic error it gives for a script that does not exist. See [Troubleshooting](troubleshooting.md#a-suitelet-probe-reports-that-the-suitelet-host-call-failed).                        |

## Headers in an own response

For an `own` response, the runner reports only headers that are safe to commit, since `run` output and expected outputs may be committed (the CLI applies the same value rules again):

- **Platform headers: only the content ones.** Of the headers NetSuite adds, only `Content-Type`, `Content-Disposition`, `Content-Language`, `Content-Encoding` and `Cache-Control` are kept. Every other one is dropped and never reported: per-call ids and routing (`Date`, `Akamai-GRN`, `X-N-OperationId`, `X-Cache`, `Via`, any other `X-NS...` header), the platform's `Set-Cookie` and its security headers (`X-Content-Type-Options`, `Strict-Transport-Security`, `Vary`, `Expires`). They are dropped on purpose, so their absence in the output says nothing about what NetSuite sends.
- **The probe's own headers: every one it set.** Through `requestSuitelet` the runner sees only the first value of each header name: in a sandbox run at NetSuite 2026.2, a second `addHeader` value and a probe's `Set-Cookie` never arrived, and only the platform's session cookie did. Whether NetSuite sends the later values to a browser is unverified. The host now also lists the probe's header calls in an `X-SSV-Headers` header (`setHeader` replacing a name's values, `addHeader` appending), and the runner reports each name from that list, replacing the platform's value (confirmed in a sandbox at NetSuite 2026.2). So a probe that needs to see the platform's value of a header must not set that header: a probe that sets `Content-Type: text/html` is reported with `text/html`, though NetSuite sent `text/html;charset=utf-8` at 2026.2. A missing or malformed list leaves only the platform's content headers. The host's `X-SSV-` headers are never reported.
- **Credential-like values are redacted.** A probe header named `Authorization`, `Proxy-Authorization` or `Cookie`, or whose name contains `token`, `secret`, `session`, `password`, `auth`, `key`, `csrf`, `sign`, `hmac`, `credential`, `nonce` or `jwt` (in any case), is reported as `<redacted>`, and so is the file name in a `Content-Disposition` (`filename=<redacted>`, `filename*=<redacted>`). The name pattern is a backstop, not a guarantee: a probe never sets a header holding a real credential or customer value.
- **Cookies are redacted.** Each `Set-Cookie` cookie the probe set becomes `<name>=<redacted>`, unless its name starts with `sv_`, which is reported whole: an `sv_` cookie never holds a real credential or customer value. A probe that needs to show a value writes it into the body or an `sv_` cookie.
- **One lower-cased key per header.** The runner saw two or three casings of each name from `requestSuitelet` at NetSuite 2026.2; values that differ are kept as a list.
- **NetSuite's HTML trailer is dropped.** The trailing `<!-- ... -->` comments of a `text/html` body, which name the host, the account and the user's email, are removed.
- **A long body is cut last.** The runner sends the whole body, `run` checks all of it, and only then cuts it at 64 KB (65,536 characters), when the response carries `"truncated": true`. So an identifier after the first 64 KB refuses the output too.
- **The scrubber still applies**, as for any probe: a header, an `sv_` cookie or a body that names the account is refused, not printed.

## How the runner reaches the host

The runner stays the only entry point, because the machine-to-machine token reaches RESTlets and no Oracle page says it reaches Suitelets. For a Suitelet probe it checks the parameters, then calls the host from inside the account with `N/https.requestSuitelet` (10 governance units), passing `scriptId` (the host's `_sl` id), `deploymentId` (the probe's slot, `_s0` to `_sz`) and `urlParams` holding the probe name (`probe`) and the parameters as one JSON string (`params`); it rejects a `params` option and `external: true`.

- Each of the host's deployments is never available without login (`isonline` F), its audience is only the runner's role (`allroles` F), and its status is released. Oracle says `requestSuitelet` works only for authenticated users in trusted contexts, so no anonymous URL is needed.
- Like the runner, the host refuses outside a sandbox, runs only the Suitelet probes generated into its own fixed list, checks the parameters again, and reports a throw as `THROWS: <name>: <message>`. It also refuses a probe reached through a slot whose permission set is not the probe's.
- A failed or unexpected answer from the host is reported, never thrown: `run` stops with `The runner reported an error:` and what the runner saw. See [Troubleshooting](troubleshooting.md#a-suitelet-probe-reports-that-the-suitelet-host-call-failed).
