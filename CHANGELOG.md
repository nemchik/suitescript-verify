# Changelog

## [3.2.0](https://github.com/nemchik/suitescript-verify/compare/suitescript-verify-v3.1.0...suitescript-verify-v3.2.0) (2026-12-28)


### Features

* run User Event probes on the scratch record ([#202](https://github.com/nemchik/suitescript-verify/issues/202)) ([c9c51dd](https://github.com/nemchik/suitescript-verify/commit/c9c51dd4d27550cd4fe598ff7c500bfcabb9cf86))


### Bug Fixes

* name a Promise that never settles, and add the sandbox answers to the guide ([#204](https://github.com/nemchik/suitescript-verify/issues/204)) ([7f0d186](https://github.com/nemchik/suitescript-verify/commit/7f0d18628d524f2815e9188ad39526df72bd6541))

## [3.1.0](https://github.com/nemchik/suitescript-verify/compare/suitescript-verify-v3.0.3...suitescript-verify-v3.1.0) (2026-12-28)


### Features

* refuse a result from an outdated deployed copy ([#198](https://github.com/nemchik/suitescript-verify/issues/198)) ([ff6b9a2](https://github.com/nemchik/suitescript-verify/commit/ff6b9a2068c37e850b5b0036494439d64ddc1d27)), refs [#163](https://github.com/nemchik/suitescript-verify/issues/163)


### Bug Fixes

* name the RESTlet host in the Method line of its results pages ([#193](https://github.com/nemchik/suitescript-verify/issues/193)) ([d584e37](https://github.com/nemchik/suitescript-verify/commit/d584e37a0b8e2bbd6cee8661706fcb42cb21e040))
* read a probe's modules more exactly, and let no probe problem stop cleanup ([#199](https://github.com/nemchik/suitescript-verify/issues/199)) ([2660c81](https://github.com/nemchik/suitescript-verify/commit/2660c815ec5722488aad32e7a5ad4fa971e63d51))

## [3.0.3](https://github.com/nemchik/suitescript-verify/compare/suitescript-verify-v3.0.2...suitescript-verify-v3.0.3) (2026-12-28)


### Bug Fixes

* keep deploying when Node is switched in another shell ([#188](https://github.com/nemchik/suitescript-verify/issues/188)) ([76f9fec](https://github.com/nemchik/suitescript-verify/commit/76f9fece6be6a2041164c53680104357d1f551ba))
* run every probe through one shared sequence that a probe cannot change ([#192](https://github.com/nemchik/suitescript-verify/issues/192)) ([8a11e74](https://github.com/nemchik/suitescript-verify/commit/8a11e7461a4577a3acf3ba8a9555ab4fea8de3f6))


### Performance Improvements

* make deploys and dry runs faster, and show each phase with its time ([#191](https://github.com/nemchik/suitescript-verify/issues/191)) ([4b8de63](https://github.com/nemchik/suitescript-verify/commit/4b8de63ed217a6197af3357bb6dbce2c49e4d61f))

## [3.0.2](https://github.com/nemchik/suitescript-verify/compare/suitescript-verify-v3.0.1...suitescript-verify-v3.0.2) (2026-12-27)


### Bug Fixes

* check probe output whole and refuse a require that cannot be followed ([#186](https://github.com/nemchik/suitescript-verify/issues/186)) ([b63ad3f](https://github.com/nemchik/suitescript-verify/commit/b63ad3fd721ec48c3b22d4348c332ae16c1f8ed7))
* say clearly what is wrong with a tag, a throw or a refused run ([#183](https://github.com/nemchik/suitescript-verify/issues/183)) ([ae3ab54](https://github.com/nemchik/suitescript-verify/commit/ae3ab54f8cfb4c74584b1c29ed5687a117243d67)), refs [#164](https://github.com/nemchik/suitescript-verify/issues/164)

## [3.0.1](https://github.com/nemchik/suitescript-verify/compare/suitescript-verify-v3.0.0...suitescript-verify-v3.0.1) (2026-12-27)


### Bug Fixes

* generate every deploy step from one read of the project ([#158](https://github.com/nemchik/suitescript-verify/issues/158)) ([dbe27a0](https://github.com/nemchik/suitescript-verify/commit/dbe27a0fe205f54db4923925cfd1056e4b12c6de))
* refuse probe output that holds a serialised record ([#155](https://github.com/nemchik/suitescript-verify/issues/155)) ([8cfa254](https://github.com/nemchik/suitescript-verify/commit/8cfa25467ea1803720c3da8ba67c83f8bd7778f0))
* refuse to deploy with an SDF login for another account ([#159](https://github.com/nemchik/suitescript-verify/issues/159)) ([fee5dbd](https://github.com/nemchik/suitescript-verify/commit/fee5dbd9a885b50fca05b3fcb52d5c5bcad6f0a2))
* retire only the execution roles a real deploy applied ([#146](https://github.com/nemchik/suitescript-verify/issues/146)) ([690dff9](https://github.com/nemchik/suitescript-verify/commit/690dff99be35b7fdf7feb78735897c02a079a429))
* warn when scratch cleanup fails after a RESTlet probe ([#156](https://github.com/nemchik/suitescript-verify/issues/156)) ([8e0d76d](https://github.com/nemchik/suitescript-verify/commit/8e0d76d57704a4a3ebeb96918f8516d1226bdfef))

## [3.0.0](https://github.com/nemchik/suitescript-verify/compare/suitescript-verify-v2.0.0...suitescript-verify-v3.0.0) (2026-12-09)


### ⚠ BREAKING CHANGES

* probes can now write under deploy-written execution roles. The runner's role holds only login and REST web services permissions, Suitelet probes run in slots under their execution role, the old customdeploy_<id>_sl deployment is no longer written and must be switched off by hand, a RESTlet probe with a permission or @writes runs through its slot in a RESTlet host with a 45 second cap, and `deploy --approved` asks for the highest level word (VIEW when nothing writes) instead of DEPLOY.

### Features

* add a guide command that prints the installed guide ([#128](https://github.com/nemchik/suitescript-verify/issues/128)) ([7771fa7](https://github.com/nemchik/suitescript-verify/commit/7771fa7f1c88c4326da917b87a4dd356adcbe6ad))
* probes that return a Promise, and probe timeouts ([#68](https://github.com/nemchik/suitescript-verify/issues/68)) ([b1080b1](https://github.com/nemchik/suitescript-verify/commit/b1080b14853bf7b6fdfc9348ed272f4c2a89d417))
* report each probe's governance usage ([#82](https://github.com/nemchik/suitescript-verify/issues/82)) ([89ef903](https://github.com/nemchik/suitescript-verify/commit/89ef9037ffcffbb205b22d71e19ca5a0f20d2655))
* writing probes and execution roles (3.0) ([#97](https://github.com/nemchik/suitescript-verify/issues/97)) ([ef45ad7](https://github.com/nemchik/suitescript-verify/commit/ef45ad786fb7ff2a2cc2bdf784d39ec6bd13ea18))


### Bug Fixes

* doctor suggests --dir . in a verification folder ([#70](https://github.com/nemchik/suitescript-verify/issues/70)) ([#75](https://github.com/nemchik/suitescript-verify/issues/75)) ([14f7301](https://github.com/nemchik/suitescript-verify/commit/14f7301f521ac12387c7abc8480166c79c39d23a))
* have the SuiteCloud CLI's install script approved (npm allowScripts) ([#121](https://github.com/nemchik/suitescript-verify/issues/121)) ([9d9c3b7](https://github.com/nemchik/suitescript-verify/commit/9d9c3b7b805d4a2358df03595e8e8270608b8608))
* let post-checkout and post-merge hooks report git-pull-run failures ([#124](https://github.com/nemchik/suitescript-verify/issues/124)) ([bd85ee0](https://github.com/nemchik/suitescript-verify/commit/bd85ee0d1b42c01b4ae8f7733c8697fea2a9118f))
* setup-ci reuses the SDF login another project registered ([#119](https://github.com/nemchik/suitescript-verify/issues/119)) ([d7f8a39](https://github.com/nemchik/suitescript-verify/commit/d7f8a39e9d57e91694c8585771cd880d8432828d))

## [2.0.0](https://github.com/nemchik/suitescript-verify/compare/suitescript-verify-v1.1.0...suitescript-verify-v2.0.0) (2026-11-18)


### ⚠ BREAKING CHANGES

* script ids are renamed (customscript_<id>_rl and customscript_<id>_sl), the deploy writes the runner's role (default customrole_<runner id>, which may need new M2M certificates and mappings), the SDF login's role needs Bulk Manage Roles, doctor fails until the runner is deployed, and own probes' expect.json files need rewriting. See "Upgrading from 1.x" in the README.

### Features

* Suitelet probes, type-suffix naming and a deploy-owned role (2.0) ([#46](https://github.com/nemchik/suitescript-verify/issues/46)) ([2583148](https://github.com/nemchik/suitescript-verify/commit/258314870f2125ffda0f2ab52b71daf643c410dc))

## [1.1.0](https://github.com/nemchik/suitescript-verify/compare/suitescript-verify-v1.0.0...suitescript-verify-v1.1.0) (2026-11-14)


### Features

* per-project runner id, nested layout, and Java/SDK/login doctor checks ([#23](https://github.com/nemchik/suitescript-verify/issues/23)) ([dc4e6a1](https://github.com/nemchik/suitescript-verify/commit/dc4e6a1ade5c2a5e31082a15f90e78262e2fa05f))

## [1.0.0](https://github.com/nemchik/suitescript-verify/compare/suitescript-verify-v0.3.0...suitescript-verify-v1.0.0) (2026-11-14)


### Bug Fixes

* ship the guidance in the README so it matches the installed version ([#16](https://github.com/nemchik/suitescript-verify/issues/16)) ([a001489](https://github.com/nemchik/suitescript-verify/commit/a0014891162e4c059b7969fc9b9c67b054bd06d6)), closes [#13](https://github.com/nemchik/suitescript-verify/issues/13)

## [0.3.0](https://github.com/nemchik/suitescript-verify/compare/suitescript-verify-v0.2.0...suitescript-verify-v0.3.0) (2026-11-13)


### ⚠ BREAKING CHANGES

* set SUITESCRIPT_VERIFY_RESULTS_DIR in verification/.env (rerun init --results-dir docs/verification/results to keep the old location).

### Features

* require the project to choose the results folder ([#12](https://github.com/nemchik/suitescript-verify/issues/12)) ([fb0451c](https://github.com/nemchik/suitescript-verify/commit/fb0451c580e9749bc018d3ed8edf6ce618851841))

## [0.2.0](https://github.com/nemchik/suitescript-verify/compare/suitescript-verify-v0.1.0...suitescript-verify-v0.2.0) (2026-11-13)


### Features

* name the runner role with SUITESCRIPT_VERIFY_ROLE_ID ([#6](https://github.com/nemchik/suitescript-verify/issues/6)) ([b554130](https://github.com/nemchik/suitescript-verify/commit/b5541304fb6c3d44d725d4fb4d6c81d969904848))

## 0.1.0 (2026-11-13)


### Features

* add the suitescript-verify skeleton with a help and a deploy dry-run command ([abf7526](https://github.com/nemchik/suitescript-verify/commit/abf7526c45b7af69518f6769214cc2076890e702))
* extract the verification tooling ([7924455](https://github.com/nemchik/suitescript-verify/commit/7924455077fd5d64cf370a9bfb108000567697df))
* init scaffolds the folders and .env, doctor checks the setup ([68f8613](https://github.com/nemchik/suitescript-verify/commit/68f8613debef08ad9b0a0cac381233756a4a0f2c))
* layered SUITESCRIPT_VERIFY_ configuration with the allowlist check ([6ffc0a9](https://github.com/nemchik/suitescript-verify/commit/6ffc0a99c5c0aa1cabeff998912f9f52db434778))
* let a probe declare typed data parameters ([d0974a1](https://github.com/nemchik/suitescript-verify/commit/d0974a1f4255df4dae32773891142865c57e6870))
* register extra probe tags ([f832483](https://github.com/nemchik/suitescript-verify/commit/f8324838809a43adc06e05bea46c7e6c0ae2449c))
* run a probe in a sandbox with guardrails ([9a4a330](https://github.com/nemchik/suitescript-verify/commit/9a4a3303bb07658e15b352828f7e3cb532be40ce))
* setup-ci lists what the pipeline supplies and writes nothing ([7347f3a](https://github.com/nemchik/suitescript-verify/commit/7347f3ab4aa857bfab707ef58d4532746f96b400))
