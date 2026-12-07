/**
 * How a project installs the SuiteCloud CLI, worded once for every message
 * that says so. The CLI's postinstall shows Oracle's license and downloads the
 * SDK jar; npm 12 blocks it until the person approves it, and approving is
 * theirs, like the license.
 */

/** The two commands that approve and run the CLI's postinstall. */
export const approveCliScriptCommands =
  "npm install-scripts approve @oracle/suitecloud-cli, then npm rebuild @oracle/suitecloud-cli";

/** The whole install, approval included, as sentences ending in a full stop. */
export const installCliSteps = `npm install --save-dev @oracle/suitecloud-cli, then approve its install script: ${approveCliScriptCommands}. On an npm without the install-scripts command, skip those two.`;

/** Running the postinstall again: on an npm without install-scripts, a rebuild alone runs it. */
export const rerunCliScriptSteps = `${approveCliScriptCommands}. On an npm without the install-scripts command, run npm rebuild @oracle/suitecloud-cli alone.`;
