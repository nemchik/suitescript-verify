/**
 * The SuiteCloud CLI install hint every message gives: install, approve its
 * install script, rebuild, and what an older npm does instead. Written out
 * here, not imported from `src`, so a test can disagree with the code.
 */
export const installCliHint =
  /npm install --save-dev @oracle\/suitecloud-cli, then approve its install script: npm install-scripts approve @oracle\/suitecloud-cli, then npm rebuild @oracle\/suitecloud-cli\. On an npm without the install-scripts command, skip those two\./;
