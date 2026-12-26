import { relative } from "node:path";
import { isSuitelet, type Probe } from "./probes.ts";
import type { Usage } from "./usage.ts";

/** A draft's title and its Explanation and Decision: the parts a person fills in. */
const draftTitle = "# TODO(verify): what was verified";
const draftEnd = `## Explanation

TODO(verify): what the results mean, and how they relate to what each source claims.

## Decision

TODO(verify): what was decided because of the results.
`;

/** Whether a results page is still a draft nobody has filled in: its title, Explanation and Decision are as the draft wrote them. The rest a new run writes again. */
export function isUntouchedDraft(page: string): boolean {
  const text = page.replaceAll("\r\n", "\n");
  return (
    text.startsWith(`${draftTitle}\n`) &&
    text.trimEnd().endsWith(`\n${draftEnd.trimEnd()}`)
  );
}

/** A draft results page: the test, the NetSuite version, the results, and empty explanation and decision sections for a person to fill in. */
export function resultsDraft(options: {
  date: string;
  output: unknown;
  /** The execution role's level for each permission key the probe declared, shown beside the output. */
  permissions?: Record<string, string>;
  probe: Probe;
  probeFile: string;
  /** The project's root: the Probe line names the probe by its path from here. */
  project: string;
  resultsDir: string;
  scriptSource: string;
  /** The governance usage the runner reported: shown beside the output, never part of an expectation. */
  usage?: Usage;
  version: string;
}): string {
  const probeFrom = (dir: string) =>
    relative(dir, options.probeFile).replaceAll("\\", "/");
  return `${draftTitle}

- **NetSuite version:** ${options.version}
- **Account type:** sandbox
- **Date:** ${options.date}
- **Method:** ${
    isSuitelet(options.probe)
      ? "deployed Suitelet (the suitescript-verify Suitelet host, called by the runner)"
      : "deployed RESTlet (the suitescript-verify runner)"
  }
- **Probe:** [${probeFrom(options.project)}](${probeFrom(options.resultsDir)})

## Test

\`\`\`js
${options.scriptSource.trimEnd()}
\`\`\`

## Results

\`\`\`json
${JSON.stringify(options.output, null, 2)}
\`\`\`
${
  options.permissions === undefined ||
  Object.keys(options.permissions).length === 0
    ? ""
    : `
Permissions (the level the probe's execution role held of each key it declared, read in the host):

\`\`\`json
${JSON.stringify(options.permissions, null, 2)}
\`\`\`
`
}${
  options.usage === undefined
    ? ""
    : `
Usage (governance units remaining before and after the run; information only, never part of the expected output):

\`\`\`json
${JSON.stringify(options.usage, null, 2)}
\`\`\`
`
}
${draftEnd}`;
}
