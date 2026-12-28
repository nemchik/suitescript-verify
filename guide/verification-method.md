# Verification method

Oracle's skills, type definitions and documentation disagree with each other and sometimes with the platform. A verification is a test run in a NetSuite account that shows what the platform actually does. Where a source's claim about platform behavior and the verified behavior differ, the verified behavior wins.

## When to verify

Verify, or mark the claim **unverified**, whenever you depend on what the platform accepts, rejects or returns, research how a module, method or script type behaves, or find a source that contradicts itself or another. An unverified claim stays marked unverified until a results page settles it. Do not guess a result, and do not mark a claim verified from a paraphrase of documentation: verified means a test ran.

## Methods

Record the method, the NetSuite version (for example `2026.2`; Help > About), and whether the account is a sandbox or production.

| Method                          | Use it for                                                        | Limits                                                                                                                                                                                                |
| ------------------------------- | ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The runner (a deployed RESTlet) | RESTlet, Suitelet and User Event behavior, reads and writes       | Sandbox only; RESTlet, Suitelet and User Event probes only (the last two run in script hosts, which the runner reaches); a person approves every writing probe at deploy                              |
| Browser console                 | Client scripts                                                    | Runs in the browser's engine, so it says nothing about server-only behavior (`typeof performance` differs between the two)                                                                            |
| Script debugger                 | Quick server checks (Customization > Scripting > Script Debugger) | Behaves differently from a deployed script in places (`util.nanoTime` throws there); confirm a surprising result with a deployed script                                                               |
| A deployed script               | The authoritative server result                                   | Upload a script, create the Script record and a Deployment (status Testing, audience yourself) and call it; other script types can behave differently from a RESTlet, so test the type you care about |

In the browser console, open any record page, open the developer tools, load modules with `require` and print the results:

```js
require(["N/util"], function (u) {
    console.log(JSON.stringify({ isArray: u.isArray([]) }));
});
```

For a deployed script, a minimal Suitelet opened from its deployment URL is enough: wrap each check in its own `try/catch` and write the results as JSON (`THROWS: <name>: <message>` for a throw), so one throw does not hide the rest.

**Note:** do not put the account number in a verification, nor an account URL, user, token or the internal id of a real record. They identify a company's account, they are not needed to reproduce a result, and they are a security risk in a public repository. Replace ids with placeholders.

## Which method a claim needs

Oracle's [SuiteScript 2.x Modules](https://docs.oracle.com/en/cloud/saas/netsuite/ns-online-help/chapter_4220488571.html) table says where each module runs (unverified, and possibly wrong in places: it lists `N/error` as server only). By it, probes reach every server-side module function, writes included once a person approves a writing probe at deploy (see [Deploy](deploy.md)); a person reaches only what a probe cannot do: a redirect, and client code. No module runs only in a server script type other than RESTlet or Suitelet, so Map/Reduce, Scheduled, User Event and the others add behavior of their own (entry points, context objects, governance, `runtime.executionContext`), not modules. Client code runs only in a browser, which the runner cannot drive: a headless browser needs a UI login, and the package never creates or stores one.

| A claim about                                                                                                   | Method                                                                                                                                           |
| --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `N/scriptTypes/restlet`, or a server-side module function in no other row                                       | A RESTlet probe (or a Suitelet probe)                                                                                                            |
| `N/ui/serverWidget` pages, or the response, headers and cookies a Suitelet sets                                 | A [Suitelet probe](suitelet-probes.md)                                                                                                           |
| A write (`record.save`, `task.submit`, `email.send`)                                                            | A [writing probe](probes.md#permissions) (`@writes`, or a permission above `VIEW`), against the [scratch area](probes.md#the-scratch-area) first |
| A redirect (`N/redirect`, `sendRedirect`)                                                                       | A deployed script, run by a person: a Suitelet probe [cannot redirect](suitelet-probes.md)                                                       |
| `N/currentRecord`, `N/ui/dialog`, `N/ui/message`, `N/portlet`, or the client side of a module that runs on both | The browser console, or a deployed Client script for its entry points, run by a person                                                           |
| `beforeLoad`, `beforeSubmit` or `afterSubmit` of a User Event script                                            | A [User Event probe](user-event-probes.md), for a save from a Suitelet. A save from another context can skip the event                           |
| The behavior of Map/Reduce, Scheduled or any other type besides RESTlet, Suitelet and User Event                | A deployed script of that type, run by a person (the runner has no host for these types yet)                                                     |

## Documenting a verification

Write one page per verification (lowercase, hyphens, for example `util-each.md`) in your project's results folder. Every section is required: a verification without its test, results and decision is not a verification. `run <probe> --draft` writes the page with the test, NetSuite version and results filled in.

```markdown
# <What was verified>

- **NetSuite version:** 2026.2
- **Account type:** sandbox
- **Date:** YYYY-MM-DD
- **Method:** browser console | script debugger | deployed <script type> | deployed RESTlet (the runner) | deployed RESTlet (the RESTlet host, called by the runner through the Suitelet host) | deployed Suitelet (the Suitelet host, called by the runner) | deployed User Event script (the User Event host, run by a scratch record that the Suitelet host saves)
- **Probe:** the path to the probe, when there is one

## Test

The script, verbatim, so anyone can run it again.

## Results

The raw output, including error messages.

## Explanation

What the results mean, and how they relate to what each source claims.

## Decision

What was decided because of the results.
```
