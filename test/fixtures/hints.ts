// The SuiteCloud CLI hints, written out here rather than imported from `src`,
// so a test can disagree with the code.

/** The install hint: install, approve its install script, rebuild, and the older-npm case. */
export const installCliHint =
  /npm install --save-dev @oracle\/suitecloud-cli, then approve its install script: npm install-scripts approve @oracle\/suitecloud-cli, then npm rebuild @oracle\/suitecloud-cli\. On an npm without the install-scripts command, skip those two\./;

/** The rerun hint doctor's SDK jar check gives: approve and rebuild, or a rebuild alone on an older npm. */
export const rerunCliHint =
  /npm install-scripts approve @oracle\/suitecloud-cli, then npm rebuild @oracle\/suitecloud-cli\. On an npm without the install-scripts command, run npm rebuild @oracle\/suitecloud-cli alone\./;
