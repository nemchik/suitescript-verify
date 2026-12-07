/**
 * How a project installs the SuiteCloud CLI, worded once for every message
 * that says so. The CLI's postinstall shows Oracle's license and downloads the
 * SDK jar; npm 12.2.3 skipped it until it was approved, and approving is the
 * person's, like the license.
 */

/** The two commands that approve and run the CLI's postinstall. */
export const approveCliScriptCommands =
  "npm install-scripts approve @oracle/suitecloud-cli, then npm rebuild @oracle/suitecloud-cli";

const olderNpm = "On an npm without the install-scripts command";

/** The whole install, approval included, as sentences ending in a full stop. */
export const installCliSteps = `npm install --save-dev @oracle/suitecloud-cli, then approve its install script: ${approveCliScriptCommands}. ${olderNpm}, skip those two.`;

/** Running the postinstall again: on an npm without install-scripts, a rebuild alone runs it. */
export const rerunCliScriptSteps = `${approveCliScriptCommands}. ${olderNpm}, run npm rebuild @oracle/suitecloud-cli alone.`;
