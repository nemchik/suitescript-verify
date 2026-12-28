# suitescript-verify

[![npm version](https://img.shields.io/npm/v/suitescript-verify)](https://www.npmjs.com/package/suitescript-verify)
[![CI](https://img.shields.io/github/actions/workflow/status/nemchik/suitescript-verify/ci.yml?branch=main&label=CI)](https://github.com/nemchik/suitescript-verify/actions/workflows/ci.yml)
[![license](https://img.shields.io/npm/l/suitescript-verify)](LICENSE)

Run probes in a NetSuite **sandbox** to verify what SuiteScript modules do, from a CLI that is safe to hand to an agent: sandbox only, a person approves every write at a terminal, and output is scrubbed of identifiers.

**Agents:** read [guide/agents.md](guide/agents.md) (`suitescript-verify guide agents`) before running anything.

**Note:** this package never accepts Oracle's SuiteCloud license. Install `@oracle/suitecloud-cli` in your project, approve its install script and accept the license yourself (see [Setup](guide/setup.md#doing-it-by-hand), step 2, which also covers an npm without the `install-scripts` command).

## Install

```sh
npm install --save-dev suitescript-verify @oracle/suitecloud-cli
npm install-scripts approve @oracle/suitecloud-cli
npm rebuild @oracle/suitecloud-cli
npx suitescript-verify help
```

## Quick start

Run these at your own terminal:

1. `npx suitescript-verify init` scaffolds the folders and offers to continue into `setup`.
2. `npx suitescript-verify setup` walks through the certificates, the sandbox checklist and your ids, offers the first deploy and ends with `doctor`.
3. `npx suitescript-verify doctor` checks every step and the deployed runner. It only reads, so run it whenever something looks wrong.
4. `npx suitescript-verify run <probe>` runs a probe you wrote (see [Probes](guide/probes.md)).

## Guide

This README and the `guide/` folder ship with each version. The copy installed with your version is the authority, not the newer text that links on npmjs.com lead to. `suitescript-verify guide` prints it, with no path to find: the README with no name, or a guide file by its name, such as `suitescript-verify guide troubleshooting`.

- [For agents](guide/agents.md) (`suitescript-verify guide agents`): the rules an agent follows, read first
- [Verification method](guide/verification-method.md) (`suitescript-verify guide verification-method`): when to verify, how, and how to record it
- [Setup](guide/setup.md) (`suitescript-verify guide setup`): `init`, the guided `setup` or each step by hand, every `SUITESCRIPT_VERIFY_` setting, and upgrading from 2.x and 1.x
- [Deploy](guide/deploy.md) (`suitescript-verify guide deploy`): put the runner in the sandbox, and clean up
- [Probes](guide/probes.md) (`suitescript-verify guide probes`): write and run them, and what the guardrails do not stop
- [Suitelet probes](guide/suitelet-probes.md) (`suitescript-verify guide suitelet-probes`): probes that run in the Suitelet host
- [User Event probes](guide/user-event-probes.md) (`suitescript-verify guide user-event-probes`): probes that run in an event of a scratch record
- [Troubleshooting](guide/troubleshooting.md) (`suitescript-verify guide troubleshooting`): by symptom, and adding a lesson

## License

MIT
